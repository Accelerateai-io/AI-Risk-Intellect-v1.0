"""Our risk picker (v9 rules + case check) as a small HTTP service for the AIRI back end.

POST /pick  {"text": "...", "key": "optional id"}  -> picked risk, finalists, AUTO/REVIEW and why
GET  /health
Reads ../backend/.env.local, then ../backend/.env, at start (values already in the environment win), so it runs with the same settings as the API.
PICKER_PROVIDER=bedrock uses the server's AWS credentials; =anthropic needs ANTHROPIC_API_KEY.
Listens on PICKER_PORT (default 5070), localhost only, so it must run on the same machine as the API.
"""
import hashlib, json, os, sys, threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
sys.argv = [sys.argv[0]]
import os


def _load_backend_env():
    # Same order as the API: .env.local wins over .env; a variable already set in the process wins over both.
    root = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "backend")
    for name in (".env.local", ".env"):
        path = os.path.join(root, name)
        if not os.path.isfile(path):
            continue
        for line in open(path, encoding="utf-8"):
            line = line.strip()
            if not line or line.startswith("#") or "=" not in line:
                continue
            k, v = line.split("=", 1)
            k = k.strip().removeprefix("export ").strip()
            v = v.strip().strip('"').strip("'")
            if k and k not in os.environ:
                os.environ[k] = v


_load_backend_env()
import run_picker_v7 as P

P.OPTS.update(judges=3, readers=3, lean_checks=True, taxonomy_v2=True, domain_first=True, domain_voters=3, agent_top=5, final=True, reuse=False, twins=True, twin_mode="broad", rules="v9", reuse_votes=False, case_check=True, primary_type=True, ai_cause=True, boundary_swap=True, cache=True, cache_ttl="1h", skip_not_ai=True, tags=True)
# Which flow runs: "pipeline" (domain-first readers + judges + checks) or "specialists" (Asad, 7 Dec follow-up 2: three
# specialist agents, each domain -> risk -> category in one pass). Set in picker_v9/FLOW; takes effect on restart.
_FLOW_FILE = P.HERE / "FLOW"
P.OPTS["flow"] = (_FLOW_FILE.read_text().strip() if _FLOW_FILE.exists() else "pipeline") or "pipeline"
if P.OPTS["flow"] not in ("pipeline", "specialists", "diagram", "diagram_plus"): raise SystemExit(f"picker_v9/FLOW must be pipeline, specialists or diagram, not {P.OPTS['flow']!r}")
RULES = "v9+casecheck+ptype+aicause-none+boundary+cache1h+skipnotai+tags+family+lean2r3j+leanchecks+asad7dec+taxv2+domainfirst4" if P.OPTS["flow"] == "pipeline" else {"diagram": "diagram4-top5+taxv2aiw+tags", "diagram_plus": "diagramplus6+taxv2aiw-falseout-privagent-denial-selfharm+aigate2+specific+tags" + ("+event" if P.event_check_enabled() else "")}.get(P.OPTS["flow"], "allatonce1+taxv2+tags")
if P.OPTS.get("taxonomy_v2"):
    # Asad, call 3: Technical/Operational/Business and the secondary categories are removed from the catalogue;
    # the category is decided per article by the agent. Nothing in the picker can read the old column.
    for _r in P.CAT.values(): _r["primary_risk"] = ""; _r["secondary_risks"] = ""
# PICKER_PROVIDER=bedrock runs the same Sonnet 5.5 through AWS Bedrock (server credentials); default is Anthropic's API.
PROVIDER = os.environ.get("PICKER_PROVIDER", "anthropic").strip().lower()
if PROVIDER == "bedrock":
    M = dict(P.BEDROCK_55)
    CL = P.Bedrock(None)
else:
    M = dict(P.ANTHROPIC)
    CL = P.AnthropicAPI()
LOCK = threading.Lock()

def pick(text, key=""):
    # several articles can run at once (one thread each); each request counts only its own cost
    P.STEP.tally = {"money": 0.0, "by_step": {}}
    try:
        return _pick(text, key)
    finally:
        P.STEP.tally = None

def _pick(text, key=""):
    row = key or "A" + hashlib.sha256(text.encode()).hexdigest()[:12]
    out = P.run_article(CL, M, row, text, 1, True)
    spent = P.STEP.tally["money"]
    by_step = {k: round(v, 4) for k, v in P.STEP.tally["by_step"].items() if v > 0.00005}
    rid = out.get("picked_risk_id", "")
    cat = P.CAT.get(rid, {})
    finalists = [x for x in str(out.get("finalists", "")).split(";") if x and x != rid and x in P.CAT]
    return {
        "picked_risk_id": rid,
        "risk_title": cat.get("risk_title", ""),
        "primary_risk": ("" if rid not in P.CAT else out.get("primary_risk", "")) if P.OPTS.get("taxonomy_v2") else (out.get("catalogue_primary_risk") or out.get("primary_risk", "")),
        "catalogue_primary_risk": "" if P.OPTS.get("taxonomy_v2") else (out.get("catalogue_primary_risk") or out.get("primary_risk", "")),
        "article_primary_risk": ("" if rid not in P.CAT else out.get("primary_risk", "")) if (out.get("catalogue_primary_risk") or P.OPTS.get("taxonomy_v2")) else "",
        "mit_domain": cat.get("domains", "") if rid in P.CAT else "",  # always the domain of the risk actually picked
        "set_aside_pick": out.get("set_aside_pick", ""),
        "boundary_rule": out.get("boundary_rule", ""),
        "finalists": finalists,
        "decision": out.get("decision", ""),
        "review_reasons": [r for r in str(out.get("review_reasons", "")).split("; ") if r],
        "reviewer_notes": out.get("reviewer_notes", ""),
        "votes": out.get("raw_votes", ""),
        "article_kind": out.get("article_kind", ""),
        "domain_votes": out.get("domain_votes", ""),
        "quote": out.get("quote", ""),
        "agreement": out.get("agreement", ""),
        "deciding_fact": out.get("deciding_fact", ""),
        "aiq_tags": out.get("aiq_tags") or {},
        "rules": RULES, "provider": PROVIDER, "model": M["pick"],
        "cost_usd": round(spent, 4),
        "cost_by_step": dict(sorted(by_step.items(), key=lambda kv: -kv[1])),
        "cost_so_far_usd": round(CL.money, 4),
    }

class H(BaseHTTPRequestHandler):
    def _send(self, code, obj):
        b = json.dumps(obj).encode()
        self.send_response(code); self.send_header("content-type", "application/json"); self.send_header("content-length", str(len(b))); self.end_headers(); self.wfile.write(b)
    def do_GET(self):
        self._send(200, {"ok": True, "rules": RULES, "provider": PROVIDER, "model": M["pick"], "catalogue": len(P.CAT)}) if self.path == "/health" else self._send(404, {"error": "not found"})
    def do_POST(self):
        if self.path != "/pick": return self._send(404, {"error": "not found"})
        try:
            body = json.loads(self.rfile.read(int(self.headers.get("content-length", 0))) or b"{}")
            text = str(body.get("text", "")).strip()
            if len(text) < 200: return self._send(400, {"error": "text too short"})
            self._send(200, pick(text, str(body.get("key", ""))))
        except Exception as e:
            self._send(500, {"error": str(e)[:400]})
    def log_message(self, *a): pass

if __name__ == "__main__":
    port = int(os.environ.get("PICKER_PORT", "5070"))
    print(f"picker v9 listening on 127.0.0.1:{port}", flush=True)
    ThreadingHTTPServer(("127.0.0.1", port), H).serve_forever()
