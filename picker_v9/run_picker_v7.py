"""AIRI picker v7 (v6 + final-decision fixes: head-to-head of finalists, contrast quote check, devil's advocate). Based on v6: learns from the reviewer's past decisions (precedents).

Flow per article
  1. Shortlist: 3 readers, each reads the full catalogue in a different order, 15 picks each
     (union ranked by how many readers chose it, max 24). Same prompt as v4/v5.
  2. Precedents: find the 3 most similar past decisions (by the readers' mechanism notes),
     never the same article. Each shows the reviewer's pick and the reason.
  3. Pick: 5 judges, full definitions, candidates shuffled, past decisions shown.
     3 of 5 wins, else points (pick 2, runner-up 1).
  4. Review flags (reviewer's rules): fewer than 4 of 5 votes, quote not word for word,
     readers disagree on whether it's an AI risk, or a NONE that readers called AI-related.
  5. Duplicate risks: if canonical_map.json exists (reviewer-approved), twins collapse to one ID.

Nothing in this script reads an answer key. Precedents come from precedent_bank.json.

Usage (in this folder, .venv active):
  python3 run_picker_v6.py --set original30 --runs 1            # Bedrock, Sonnet 4.6 everywhere
  python3 run_picker_v6.py --set original30 --runs 1 --provider anthropic   # Anthropic API (needs ANTHROPIC_API_KEY)
  python3 run_picker_v6.py --set fresh --runs 1 ...             # any folder under inputs/
  add --limit 3 to try the first 3 articles; --no-precedents to switch step 2 off.
"""
import argparse, csv, collections, concurrent.futures as cf, hashlib, json, math, os, random, re, sys, time
import urllib.request, urllib.error
from pathlib import Path

HERE = Path(__file__).resolve().parent
N_SHORT, SHORT_SIZE, MAX_CANDS, N_PICK, DEF_CHARS, N_PREC = 3, 15, 24, 5, 1500, 3

BEDROCK = {"short": "us.anthropic.claude-sonnet-4-6", "pick": "us.anthropic.claude-sonnet-4-6"}
# Same model the 80% was proven on (Anthropic API), served by AWS Bedrock (checked on our account 6 Dec).
BEDROCK_55 = {"short": "us.anthropic.claude-sonnet-5-5", "pick": "us.anthropic.claude-sonnet-5-5"}
ANTHROPIC = {"short": "claude-sonnet-5-5", "pick": "claude-sonnet-5-5"}
# USD per token (input, output, cache read, cache write); list prices, estimate only
PRICES = {"us.anthropic.claude-sonnet-4-6": (3e-6, 15e-6, 0.3e-6, 3.75e-6),
          "us.anthropic.claude-opus-4-6-v1": (5e-6, 25e-6, 0.5e-6, 6.25e-6),
          "claude-sonnet-5-5": (3e-6, 15e-6, 0.3e-6, 3.75e-6),
          "claude-opus-5-5": (5e-6, 25e-6, 0.5e-6, 6.25e-6),
          "claude-haiku-4-5": (1e-6, 5e-6, 0.1e-6, 1.25e-6),
          "us.anthropic.claude-sonnet-5-5": (3e-6, 15e-6, 0.3e-6, 3.75e-6)}  # same list price as the Anthropic API  # opus price assumed = opus 4.6 list price

SL_RAW = (HERE / "prompts/shortlist_system.md").read_text()
SL_SYSTEM = SL_RAW.replace("exactly 10", f"exactly {SHORT_SIZE}").replace("... 10 items", f"... {SHORT_SIZE} items")
PK_SYSTEM = (HERE / "prompts/pick_system.md").read_text().replace(
    "\n5. NONE.",
    "\n4b. Past decisions. The packet may show past decisions by our reviewer on other articles, with the reason for each. "
    "They show how these rules are applied here. When an article has the same actor and the same kind of harm as a past decision, "
    "make the same kind of choice. Do not copy a past pick when its actor or harm differs from this article, and never pick a risk "
    "that is not in this packet's candidate list.\n5. NONE.")
PK_SYSTEM = PK_SYSTEM.replace("\nOutput:", "\n" + """
REVIEWER'S TIE-BREAK RULES (apply them in this order when candidates are close)
1. Start with what AI did or what was claimed about it, then identify who was affected and how.
2. Pick the risk that explains the main event. Give downstream consequences less weight.
3. Read the full definitions. Use the most specific match the evidence supports.
4. Keep allegations attributed and possible harm qualified. Any cause in the risk definition needs evidence.
5. Use one official ID when the actor, mechanism, and harm match. Different mechanisms keep distinct IDs, even with the same title.
6. Return NONE when the source supports no AI risk. Genuine close calls go to review.
7. In your reason, name the deciding evidence and why the closest alternative lost.
8. AI output wrong vs people over-relying on it (for example a false face match that led to an arrest). Lead with automation bias or over-reliance only when the article documents that people acted on the AI output without independent checks AND that this reliance drove the harm. If the article establishes the AI's wrong output and mentions checks or safeguards only as adopted afterwards (a new policy, a settlement), lead with the AI's own error or misidentification.
""".strip() + "\n\nOutput:", 1)
CAT = {r["risk_id"]: r for r in json.loads((HERE / "catalogue.json").read_text())}
LINES = (HERE / "catalogue_titles.txt").read_text().strip().splitlines()
ORDERS = [LINES, LINES[::-1], sorted(LINES, key=lambda l: l.split("|", 1)[-1].strip().lower())]
BANK_FILE = HERE / ("precedent_bank_v7.json" if (HERE / "precedent_bank_v7.json").exists() else "precedent_bank.json")
BANK = json.loads(BANK_FILE.read_text())
for _b in BANK:   # fill missing headlines from the saved article text
    if not _b.get("headline") and _b.get("text_file") and (HERE / _b["text_file"]).exists():
        _ls = [l.strip() for l in (HERE / _b["text_file"]).read_text(encoding="utf-8").splitlines() if len(l.strip()) > 30]
        _b["headline"] = (_ls[0] if _ls else "")[:160]
GROUPS = json.loads((HERE / "group_notes.json").read_text()) if (HERE / "group_notes.json").exists() else {"risk_group": {}, "group_note": {}}
AIW_TITLE = re.compile(r"misrepresent|deceptive|overclaim|overstat|false claim|false or misleading|marketing claim|washing", re.I)
OPTS = {"judges": 5, "final": True, "reuse": False, "twins": True, "twin_mode": "broad", "rules": "v7", "reuse_votes": False, "case_check": False, "primary_type": False, "consensus": 1, "strict_auto": False, "verifier": "", "ai_cause": False, "boundary_rules": False, "boundary_swap": False, "cache": False, "cache_ttl": "5m", "skip_not_ai": False, "tags": False, "readers": 3, "lean_checks": False, "taxonomy_v2": False, "domain_first": False, "domain_voters": 3, "agent_top": 5, "flow": "pipeline"}
CACHE_MARK = "\n<<<CACHE_BREAK>>>\n"   # packet text before this line is the same for all judges of one article
CANON = json.loads((HERE / "canonical_map.json").read_text()) if (HERE / "canonical_map.json").exists() else {}

def canon(i): return CANON.get(i, i)

def parse_id(v):
    v = str(v or "").strip()
    m = re.search(r"RISK-\d+", v, re.I)
    if m: return m.group(0).upper()
    return "NONE" if v.upper().startswith("NONE") else v

import unicodedata
_NO_SPACE_SCRIPT = re.compile(r"[\u0e00-\u0e7f\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]")

def quote_long_enough(q):
    """A usable quote: 8+ words, or for languages written without spaces (Chinese, Japanese, Thai) 12+ characters.
    Before this, a Chinese quote counted as one word and could never pass. PICKER_SPACELESS_QUOTES=0 restores the old rule."""
    if len(q.split()) >= 8:
        return True
    if os.environ.get("PICKER_SPACELESS_QUOTES", "1").strip() == "0":
        return False
    return len(_NO_SPACE_SCRIPT.findall(q)) >= 12

def norm(s):
    s = unicodedata.normalize("NFKC", s)
    s = re.sub("[\u00ad\u200b-\u200d\u2060\ufeff]", "", s)
    s = s.replace("\u2026", "...")
    for a, b in (("\u2010", "-"), ("\u2011", "-"), ("\u2012", "-")):
        s = s.replace(a, b)
    for a, b in (("’", "'"), ("‘", "'"), ("“", '"'), ("”", '"'), ("–", "-"), ("—", "-")):
        s = s.replace(a, b)
    return re.sub(r"\s+", " ", s).strip().lower()

def _normk(s):
    """norm() without lower-casing, so a repaired quote keeps the article's own wording."""
    s = unicodedata.normalize("NFKC", s)
    s = re.sub("[\u00ad\u200b-\u200d\u2060\ufeff]", "", s).replace("\u2026", "...")
    for a, b in (("\u2010", "-"), ("\u2011", "-"), ("\u2012", "-"), ("’", "'"), ("‘", "'"), ("“", '"'), ("”", '"'), ("–", "-"), ("—", "-")):
        s = s.replace(a, b)
    return re.sub(r"\s+", " ", s).strip()

def snap_quote(quote, text, min_ratio=0.9):
    """If a quote is not word for word but is a near-copy (a model typo), return the article's exact passage; else None.
    Anchors on the longest matching start (or end) of the quote, then compares the same-length passage."""
    import difflib
    q, t = _normk(quote), _normk(text)
    if len(q) < 40 or q.lower() in t.lower(): return None
    tl, ql = t.lower(), q.lower()
    for anchor in ("start", "end"):
        lo = 0
        for i in range(20, len(ql) + 1, 5):
            piece = ql[:i] if anchor == "start" else ql[-i:]
            if piece in tl: lo = i
            else: break
        if lo < 0.6 * len(ql): continue
        piece = ql[:lo] if anchor == "start" else ql[-lo:]
        pos = tl.find(piece)
        start = pos if anchor == "start" else pos + lo - len(ql)
        if start < 0: continue
        cand = t[start:start + len(q)]
        # extend to the end of the last word so we never cut a word in half
        while start + len(cand) < len(t) and t[start + len(cand)].isalnum(): cand = t[start:start + len(cand) + 1]
        if difflib.SequenceMatcher(None, ql, cand.lower()).ratio() >= min_ratio:
            neg = re.compile(r"\b(not|no|never|nor|without|n't|cannot|none)\b|n't")
            if sorted(neg.findall(ql)) != sorted(neg.findall(cand.lower())): return None
            if re.findall(r"\d+", ql) != re.findall(r"\d+", cand): return None
            return cand
    return None

def repair_quotes(t):
    """Escape stray double quotes inside JSON strings (e.g. a quote copied as  ("AI")  ).
    A quote only closes a string when the next non-space character is , } ] or :"""
    out, in_str, esc, i = [], False, False, 0
    while i < len(t):
        c = t[i]
        if in_str:
            if esc: esc = False
            elif c == "\\": esc = True
            elif c == '"':
                j = i + 1
                while j < len(t) and t[j] in " \t\r\n": j += 1
                if j < len(t) and t[j] not in ",}]:":
                    out.append('\\"'); i += 1; continue
                in_str = False
        elif c == '"':
            in_str = True
        out.append(c); i += 1
    return "".join(out)

def first_json(text):
    try:
        return _first_json(text)
    except ValueError:
        return _first_json(repair_quotes(text))

def _first_json(text):
    i = text.find("{")
    while i != -1:
        try: return json.JSONDecoder().raw_decode(text[i:])[0]
        except json.JSONDecodeError: i = text.find("{", i + 1)
    raise ValueError("no JSON object in reply")

# ---------- precedent retrieval (simple TF-IDF over words; no extra model calls) ----------
STOP = set("the a an and or of to in on for with by from as at is are was were be been it its this that these those their his her they them which who what when where how not no into than then also any all can could would should may might more most other such only own same so too very just over under about after before during while".split())
def toks(s): return [w for w in re.findall(r"[a-z][a-z\-]+", s.lower()) if w not in STOP and len(w) > 2]
BANK_DOCS = [toks(b["reason"] + " " + b.get("headline", "") + " " + b.get("pick_title", "")) for b in BANK]
DF = collections.Counter(w for d in BANK_DOCS for w in set(d))
def vec(words):
    tf = collections.Counter(words); n = len(BANK_DOCS)
    v = {w: c * math.log((n + 1) / (DF.get(w, 0) + 1)) for w, c in tf.items()}
    z = math.sqrt(sum(x * x for x in v.values())) or 1.0
    return {w: x / z for w, x in v.items()}
BANK_VECS = [vec(d) for d in BANK_DOCS]

PREC_SYSTEM = ("You match a new article to past cases. Each past case shows an article headline and the reviewer's note on it. "
               "Match on mechanism, not topic: two articles about the same technology or industry can have different actors and harms "
               "(for example a system failing on its own versus a person over-relying on automation). "
               "Choose the past cases whose actor (who did it: outside attacker, criminals using AI, vendor making AI claims, "
               "the deploying organisation or its staff, or the system failing in normal use) and kind of harm are the same as "
               "the new article's, even if the industry differs. Return only this JSON object: {\"cases\":[\"<case id>\", ...]} "
               "with up to 3 ids, best first. Return an empty list if none share both actor and harm. Do not explain; output the JSON object only.")

QCHECK_SYSTEM = ("You check evidence. Given a catalogue risk and a quote from an article, decide whether the quote by itself shows "
                 "the mechanism of that risk (who acted, what the AI system did or what was claimed, and the kind of harm). "
                 "Return only this JSON object: {\"supports\": true|false, \"why\": \"one short sentence\"}")

def precedents_llm(cl, M, row, mechanisms):
    lst = "\n".join(f"{b['case']}: {b.get('headline','')[:110]} || note: {b['reason'][:230]}" for b in BANK if b["case"] != row)
    user = "NEW ARTICLE (readers' notes):\n" + "\n".join(f"- {m}" for m in mechanisms) + "\n\nPAST CASES:\n" + lst + "\n\nOutput only the JSON object, starting with {"
    d = ask(cl, M.get("check", M["short"]), [PREC_SYSTEM], 0, user, 1500)
    byid = {b["case"]: b for b in BANK}
    return [byid[c] for c in d.get("cases", []) if c in byid and c != row][:N_PREC]

def precedents(row, mechanisms, union):
    q = vec(toks(" ".join(mechanisms)))
    scored = []
    for b, v in zip(BANK, BANK_VECS):
        if b["case"] == row: continue                      # never the same article
        s = sum(q.get(w, 0) * x for w, x in v.items())
        if b["pick"] != "NONE" and canon(b["pick"]) in union: s += 0.05   # small nudge: relevant to this candidate list
        scored.append((s, b))
    scored.sort(key=lambda t: -t[0])
    return [b for s, b in scored[:N_PREC] if s > 0]

# ---------- model clients ----------
import threading
STEP = threading.local()   # which step of the pipeline is calling (for the per-step cost report)

class Usage:
    discount = 1.0
    def __init__(self):
        self.money = 0.0; self.base_money = 0.0; self.u = collections.Counter(); self.by_step = collections.Counter(); self.calls = collections.Counter()
        self._lock = threading.Lock()
    def add(self, model, i, o, cr, cw, cw_1h=0):
        pi, po, pr, pw = PRICES.get(model, PRICES["claude-sonnet-5-5"])
        cw_1h = min(cw_1h, cw)   # part of the cache writes kept for 1 hour: priced at 2x input instead of 1.25x
        cost = (i * pi + o * po + cr * pr + (cw - cw_1h) * pw + cw_1h * 2 * pi) * self.discount
        step = getattr(STEP, "name", "other")
        with self._lock:
            self.u.update({"in": i, "out": o, "cache_read": cr, "cache_write": cw})
            self.money += cost; self.by_step[step] += cost; self.calls[step] += 1
            # per-request tally (service.py runs several articles at once, one per thread)
            if getattr(STEP, "tally", None) is not None:
                STEP.tally["money"] += cost; STEP.tally["by_step"][step] = STEP.tally["by_step"].get(step, 0) + cost
            # what the same tokens would cost the old way (all Sonnet, no cache, no batch discount)
            self.base_money += (i + cr + cw) * 3e-6 + o * 15e-6

class Bedrock(Usage):
    def __init__(self, profile):
        super().__init__()
        import boto3
        from botocore.config import Config
        self.c = boto3.Session(profile_name=profile or None, region_name=os.environ.get("PICKER_AWS_REGION", "us-east-1")).client(
            "bedrock-runtime", config=Config(retries={"max_attempts": 8, "mode": "adaptive"}, read_timeout=300))
    ttl_refused = False   # set if Bedrock rejects 1-hour caching; then its default 5-minute caching is used
    def _cp(self, long=False):
        cp = {"type": "default"}
        # System prompts and catalogue slices repeat across articles: keep them an hour (as on the Anthropic API path).
        if long and OPTS["cache"] and OPTS.get("cache_ttl") == "1h" and not Bedrock.ttl_refused: cp["ttl"] = "1h"
        return {"cachePoint": cp}
    def call(self, model, system_parts, cache_upto, user, max_tokens, temp):
        try:
            return self._call(model, system_parts, cache_upto, user, max_tokens, temp)
        except Exception as e:
            if not Bedrock.ttl_refused and "ttl" in str(e).lower():
                Bedrock.ttl_refused = True
                print("NOTE: Bedrock refused 1-hour caching; using 5-minute caching.", flush=True)
                return self._call(model, system_parts, cache_upto, user, max_tokens, temp)
            raise
    def _call(self, model, system_parts, cache_upto, user, max_tokens, temp):
        sys_blocks = [{"text": t} for t in system_parts]
        if OPTS["cache"] and not cache_upto: cache_upto = len(sys_blocks)   # same caching as the Anthropic API path
        if cache_upto: sys_blocks.insert(cache_upto, self._cp(long=True))
        if OPTS["cache"] and CACHE_MARK in user:
            head, tail = user.split(CACHE_MARK, 1)   # same text; the shared article part is cached for the 5 judges
            content = [{"text": head + "\n"}, self._cp(), {"text": tail}]
        else:
            content = [{"text": user.replace(CACHE_MARK, "\n")}]
        cfg = {"maxTokens": max_tokens}
        if "sonnet-5" not in model and "opus-5" not in model and "haiku-5" not in model:
            cfg["temperature"] = temp   # newer models use their own default, as on the Anthropic API path
        r = self.c.converse(modelId=model, system=sys_blocks, messages=[{"role": "user", "content": content}], inferenceConfig=cfg)
        u = r["usage"]
        cw = u.get("cacheWriteInputTokens", 0)
        long_ttl = OPTS["cache"] and OPTS.get("cache_ttl") == "1h" and not Bedrock.ttl_refused
        self.add(model, u.get("inputTokens", 0), u.get("outputTokens", 0), u.get("cacheReadInputTokens", 0), cw, cw if long_ttl else 0)
        return "".join(b.get("text", "") for b in r["output"]["message"]["content"]), r.get("stopReason")

class AnthropicAPI(Usage):
    ttl_refused = False   # set if the API rejects 1-hour caching; then 5-minute caching is used
    def __init__(self):
        super().__init__()
        self.key = os.environ.get("ANTHROPIC_API_KEY") or sys.exit("Set ANTHROPIC_API_KEY first (in Terminal only).")
    @staticmethod
    def params(model, system_parts, cache_upto, user, max_tokens):
        sys_blocks = [{"type": "text", "text": t} for t in system_parts]
        if OPTS["cache"] and not cache_upto: cache_upto = len(sys_blocks)   # system prompts repeat across articles
        if cache_upto:
            cc = {"type": "ephemeral"}
            # System prompts and the catalogue are the same for every article: keep them for an hour when asked,
            # so articles that arrive minutes apart still reuse them. Text and model are unchanged.
            if OPTS["cache"] and OPTS["cache_ttl"] == "1h" and not AnthropicAPI.ttl_refused: cc["ttl"] = "1h"
            sys_blocks[cache_upto - 1]["cache_control"] = cc
        if CACHE_MARK in user:
            head, tail = user.split(CACHE_MARK, 1)   # same text, split so the shared part is cached
            content = [{"type": "text", "text": head + "\n", "cache_control": {"type": "ephemeral"}}, {"type": "text", "text": tail}]
        else:
            content = user
        # newer models on the Anthropic API reject a temperature setting; they use their own default
        return {"model": model, "max_tokens": max_tokens, "system": sys_blocks, "messages": [{"role": "user", "content": content}]}
    def call(self, model, system_parts, cache_upto, user, max_tokens, temp):
        body = json.dumps(self.params(model, system_parts, cache_upto, user, max_tokens)).encode()
        for attempt in range(6):
            req = urllib.request.Request("https://api.anthropic.com/v1/messages", data=body, method="POST",
                                         headers={"x-api-key": self.key, "anthropic-version": "2023-06-01", "content-type": "application/json"})
            try:
                with urllib.request.urlopen(req, timeout=300) as z: d = json.loads(z.read())
                break
            except urllib.error.HTTPError as e:
                msg = e.read().decode()[:300]
                if e.code in (429, 500, 502, 503, 529) and attempt < 5: time.sleep(3 * 2 ** attempt); continue
                if e.code == 400 and "ttl" in msg.lower() and not AnthropicAPI.ttl_refused:
                    AnthropicAPI.ttl_refused = True   # fall back to 5-minute caching, same request otherwise
                    print("NOTE: 1-hour caching refused by the API; using 5-minute caching.", flush=True)
                    body = json.dumps(self.params(model, system_parts, cache_upto, user, max_tokens)).encode(); continue
                raise RuntimeError(f"HTTP {e.code}: {msg}")
        u = d.get("usage", {})
        cw_1h = (u.get("cache_creation") or {}).get("ephemeral_1h_input_tokens", 0) or 0
        self.add(model, u.get("input_tokens", 0), u.get("output_tokens", 0), u.get("cache_read_input_tokens", 0), u.get("cache_creation_input_tokens", 0), cw_1h)
        return "".join(b.get("text", "") for b in d.get("content", []) if b.get("type") == "text"), d.get("stop_reason")

class AnthropicBatch(AnthropicAPI):
    """Same requests as AnthropicAPI, sent through the Message Batches API (half price, results in minutes).
    Calls from all articles are pooled; every few seconds the pool goes out as one batch."""
    discount = 0.5
    def __init__(self, flush_seconds=20, poll_seconds=15):
        super().__init__()
        self.flush_s, self.poll_s = flush_seconds, poll_seconds
        self.pending = []; self.cv = threading.Condition(); self.n = 0
        threading.Thread(target=self._loop, daemon=True).start()
    def _http(self, url, data=None, method="GET"):
        for attempt in range(8):
            req = urllib.request.Request(url, data=data, method=method, headers={"x-api-key": self.key, "anthropic-version": "2023-06-01", "content-type": "application/json"})
            try:
                with urllib.request.urlopen(req, timeout=300) as z: return z.read()
            except urllib.error.HTTPError as e:
                msg = e.read().decode()[:300]
                if e.code in (429, 500, 502, 503, 529) and attempt < 7: time.sleep(5 * 2 ** min(attempt, 4)); continue
                raise RuntimeError(f"HTTP {e.code}: {msg}")
            except urllib.error.URLError:
                if attempt < 7: time.sleep(5 * 2 ** min(attempt, 4)); continue
                raise
    def call(self, model, system_parts, cache_upto, user, max_tokens, temp):
        slot = {"done": threading.Event(), "model": model, "step": getattr(STEP, "name", "other")}
        with self.cv:
            self.n += 1; cid = f"c{self.n}"
            self.pending.append((cid, self.params(model, system_parts, cache_upto, user, max_tokens), slot)); self.cv.notify()
        slot["done"].wait()
        if "error" in slot: raise RuntimeError(slot["error"])
        d = slot["msg"]; u = d.get("usage", {})
        STEP.name = slot["step"]
        self.add(model, u.get("input_tokens", 0), u.get("output_tokens", 0), u.get("cache_read_input_tokens", 0), u.get("cache_creation_input_tokens", 0))
        return "".join(b.get("text", "") for b in d.get("content", []) if b.get("type") == "text"), d.get("stop_reason")
    def _loop(self):
        while True:
            with self.cv:
                while not self.pending: self.cv.wait()
            time.sleep(self.flush_s)            # let the other articles add their calls
            with self.cv:
                todo, self.pending = self.pending, []
            threading.Thread(target=self._run, args=(todo,), daemon=True).start()
    def _run(self, todo):
        slots = {cid: slot for cid, _, slot in todo}
        try:
            body = json.dumps({"requests": [{"custom_id": cid, "params": prm} for cid, prm, _ in todo]}).encode()
            b = json.loads(self._http("https://api.anthropic.com/v1/messages/batches", body, "POST"))
            print(f"  batch {b['id']}: {len(todo)} calls sent", flush=True)
            while b.get("processing_status") != "ended":
                time.sleep(self.poll_s)
                b = json.loads(self._http(f"https://api.anthropic.com/v1/messages/batches/{b['id']}"))
            for line in self._http(b["results_url"]).decode().splitlines():
                if not line.strip(): continue
                r = json.loads(line); slot = slots.pop(r["custom_id"], None)
                if slot is None: continue
                if r["result"]["type"] == "succeeded": slot["msg"] = r["result"]["message"]
                else: slot["error"] = f"batch {r['result']['type']}: {json.dumps(r['result'].get('error', ''))[:300]}"
                slot["done"].set()
        except Exception as e:
            for slot in slots.values(): slot["error"] = f"batch failed: {e}"
        for slot in slots.values():
            slot.setdefault("error", "batch result missing"); slot["done"].set()

def ask(cl, model, system_parts, cache_upto, user, max_tokens, raw_fallback=False):
    last = None; last_raw = None
    f = sys._getframe(1); STEP.name = f.f_code.co_name + (f":{f.f_lineno}" if f.f_code.co_name == "run_article_core" else "")
    for attempt in range(4):
        try:
            raw, stop = cl.call(model, system_parts, cache_upto, user, max_tokens, 0.0 if attempt == 0 else 0.4)
            last_raw = raw
            try: return first_json(raw)
            except ValueError:
                (HERE / "results_v7").mkdir(exist_ok=True)
                with (HERE / "results_v7" / "unreadable_replies.txt").open("a", encoding="utf-8") as f:
                    f.write(f"--- {time.strftime('%H:%M:%S')} {model} stop={stop}\n{raw[:3000]}\n")
                raise
        except Exception as e:
            last = e
            if "AccessDenied" in str(e) or "HTTP 401" in str(e) or "HTTP 403" in str(e) or "HTTP 400" in str(e): raise
            time.sleep(2 ** attempt)
    if raw_fallback and last_raw:
        return {"_raw": last_raw}   # the caller reads the answer from plain text
    raise last

# ---------- pipeline ----------
# ---------- domain first (Asad, 7 Dec): each agent picks the domain, then the risk is chosen from that domain only ----------
LINE_BY_ID = {l.split("|", 1)[0].strip(): l for l in LINES}
_TITLE_KEY = lambda t: re.sub(r"[^a-z]", "", (t or "").lower())
TITLE_TWINS = collections.defaultdict(set)
for _i, _r in CAT.items(): TITLE_TWINS[_TITLE_KEY(_r.get("risk_title"))].add(_i)
# The catalogue files some risks twice, under two domains, with near-identical titles (cleanup list pending with Asad/Ghassan).
# Keep the other copy reachable: titles sharing at least 80% of their words, in a different domain.
_WORDS = {i: set(re.findall(r"[a-z]+", (r.get("risk_title") or "").lower())) for i, r in CAT.items()}
NEAR_TWINS = collections.defaultdict(set)
_ids = sorted(_WORDS)
for _a in range(len(_ids)):
    _x = _ids[_a]; _wx = _WORDS[_x]
    if len(_wx) < 2: continue
    for _y in _ids[_a + 1:]:
        _wy = _WORDS[_y]
        if len(_wy) < 2 or (CAT[_x].get("domains") or "") == (CAT[_y].get("domains") or ""): continue
        if len(_wx & _wy) / len(_wx | _wy) >= 0.8: NEAR_TWINS[_x].add(_y); NEAR_TWINS[_y].add(_x)
_DOMAIN_SYS = None

def _tax_module():
    import importlib.util
    for base in (Path(os.environ["AIRI_TAXONOMY_PATH"]).parent if os.environ.get("AIRI_TAXONOMY_PATH") else HERE.parent / "taxonomy",):
        path = base / "render.py"
        if path.exists():
            spec = importlib.util.spec_from_file_location("airi_taxonomy_render", path)
            mod = importlib.util.module_from_spec(spec); spec.loader.exec_module(mod)
            return mod
    raise FileNotFoundError("taxonomy/render.py not found")

def domain_systems():
    """One instruction per voter: same definitions and tie-breaks, domains listed in a different order."""
    global _DOMAIN_SYS
    if _DOMAIN_SYS is None:
        mod = _tax_module(); t = mod.load(); doms = t["domains"]
        head = ("You read one news article about AI and decide which ONE of the seven AI risk domains its main harm belongs to. "
                "Use only the definitions, tests and tie-break rules below. Decide by intent, target or cause, never by a keyword. "
                "If the article shows no AI risk, or a tie-break rule below is an open decision, still name the closest single domain: "
                "the next step decides whether there is a risk at all. Name exactly one domain, never two: the rule about recording two "
                "candidate domains is for the reviewer, not for you.\n\n")
        tail = ("\n\n" + mod.render_tiebreaks(t) + '\n\nReturn only this JSON object: {"domain": "exact domain name", "why": "one short sentence", '
                '"quote": "12 to 30 consecutive words from the article, exactly as written, that show the harm"}')
        built = []   # built locally, assigned once: safe when two requests arrive together
        for k in range(len(doms)):
            rot = doms[k:] + doms[:k]
            body = "\n".join(f'- "{d["name"]}": {d["definition"]} Test: {d["test"]} Includes: {d["includes"]}. Excludes: {d["excludes"]}.' for d in rot)
            built.append(head + "THE SEVEN DOMAINS\n" + body + tail)
        _DOMAIN_SYS = built
    return _DOMAIN_SYS

def _canon_domain(v):
    k = lambda x: re.sub(r"[^a-z]", "", str(x or "").lower().replace("&", "and"))
    key = k(v)
    names = sorted({(r.get("domains") or "").strip() for r in CAT.values()} - {""})
    for name in names:
        if k(name) == key: return name
    # the agent wrapped the name in extra words (e.g. "Human-Computer Interaction (option B)"): take it if exactly one name is in there
    # several names: the agent's first-named domain is its pick
    inside = sorted((key.find(k(n)), n) for n in names if k(n) in key)
    return inside[0][1] if inside else ""

def domain_votes(cl, M, row, text):
    systems = domain_systems(); votes = []
    user = f"ARTICLE:\n{text[:8000]}\n\nReturn the JSON object only."  # the domain is clear from the first part; keeps the 3 votes cheap
    for k in range(OPTS["domain_voters"]):
        try:
            d = ask(cl, M["short"], [systems[(k * 3) % len(systems)]], 1, user, 400)
            votes.append(_canon_domain(d.get("domain")))
        except Exception:
            votes.append("")
    return votes

def domain_pool(domains):
    """Every risk in the chosen domain(s), plus risks with the same title filed under another domain
    (the catalogue has near-identical risks in different domains; they stay reachable)."""
    ids = [i for i, r in CAT.items() if (r.get("domains") or "").strip() in domains]
    extra = ({j for i in ids for j in TITLE_TWINS[_TITLE_KEY(CAT[i].get("risk_title"))]} | {j for i in ids for j in NEAR_TWINS[i]}) - set(ids)
    return [i for i in ids + sorted(extra) if i in LINE_BY_ID]

def shortlists(cl, M, row, text):
    user = f"ROW: {row}\nARTICLE:\n{text}\n\nReturn the JSON object for this article only."
    orders, votes, allowed, system = ORDERS, [], None, SL_SYSTEM
    if OPTS["domain_first"]:
        # Asad, call 3: each of the 3 agents decides the domain on its own, then searches only that domain's risks
        # and names its top five; the judges then cross-match the agents' picks.
        votes = domain_votes(cl, M, row, text)
        chosen = [v for v in dict.fromkeys(votes) if v]
        if chosen:
            allowed = set(domain_pool(set(chosen)))
            system = SL_RAW.replace("exactly 10", f"exactly {OPTS['agent_top']}").replace("... 10 items", f"... {OPTS['agent_top']} items")
            orders = []
            for k in range(OPTS["readers"]):
                own = votes[k] if k < len(votes) and votes[k] else None
                pool = [LINE_BY_ID[i] for i in domain_pool({own} if own else set(chosen))]
                orders.append([pool, pool[::-1], sorted(pool, key=lambda l: l.split("|", 1)[-1].strip().lower())][k % 3])
    outs = []
    for k in range(OPTS["readers"]):
        d = ask(cl, M["short"], [system, "CATALOGUE LIST\n" + "\n".join(orders[k])], 2, user, 3000)
        ids = [canon(x.get("id")) for x in d.get("shortlist", []) if x.get("id") in CAT]
        if allowed is not None: ids = [i for i in ids if i in allowed]
        outs.append((d, list(dict.fromkeys(ids))))
    score = collections.Counter(); best = {}
    for _, ids in outs:
        for rank, i in enumerate(ids): score[i] += 1; best[i] = min(best.get(i, 99), rank)
    return outs, sorted(score, key=lambda i: (-score[i], best[i]))[:MAX_CANDS], votes, (sorted(allowed) if allowed is not None else None)

def packet(row, text, outs, union, precs, seed):
    order = union[:]; random.Random(seed).shuffle(order)
    out = [f"# Packet {row}", "", "## ARTICLE", text.strip(), "", "## STEP 1 NOTES"]
    for n, (d, _) in enumerate(outs, 1):
        out.append(f"Reader {n}: {d.get('mechanism','')} (supports_ai_risk: {str(d.get('supports_ai_risk')).lower()})")
    if precs:
        out += ["", "## PAST DECISIONS BY OUR REVIEWER (other articles)"]
        for p in precs:
            pick = "NONE" if p["pick"] == "NONE" else f"{canon(p['pick'])} | {CAT[canon(p['pick'])]['risk_title']}"
            out += [f"- Article: {p.get('headline','')}", f"  Reviewer's pick: {pick}", f"  Why: {p['reason']}"]
    if OPTS["rules"] == "v10":
        gs = collections.Counter(GROUPS["risk_group"].get(i) for i in union if GROUPS["risk_group"].get(i))
        notes_ = [f"- {', '.join(i for i in union if GROUPS['risk_group'].get(i) == g)}: {GROUPS['group_note'][g]}"
                  for g, k in sorted(gs.items()) if k >= 2 and g in GROUPS["group_note"]]
        if notes_: out += ["", "## REVIEWER'S RULES FOR CLOSE RISKS ON THIS LIST"] + notes_
    if OPTS["cache"]: out.append(CACHE_MARK.strip("\n"))
    out += ["", "## CANDIDATES"]
    for i in order:
        r = CAT[i]; d = " ".join((r["description"] or "").split())
        out += [f"### {r['risk_id']} | {r['risk_title']}"] + ([f"Domain: {r.get('domains') or 'none'}"] if OPTS["taxonomy_v2"] else []) + [f"Definition: {d[:DEF_CHARS]}", ""]
    return "\n".join(out)

H2H_SYSTEM = ("FINAL ROUND. Earlier judges narrowed this article to the finalists below. Compare them head to head using the rules above "
              "and the reviewer's tie-break rules. First state the single fact in the article that decides between them (who acted, what the "
              "AI system did or what was claimed, the kind of harm). Then choose the finalist whose definition that fact matches best; say why "
              "each other finalist loses. NONE is allowed only if it is listed as a finalist and the rules for NONE apply. "
              "Return only this JSON object: {\"deciding_fact\": \"...\", \"pick\": \"RISK-n or NONE\", \"quote\": \"12 to 30 consecutive words "
              "copied from the article that show the deciding fact\", \"quote_2\": \"optional second passage (12 to 30 words, verbatim) "
              "if one passage alone cannot show the deciding fact, else empty\", \"status\": \"alleged|reported|found|confirmed|mixed\", \"reason\": \"why the pick wins and the others lose; keep allegations attributed\"}")
CONTRAST_SYSTEM = ("You check evidence. Read the quote from an article and two catalogue risks, A and B. Which risk does the quote, by itself, "
                   "support better: who acted, what the AI system did or what was claimed, and the kind of harm? Answer A, B, or BOTH if it "
                   "supports them equally. Return only this JSON object: {\"better\": \"A|B|BOTH\", \"why\": \"one short sentence\"}")
OVERRIDE_SYSTEM = ("You check a proposed override. Judges voted for risk V. A final round wants to replace it with risk R, citing the quote below. "
                   "Step 1: does V fit this article's main incident (who acted, what the AI system did or what was claimed, the kind of harm)? "
                   "Step 2: does the article give case-specific evidence (about this incident, not background or general commentary) that supports R "
                   "clearly more strongly than V? Return only this JSON object: {\"v_fits\": true|false, \"r_stronger_case_evidence\": true|false, "
                   "\"why\": \"one short sentence\"}")

def override_allowed(cl, M, text, v, r, quote):
    """Ghassan, 5 Dec: keep a fitting vote winner; override only with stronger case-specific evidence for the replacement."""
    d = ask(cl, M["pick"], [OVERRIDE_SYSTEM], 0, f"ARTICLE:\n{text.strip()}\n\nV: {defn(v)}\n\nR: {defn(r)}\n\nQUOTE FOR R:\n{quote}\n\nReturn the JSON object only.", 300)
    vf, rs = str(d.get("v_fits")).lower(), str(d.get("r_stronger_case_evidence")).lower()
    if vf not in ("true", "false") or rs not in ("true", "false"): raise ValueError("unusable reply")
    return (vf == "false") or (rs == "true"), str(d.get("why", ""))[:160]

AIW_SYSTEM = ("You check AI-washing evidence. From the article, copy two passages word for word: (1) the claim the company made about "
              "its product's AI or capability, and (2) the regulator's or court's finding or allegation that the claim was false, misleading "
              "or unsupported. If either is not in the article, return an empty string for it. Return only this JSON object: "
              "{\"claim_quote\": \"...\", \"finding_quote\": \"...\"}")
ADVOCATE_SYSTEM = ("DEVIL'S ADVOCATE. Another judge picked risk P for this article. Make the strongest honest case, using only facts in the "
                   "article and the two definitions, that risk R fits the article's main event better than P under the rules above. Then judge "
                   "your own case fairly: does R really fit better? Keep case_for_R under 60 words. Return only this JSON object: {\"case_for_R\": \"...\", "
                   "\"advocate_wins\": true|false}")

TWIN_SYSTEM = ("You compare catalogue risks, not articles. Risk P is below, followed by other candidate risks. List the candidates that "
               "describe essentially the same harm as P: the same kind of AI behaviour or claim leading to the same kind of harm, so that a "
               "careful reviewer could reasonably file the same article under either one. Do not list risks that only share a broad area, "
               "sector or topic. List at most 3, closest first, or none. Return only this JSON object: {\"twins\": [\"RISK-n\", ...]}")
TWIN_SYSTEM_NARROW = ("You compare catalogue risks, not articles. Most risks have no twin. A twin is a candidate that describes the same "
                      "AI behaviour or claim AND the same kind of harm as P, differing only in wording, scope or emphasis, so that a careful "
                      "reviewer could file the same article under either one and be right. A different actor, a different mechanism, or a "
                      "broader umbrella risk that merely contains P is NOT a twin. List at most 2, closest first, or an empty list if none. "
                      "Return only this JSON object: {\"twins\": [\"RISK-n\", ...]}")
TWIN_RULING_SYSTEM = ("You check a close call. Risk P was picked for this article. Risk T is a near-identical catalogue risk. Decide whether the "
                      "article contains a fact that makes P clearly the better fit than T: who acted, what the AI system did or what was claimed, "
                      "and the kind of harm the article documents. Harms the article only describes as possible or feared do not decide it. "
                      "If you find such a fact, copy it word for word (12 to 40 consecutive words). If the article fits both about equally, "
                      "or T fits better, say so. Return only this JSON object: {\"verdict\": \"P|T|EQUAL\", \"fact_quote\": \"...\", "
                      "\"why\": \"one short sentence\"}")

TWIN_RULING_V8_SYSTEM = ("You check a close call. Risk P was picked for this article. Risk T is a near-identical catalogue risk. Compare them on "
                         "who acted, what the AI system did or what was claimed, and the kind of harm the article documents (harms it only "
                         "describes as possible do not count). Answer T only if T fits the documented facts better. Separately, name a "
                         "SPECIFIC element that P's definition requires and the article does not show; leave it empty if there is none. General overlap between P and T "
                         "is not a gap. Return only this JSON object: {\"verdict\": \"P|T|EQUAL\", \"gap\": \"specific missing element or empty\", "
                         "\"why\": \"one short sentence\"}")
FACT_CHECK_SYSTEM = ("You check evidence. Below is the deciding fact a judge relied on and the quote(s) the judge copied from the article. "
                     "Does the quote, by itself, establish the deciding fact, not just the general topic? Return only this JSON object: "
                     "{\"shows_fact\": true|false, \"missing\": \"what the quote fails to show, or empty\"}")
ARTICLE_FACT_SYSTEM = ("You check evidence. Below is an article and the deciding fact a judge relied on to pick a risk. Does the article itself "
                       "document that fact (attributed claims and official findings count; harms described only as possible or feared do not)? "
                       "Judge the article as a whole, not one sentence. Return only this JSON object: {\"documented\": true|false, "
                       "\"missing\": \"what the article fails to show, or empty\"}")
CASE_SYSTEM = ("You check evidence. Below is an article, the risk picked for it, the deciding fact, and the quote a judge used as evidence. "
               "Articles often mention several incidents: the main one plus background examples, earlier cases or general commentary. "
               "Step 1: name the article's MAIN incident (who acted, which AI system, what happened). "
               "Step 2: does the quote describe that main incident (same actor and same event), not a different example? "
               "Step 3: does the quote show the deciding fact for that incident, not just the topic? "
               "If either answer is no, copy word for word from the article the one or two sentences about the main incident that best show the deciding fact; "
               "leave it empty if the article has none. Return only this JSON object: {\"main_incident\": \"one short sentence\", "
               "\"same_case\": true|false, \"shows_fact\": true|false, \"better_quote\": \"verbatim sentence(s) or empty\"}")
AI_CAUSE_SYSTEM = ("You check one thing: is AI really at the centre of this record? Below is an article and the AI risk picked for it. "
                   "Answer CENTRAL if an AI or machine-learning system's own behaviour is the cause or the core mechanism of what happened: "
                   "its outputs, decisions, errors, bias, data collection or processing, training, people over-relying on it, "
                   "its use by an attacker or fraudster (for example deepfakes), or false or exaggerated claims that a product, service or trading strategy uses AI (AI-washing). "
                   "AI-washing counts as CENTRAL even inside a wider fraud, whenever the false AI claim is one of the things the article or regulator describes. "
                   "Answer INCIDENTAL if the harm came from something else, such as a general IT, database, network or configuration failure, "
                   "a human or business decision, or a conventional fraud or breach, and an AI or ML component was only affected, present or mentioned. "
                   "Also say what kind of article this is: INCIDENT (it reports a specific event, case, finding, lawsuit or enforcement action), "
                   "or COMMENTARY (an opinion, essay or roundup that discusses AI risks or incidents reported elsewhere, without a case of its own). "
                   "Return only this JSON object: {\"ai_role\": \"CENTRAL\"|\"INCIDENTAL\", \"cause\": \"one short sentence naming the root cause as the article describes it\", \"article_kind\": \"INCIDENT\"|\"COMMENTARY\"}")

def ai_cause_check(cl, M, text, pick):
    """Returns (central: bool, cause: str). Raises on an unusable reply."""
    v = ask(cl, M["pick"], [AI_CAUSE_SYSTEM], 0, f"ARTICLE:\n{text.strip()}\n\nRISK PICKED: {defn(pick)}\n\nReturn the JSON object only.", 300)
    role = str(v.get("ai_role", "")).strip().upper()
    if role not in ("CENTRAL", "INCIDENTAL"): raise ValueError("unusable reply")
    return role == "CENTRAL", str(v.get("cause", ""))[:200], str(v.get("article_kind", "")).strip().upper()

PRIMARY_SYSTEM = ("You classify the primary risk type of an AI incident record. Classify the FAILURE THE RECORD IS ABOUT, using the article. "
                  "Technical: system behaviour or the data path is the main failure (for example an exploited vulnerability, a model error, data exposed through a pipeline). "
                  "Operational: a deployment decision, a workflow, or a missing human check is central (for example AI output used unchecked in a court filing). "
                  "Business: the record centres on harm to customers, the public or the workforce (for example harmful advice to users, a scam on the public, announced job cuts). "
                  "Return only this JSON object: {\"primary\": \"Technical|Operational|Business\", \"why\": \"one short sentence\"}")
V10_RULES = """
MATCHING RULES (apply before the tie-break rules)
A. Match the core first. A risk's core is its title plus the first sentence of its definition. Compare each candidate's core with what the AI did, or what was claimed about it, in this article. Examples, listed consequences and extra mechanisms later in a definition only break ties between candidates whose cores fit equally well.
B. A consequence counts only if the article reports that it happened. Harms the article describes as possible, feared or alleged-but-unshown do not decide the pick.
C. When the article reports one mechanism, prefer the candidate whose core is that mechanism over a broad candidate whose core bundles several unrelated mechanisms.
D. Causes introduced by "or", "such as", "including", "for example", "amplified when" or "compounded when" are examples, not requirements. Do not reject a candidate because the article does not show one of its example causes. Treat both candidates the same way.
E. Capability misrepresentation needs a person or company making a claim about an AI system. False statements that the AI system itself generates, including false statements about itself, are output risks.
F. Use a past decision only if you can point to the same deciding fact in this article. Otherwise ignore it.
"""
BOUNDARY_RULES = """GRADER'S BOUNDARY RULES FOR NEAR-IDENTICAL ENTRIES (Ghassan, 6 Dec). When the candidates include these siblings, apply them before rules 1-8:
B1. AI output mislabels or misclassifies people in a discriminatory way (image tagging, captions, recommendations) -> RISK-355 or RISK-61 are both accepted (grader ruling 6 Dec); prefer RISK-61 only when the article attributes the cause to biased training data.
B2. Wrong AI output caused the harm (mistranslation, made-up facts) -> RISK-1113; RISK-1001 when the false output misrepresents a person's or group's identity or dignity. Use RISK-956 (automation bias) only when the article's main point is that people relied on the AI without checks.
B3. False identification leading to arrest or detention (policing, border, security) -> RISK-716. Use RISK-1127 only for general accuracy gaps outside a justice context.
B4. Personal data exposed or disclosed (human reviewers or annotators seeing private recordings, an assistant revealing someone's address, private chats becoming public) -> RISK-413. A software bug or outage in the AI service that shows one user's data to other users -> RISK-1119. Use RISK-1246 only when the article is about annotation practices themselves rather than the exposure.
B5. Safety-critical detector or system failure with physical-safety stakes (weapons detection and similar) -> RISK-270; vehicles -> RISK-927. Use RISK-854 only for accountability or performance-guarantee gaps with no safety incident.
B6. Impersonation: a fabricated recording or image of a real person -> RISK-82; a live deceptive call or meeting used to extract money -> RISK-669; general identity impersonation -> RISK-563; broad AI-enabled scams or social engineering -> RISK-1128. Avoid RISK-158 and RISK-1188."""

BOUNDARY_FAMILIES = [
    (["RISK-355", "RISK-760", "RISK-1127", "RISK-61"], ["RISK-61", "RISK-355"]),
    (["RISK-956", "RISK-1113", "RISK-1001", "RISK-1112", "RISK-1031", "RISK-781"], ["RISK-1113", "RISK-1001", "RISK-956"]),
    (["RISK-1127", "RISK-716", "RISK-760"], ["RISK-716"]),
    (["RISK-413", "RISK-1119", "RISK-1246"], ["RISK-413"]),
    (["RISK-854", "RISK-270", "RISK-927"], ["RISK-270"]),
    (["RISK-82", "RISK-563", "RISK-669", "RISK-158", "RISK-1188", "RISK-857", "RISK-893", "RISK-1128"], ["RISK-82", "RISK-563", "RISK-669", "RISK-1128"]),
]

def _taxonomy_rules():
    """Asad's taxonomy v2 domain definitions + tie-break rules, from the shared file (never a local copy)."""
    import importlib.util
    for base in (Path(os.environ["AIRI_TAXONOMY_PATH"]).parent if os.environ.get("AIRI_TAXONOMY_PATH") else HERE.parent / "taxonomy",):
        path = base / "render.py"
        if path.exists():
            spec = importlib.util.spec_from_file_location("airi_taxonomy_render", path)
            mod = importlib.util.module_from_spec(spec); spec.loader.exec_module(mod)
            t = mod.load()
            return ("\n\nTAXONOMY RULES (AI-Q taxonomy v2). Each candidate risk belongs to one of these domains. When candidates in "
                    "different domains describe a similar harm, prefer the candidate whose domain fits the harm the article reports, "
                    "using the tests and tie-break rules below. Decide by intent, target or cause, never by a keyword.\n"
                    + mod.render_domains(t) + "\n" + mod.render_tiebreaks(t))
    raise FileNotFoundError("taxonomy/render.py not found")

_TAX_RULES = None

def pk_system():
    global _TAX_RULES
    tax = ""
    if OPTS["taxonomy_v2"]:
        if _TAX_RULES is None: _TAX_RULES = _taxonomy_rules()
        tax = _TAX_RULES
    return PK_SYSTEM + ("\n" + V10_RULES if OPTS["rules"] == "v10" else "") + ("\n\n" + BOUNDARY_RULES if OPTS["boundary_rules"] else "") + tax

VOTE_CACHE = {}

def short_defn(i, n=700):
    r = CAT[i]; return f"### {i} | {r['risk_title']}\nDefinition: {' '.join((r['description'] or '').split())[:n]}"

def find_twins(cl, M, pick, union):
    """Twins of the pick among this article's shortlist: the reviewer's twin sheet plus a meaning check (article not shown)."""
    others = [i for i in union if i in CAT and canon(i) != pick]
    g = GROUPS["risk_group"].get(pick)
    sheet = [canon(i) for i in others if g and GROUPS["risk_group"].get(i) == g]
    model = []
    if others:
        user = "P:\n" + short_defn(pick) + "\n\nCANDIDATES:\n" + "\n\n".join(short_defn(i) for i in others) + "\n\nReturn the JSON object only."
        narrow = OPTS["twin_mode"] == "narrow"
        d = ask(cl, M.get("check", M["pick"]), [TWIN_SYSTEM_NARROW if narrow else TWIN_SYSTEM], 0, user, 300)
        for t in d.get("twins", []) or []:
            t = parse_id(t)
            if t in CAT and canon(t) != pick: model.append(canon(t))
    return list(dict.fromkeys(sheet + model))[:(2 if OPTS["twin_mode"] == "narrow" else 4)]

def majority_contrast(cl, M, a, b, quote, k=3):
    """Ask the contrast question k times; return the majority answer (A, B, BOTH) or ERROR. Repeatability fix."""
    got = []
    if OPTS["rules"] == "v10": k = 2                          # v10: ask A/B then B/A; a preference counts only if both orders agree
    for i in range(k):
        swap = OPTS["rules"] == "v10" and i % 2 == 1
        try:
            v = ask(cl, M["pick"], [CONTRAST_SYSTEM], 0, contrast_packet(b, a, quote) if swap else contrast_packet(a, b, quote), 300)
            ans = str(v.get("better", "")).strip().upper()
            if ans not in ("A", "B", "BOTH"): ans = "ERROR"     # fail closed on empty or odd replies
            if swap and ans in ("A", "B"): ans = "B" if ans == "A" else "A"
            got.append(ans)
        except Exception:
            got.append("ERROR")
    if OPTS["rules"] == "v10":
        if "ERROR" in got: return "ERROR"
        return got[0] if got[0] == got[1] else "BOTH"
    if got.count("ERROR") * 2 > k: return "ERROR"
    top, c = collections.Counter(got).most_common(1)[0]
    return top if c * 2 > k else "BOTH"

def twin_packet(row, text, outs, pick, twin):
    return f"# Article {row}\n\n## ARTICLE\n{text.strip()}\n\n## STEP 1 NOTES\n{notes(outs)}\n\nP (current pick):\n{defn(pick)}\n\nT (near-identical risk):\n{defn(twin)}\n\nReturn the JSON object only."

def defn(i):
    r = CAT[i]; dom = f"\nDomain: {r.get('domains') or 'none'}" if OPTS["taxonomy_v2"] else ""
    return f"### {i} | {r['risk_title']}{dom}\nDefinition: {' '.join((r['description'] or '').split())[:DEF_CHARS]}"

def notes(outs):
    return "\n".join(f"Reader {n}: {d.get('mechanism','')} (supports_ai_risk: {str(d.get('supports_ai_risk')).lower()})" for n, (d, _) in enumerate(outs, 1))

def group_rules(finalists):
    gs = {GROUPS["risk_group"].get(i) for i in finalists if i in CAT} - {None}
    return [f"{g}: {GROUPS['group_note'][g]}" for g in sorted(gs)
            if sum(1 for i in finalists if GROUPS["risk_group"].get(i) == g) >= 2 and g in GROUPS["group_note"]]

def h2h_packet(row, text, outs, finalists):
    body = "\n\n".join(defn(i) if i in CAT else "### NONE | no supported AI risk" for i in finalists)
    rules = group_rules(finalists)
    if rules: body += "\n\n## REVIEWER'S RULE FOR THESE CLOSE RISKS\n" + "\n".join(rules)
    return f"# Final round {row}\n\n## ARTICLE\n{text.strip()}\n\n## STEP 1 NOTES\n{notes(outs)}\n\n## FINALISTS\n{body}\n\nReturn the JSON object only."

def contrast_packet(a, b, quote):
    return f"A:\n{defn(a)}\n\nB:\n{defn(b)}\n\nQUOTE FROM THE ARTICLE:\n{quote}"

def advocate_packet(row, text, outs, pick, rival):
    return f"# Article {row}\n\n## ARTICLE\n{text.strip()}\n\n## STEP 1 NOTES\n{notes(outs)}\n\nP (current pick):\n{defn(pick)}\n\nR (rival):\n{defn(rival)}\n\nReturn the JSON object only."

VERIFY_SYSTEM = ("You are an independent second reviewer. Read the article and the candidate risks from an AI risk catalogue. "
                 "Choose the ONE candidate whose core (title and first sentence of its definition) best matches what the AI system did, or what was "
                 "claimed about it, in THIS article, judged on facts the article reports. Answer NONE if no candidate fits or the article is not about an AI risk. "
                 "Return only this JSON object: {\"pick\": \"RISK-n or NONE\", \"why\": \"one short sentence\"}")

def safety_layer(cl, M, row, text, run_no, use_prec, first):
    """Extra exam-safety gates (off unless asked). They never change the pick, they only send AUTO to REVIEW."""
    res = first
    reasons = []
    if OPTS["consensus"] > 1:
        others = []
        for k in range(2, OPTS["consensus"] + 1):
            try: others.append(run_article_core(cl, M, row, text, run_no * 100 + k, use_prec))
            except Exception as e: others.append({"picked_risk_id": "ERROR", "decision": "REVIEW", "review_reasons": str(e)[:80]})
        allr = [first] + others
        picks = [x.get("picked_risk_id", "") for x in allr]
        top, cnt = collections.Counter(picks).most_common(1)[0]
        if top != first.get("picked_risk_id"):
            res = next(x for x in allr if x.get("picked_risk_id") == top)
        res = dict(res); res["consensus_picks"] = "/".join(picks)
        if cnt < len(allr): reasons.append(f"independent runs disagreed ({'/'.join(picks)})")
        elif any(x.get("decision") != "AUTO" for x in allr): reasons.append("not every independent run would auto-publish")
    res = dict(res)
    if res.get("decision") == "AUTO" and OPTS["strict_auto"] and res.get("picked_risk_id") != "NONE":
        # vote must be unanimous; reviewer notes alone no longer hold (Twin20, 5 Dec: notes are on almost every record, so that rule held 18/20)
        if res.get("agreement") != f"{OPTS['judges']}/{OPTS['judges']}": reasons.append(f"strict gate: vote {res.get('agreement')}")
    if res.get("decision") == "AUTO" and not reasons and OPTS["verifier"] and res.get("picked_risk_id") in CAT:
        cands = [x for x in dict.fromkeys([res["picked_risk_id"]] + str(res.get("finalists", "")).split(";") + str(res.get("votes", "")).split("|")) if x in CAT][:5]
        random.Random(f"verify-{row}").shuffle(cands)
        try:
            v = ask(cl, OPTS["verifier"], [VERIFY_SYSTEM], 0, f"ARTICLE:\n{text.strip()}\n\nCANDIDATES:\n" + "\n\n".join(defn(c) for c in cands) + "\n\nReturn the JSON object only.", 400)
            vp = parse_id(str(v.get("pick", ""))); vp = canon(vp) if vp in CAT else vp
            res["second_opinion"] = f"{vp}: {str(v.get('why', ''))[:160]}"
            if vp != res["picked_risk_id"]: reasons.append(f"second opinion ({OPTS['verifier']}) chose {vp}")
        except Exception:
            res["second_opinion"] = "error"; reasons.append("second opinion failed")
    if res.get("decision") == "AUTO" and not reasons and OPTS["ai_cause"] and res.get("picked_risk_id") in CAT:
        # 5 Dec, blind V7-21 (Cloudflare outage): a non-AI infrastructure failure would have auto-published as an AI risk.
        try:
            central, cause, kind = ai_cause_check(cl, M, text, res["picked_risk_id"])
            res["ai_cause"] = ("AI central: " if central else "AI incidental: ") + cause
            res["article_kind"] = kind
            if central and kind == "COMMENTARY":
                # Asad, 7 Dec (R-111 Schneier): an opinion piece about incidents reported elsewhere is not a new
                # incident; it must not publish as its own risk. A person decides.
                reasons.append("commentary piece: discusses incidents reported elsewhere, no case of its own")
            if not central:
                # Ghassan, 5 Dec: an ordinary IT/infrastructure failure should come out NONE, not a held risk.
                # The set-aside pick stays visible to the reviewer.
                set_aside = res["picked_risk_id"]
                res["set_aside_pick"] = set_aside
                res["picked_risk_id"] = "NONE"
                res["quote"] = ""
                reasons.append(f"AI was not the cause ({cause}); proposed {set_aside} set aside")
        except Exception:
            res["ai_cause"] = "error"; reasons.append("AI-cause check failed")
    if reasons:
        res["decision"] = "REVIEW"
        res["review_reasons"] = "; ".join([r for r in [str(res.get("review_reasons", ""))] if r] + reasons)
    res["safety"] = ";".join(reasons)
    return res

def classify_primary(cl, M, text, res):
    pick = res.get("picked_risk_id", "")
    if pick not in CAT: return res
    try:
        system, model = PRIMARY_SYSTEM, M.get("check", M["pick"])
        if OPTS["taxonomy_v2"]:
            # Asad, 7 Dec: the category is decided per article by the agent, from the shared definitions only
            mod = _tax_module()
            system = ("You decide the risk category of an AI incident record: where the risk comes from and who has to fix it. "
                      "Use only the definitions, tests and tagging rules below.\n\n" + mod.render_categories(mod.load()) +
                      '\n\nReturn only this JSON object: {"primary": "Technical|Operational|Business", "why": "one short sentence"}')
            model = M["pick"]
        v = ask(cl, model, [system], 0, f"ARTICLE:\n{text.strip()}\n\nRISK PICKED: {defn(pick)}\n\nReturn the JSON object only.", 300)
        t = str(v.get("primary", "")).strip().capitalize()
        if t in ("Technical", "Operational", "Business"):
            res = dict(res); res["catalogue_primary_risk"] = res.get("primary_risk", ""); res["primary_risk"] = f"{t} Risks"; res["primary_why"] = str(v.get("why", ""))[:200]
        elif OPTS["taxonomy_v2"]:
            res = dict(res); res["catalogue_primary_risk"] = res.get("primary_risk", ""); res["primary_risk"] = ""; res["primary_why"] = "category agent gave no valid answer"
    except Exception:
        if OPTS["taxonomy_v2"]:  # the catalogue column is no longer used; leave it for the record step to decide
            res = dict(res); res["catalogue_primary_risk"] = res.get("primary_risk", ""); res["primary_risk"] = ""; res["primary_why"] = "category check failed"
    return res

# Grader's boundary rules as a deterministic swap (no API calls). Checked free on 100 graded rows, 6 Dec:
# 77 -> 82 right, 0 broken. A swap only happens when the pick is in the family, the grader's official sibling
# was on this article's shortlist, and the article states the trigger. Swapped records are held for review.
# Ghassan's boundary rules (5 Dec), with his 6 Dec edits built in for: false identification needs evidence of the
# misidentification (an arrest alone is not enough); 956 stays when the article documents unchecked reliance;
# automated driving goes to 927; 1246 stays for exposure through human annotation (D19, D21); 158/1188 stay when the
# narrower identity-theft mechanism is documented (V7-22), otherwise broader impersonation is 563 (H04). Rulings 6 Dec.
RELIANCE = r"relied|reliance|without (checking|verif|review)|unchecked|blindly|no human (review|check)|rubber[- ]stamp"
MISIDENTIFIED = r"misidentif|false (match|positive|identification)|mistaken identity|wrong(ly)? identif|incorrect(ly)? (match|identif)|wrong (person|man|woman)"
DRIVING = r"self-driving|autonomous (vehicle|car|driving)|robotaxi|autopilot|driverless"
ANNOTATION = r"annotat|contractor|human review|reviewers? (listen|watch|saw|heard)|labell?ers?|transcri(b|pt)"
IDENTITY_THEFT = r"identity theft|stole\w* (his|her|their)? ?identit|fake accounts?|in (his|her|their) name|account takeover|opened accounts?"
# (name, picks it applies to, target, trigger in the article, veto in the article, also required in the article)
# B5 is about a safety detector failing (weapons detection and similar), not any article that mentions injuries (D29).
SAFETY_DETECTOR = r"detect\w*|misclassif\w*|false (alarm|alert|positive)s?|misidentif\w*|flagged"
BOUNDARY_SWAPS = [
    ("B2 wrong output", {"RISK-1112", "RISK-281"}, "RISK-1113", r"mistranslat|translat\w* (error|wrong)|false (answer|claim|information)|made[- ]up|fabricat\w* (fact|answer|citation)|hallucinat", None, None),
    ("B2 wrong output (no documented reliance)", {"RISK-956"}, "RISK-1113", r"mistranslat|translat\w* (error|wrong)|false (answer|claim|information)|made[- ]up|fabricat\w* (fact|answer|citation)|hallucinat", RELIANCE, None),
    ("B2 identity", {"RISK-1112"}, "RISK-1001", r"translat|misrepresent|mislabel", None, None),
    ("B3 false identification", {"RISK-1127", "RISK-760", "RISK-956"}, "RISK-716", r"\barrest|detain|detention|wrongful(ly)? (jail|imprison)", None, MISIDENTIFIED),
    ("B4 data", {"RISK-1119"}, "RISK-413", r"personal (data|information)|address|privacy|recordings|footage", r"\bbug\b|glitch|outage", None),
    ("B4 data (no annotation exposure)", {"RISK-1246"}, "RISK-413", r"personal (data|information)|address|privacy|recordings|footage", ANNOTATION, None),
    ("B5 driving", {"RISK-854", "RISK-270"}, "RISK-927", DRIVING, None, None),
    ("B5 safety", {"RISK-854"}, "RISK-270", r"weapon|gun|firearm|injur|physical harm|safety-critical", DRIVING, SAFETY_DETECTOR),
    ("B6 impersonation", {"RISK-158", "RISK-1188"}, "RISK-563", r"impersonat|pretend\w* to be|posing as", IDENTITY_THEFT, None),
    ("B6 fake recording", {"RISK-158", "RISK-1188", "RISK-893"}, "RISK-82", r"(fake|fabricated|synthetic|deepfake) (audio|recording|video|image|voice)", None, None),
    # Ghassan's 11-miss review (6 Dec): rank the documented mechanism ahead of the topic. PROVISIONAL: written after
    # reading those misses; kept only if they hold on a fresh blind set.
    ("M individual verification failure blocks work", {"RISK-1127"}, "RISK-760", r"failed (facial |face |identity |selfie )?(recognition|verification|id) check|removed from the platform|deactivat\w+|account (was )?(closed|suspended)", r"across (groups|demographics)|disparit|audit found|study found", None),
    ("M workforce decision, not a capability claim", {"RISK-841"}, "RISK-330", r"job cuts|layoffs?|redundanc|cut \d+ (jobs|roles|staff)|replac\w* (staff|workers|employees)", r"misled|overstat|false claims?|ai[- ]washing|capabilit\w* claims?", None),
    ("M amplification of existing content", {"RISK-385"}, "RISK-780", r"promot\w+|amplif\w+|recommend\w+|boost\w*|news ?feed|algorithm\w* (push|spread|favou?r)", r"ai-generated|deepfake|synthetic", None),
    ("M agent's destructive action", {"RISK-927"}, "RISK-526", r"\bagents?\b|agentic|coding assistant", DRIVING, None),
]

def apply_boundary_swap(res, text):
    pick = res.get("picked_risk_id", "")
    cands = set(str(res.get("shortlist_ids", "")).split(";")) | set(str(res.get("finalists", "")).split(";"))
    # Retrieval fix (6 Dec): the readers often list one member of a close-risk family and never its official sibling
    # (7 of 18 misses). If any family member is on the list, its sibling counts as a candidate for the rules below.
    # No AI call: the rules still need the article's own words to fire, and a swapped record is held for a person.
    for members, add in BOUNDARY_FAMILIES:
        if cands & set(members): cands |= set(add)
    low = text.lower()
    for name, fam, tgt, trig, veto, need in BOUNDARY_SWAPS:
        voted = {v for v in str(res.get("domain_votes", "")).split(";") if v}
        if OPTS["domain_first"] and voted and (CAT.get(tgt, {}).get("domains") or "") not in voted: continue  # never leave the chosen domains
        if pick in fam and tgt in cands and tgt in CAT and re.search(trig, low) and not (veto and re.search(veto, low)) and not (need and not re.search(need, low)):
            res = dict(res); res["boundary_rule"] = f"{name}: {pick} -> {tgt}"; res["picked_risk_id"] = tgt
            res["mit_domain"] = CAT[tgt]["domains"]; res["primary_risk"] = CAT[tgt]["primary_risk"]
            res["decision"] = "REVIEW"
            res["review_reasons"] = "; ".join([x for x in [str(res.get("review_reasons", ""))] if x] + [f"grader boundary rule {name} changed {pick} to {tgt}; check the quote"])
            return res
    return res

# AI-Q's own buyer-form vocabulary (AI-Q-dev frontend/src/constants/buyerCotsOptions.ts), so AI-Q can match
# evidence to a buyer's use case without translating. Ghassan, 6 Dec: use case first, then data, jurisdiction,
# affected groups; leave unknowns explicit.
AIQ_VOCAB = {
    "use_case_types": ["Draft or generate content", "Summarise documents", "Answer questions from internal knowledge", "Write or review code",
                       "Classify or route items", "Extract data from documents", "Recommend an action to a person", "Take an action automatically",
                       "Translate", "Transcribe"],
    "decision_domains": ["Hiring or promotion", "Credit or lending", "Insurance pricing or claims", "Medical or clinical", "Education or admissions",
                         "Benefits or eligibility", "Performance management", "Law enforcement or immigration", "Affects vulnerable populations"],
    "data_classes": ["Public content", "Internal business documents", "Source code", "Customer PII", "Financial account data", "Payment card data",
                     "Health information", "Employee HR records", "Government identifiers", "Children's data", "Biometric data"],
    "jurisdictions": ["US", "EU/EEA", "UK", "Canada", "Japan", "China", "Australia", "Brazil", "India", "Other"],
}
TAGS_SYSTEM = ("You tag an AI-incident article so buyers can see whether it applies to their own use of AI. Use ONLY what the article states; "
               "never guess. For each field pick zero or more values from its list, exactly as written. If the article does not say, return an empty "
               "list and add the field name to \"unknown\".\n" + "\n".join(f"{k}: {json.dumps(v)}" for k, v in AIQ_VOCAB.items()) +
               "\nuse_case_types = what the AI system was being used to do. decision_domains = the decision area the AI affected. data_classes = the kinds "
               "of data the AI used or exposed. jurisdictions = where the incident happened or whose residents were affected. affected_groups = up to 3 "
               "short plain phrases for who was harmed or put at risk (e.g. \"job applicants\", \"teenage users\"), from the article.\n"
               "Return only this JSON object: {\"use_case_types\": [], \"decision_domains\": [], \"data_classes\": [], \"jurisdictions\": [], "
               "\"affected_groups\": [], \"unknown\": [], \"why\": \"one short sentence\"}")

def tag_article(cl, M, text, res):
    """Use-case / decision / data / jurisdiction tags in AI-Q's vocabulary. Only for records with a risk; never changes the pick."""
    if res.get("picked_risk_id") not in CAT: return res
    try:
        v = ask(cl, M["pick"], [TAGS_SYSTEM], 0, f"ARTICLE:\n{text.strip()}\n\nRISK PICKED: {defn(res['picked_risk_id'])}\n\nReturn the JSON object only.", 400)
        tags = {k: [x for x in (v.get(k) or []) if x in allowed] for k, allowed in AIQ_VOCAB.items()}
        tags["affected_groups"] = [str(x).strip()[:60] for x in (v.get("affected_groups") or []) if str(x).strip()][:3]
        tags["unknown"] = sorted({k for k in [*AIQ_VOCAB, "affected_groups"] if not tags.get(k)})
        res = dict(res); res["aiq_tags"] = tags
    except Exception as e:
        res = dict(res); res["aiq_tags"] = {"error": str(e)[:120]}
    return res

# ---------- Asad, 7 Dec (follow-up 2): three specialist agents, each does domain -> risk -> category in ONE pass ----------
# Technical, Operational and Business specialists read the same article from their own angle ("they're going to look at
# every single one very differently"), each decides the domain from the 7 definitions, picks from that domain's risks,
# then the category. The three answers are cross-matched in code; one deciding call only when no two agree.
_SPEC = {}

def _guidance():
    keep = [l for l in SL_RAW.splitlines() if re.match(r"^(1\. Mechanism|2\. Gate|3\. Shortlist)", l.strip())]
    return "\n".join(keep).replace("Choose exactly 10 catalogue risks", "Choose the five catalogue risks")

def specialist_parts():
    if "parts" not in _SPEC:
        mod = _tax_module(); t = mod.load()
        _SPEC["lens"] = {c["stored"].split()[0]: f'{c["definition"]}. Test: {c["test"]}' for c in t["categories"]}
        head = ("You are one of three analysts who each map the same news or regulator article to a risk in an AI risk catalogue, "
                "independently. "
                "Use only the article text. Work in this order, all in this one answer:\n"
                "1. DOMAIN. Decide which ONE of the seven domains the article's main harm belongs to, using only the definitions, tests and "
                "tie-break rules below. Decide by intent, target or cause, never by a keyword. Name exactly one domain.\n"
                "2. RISK. Look at the catalogue risks listed under that domain. Choose the five that best match how the harm happened, "
                "then pick the single best one. The catalogue files some near-identical risks under two domains: if a near-identical risk "
                "listed under another domain fits better, you may choose it. Pick NONE only when the article shows no harm that runs through "
                "an AI system or a claim about one.\n"
                "3. QUOTE. Copy 12 to 30 consecutive words from the article, exactly as written, that show the deciding fact.\n"
                "4. CATEGORY. Technical, Operational or Business, using the category definitions below.\n"
                "5. KIND. INCIDENT when the article reports a specific event that happened; COMMENTARY for opinion, forecast or general discussion.\n\n"
                "HOW TO MATCH (our reviewer's guidance)\n" + _guidance() + "\n" + V10_RULES + "\n" + BOUNDARY_RULES + "\n\n"
                + mod.render_domains(t) + "\n\n" + mod.render_tiebreaks(t) + "\n\n" + mod.render_categories(t) + "\n\n"
                'Return only this JSON object: {"domain": "exact domain name", "domain_why": "one sentence", '
                '"top5": ["RISK-n", "RISK-n", "RISK-n", "RISK-n", "RISK-n"], "pick": "RISK-n or NONE", "why": "one or two sentences: the deciding fact", '
                '"quote": "12 to 30 consecutive words from the article", "category": "Technical|Operational|Business", "category_why": "one sentence", '
                '"kind": "INCIDENT|COMMENTARY"}')
        by_dom = collections.defaultdict(list)
        for l in LINES:
            i = l.split("|", 1)[0].strip()
            by_dom[(CAT.get(i, {}).get("domains") or "").strip() or "(no domain)"].append(l)
        doms = sorted(by_dom)
        # three agents, same instructions; each sees the domains in a different order so they read independently
        _SPEC["parts"] = [[head, "CATALOGUE, GROUPED BY DOMAIN\n" + "\n\n".join(f"## {d}\n" + "\n".join(by_dom[d]) for d in doms[k:] + doms[:k])]
                          for k in (0, 2, 5)]
    return _SPEC["parts"], _SPEC["lens"]

def _spec_answer(d, text):
    pick = parse_id(d.get("pick", "")); pick = canon(pick) if pick in CAT else pick
    top = [canon(parse_id(x)) for x in (d.get("top5") or []) if parse_id(x) in CAT]
    cat = str(d.get("category", "")).strip().capitalize()
    q = str(d.get("quote", ""))
    return {"domain": _canon_domain(d.get("domain")), "pick": pick if (pick in CAT or pick == "NONE") else "",
            "top5": list(dict.fromkeys(top)), "why": str(d.get("why", ""))[:300], "quote": q,
            "quote_ok": bool(q.strip()) and norm(q) in norm(text) and quote_long_enough(q),
            "category": cat if cat in ("Technical", "Operational", "Business") else "",
            "kind": str(d.get("kind", "")).strip().upper()}

DECIDER_SYSTEM = ("Three analysts independently mapped the same article to different catalogue risks. Read the article and the candidates "
                  "and choose the single risk whose definition matches the article's deciding fact best, or NONE if the article shows no "
                  "harm that runs through an AI system or a claim about one. First state the deciding fact, then choose. "
                  'Return only this JSON object: {"deciding_fact": "...", "pick": "RISK-n or NONE", '
                  '"quote": "12 to 30 consecutive words from the article, exactly as written"}')

def run_article_specialists(cl, M, row, text):
    parts, lens = specialist_parts()
    answers = []
    user = f"ARTICLE:\n{text}\n\nReturn the JSON object only."
    for k, name in enumerate(("Agent 1", "Agent 2", "Agent 3")):
        try: answers.append((name, _spec_answer(ask(cl, M["pick"], parts[k], 2, user, 1200), text)))
        except Exception as e: answers.append((name, {"domain": "", "pick": "", "top5": [], "why": f"failed: {str(e)[:80]}", "quote": "", "quote_ok": False, "category": "", "kind": ""}))
    picks = [a["pick"] for _, a in answers if a["pick"]]
    votes = collections.Counter(picks)
    flags, deciding_fact = [], ""
    top_pick, n = votes.most_common(1)[0] if votes else ("", 0)
    if n >= 2:
        final = top_pick
    else:
        cands = list(dict.fromkeys([p for p in picks if p in CAT] + [i for _, a in answers for i in a["top5"]]))[:12]
        notes_ = "\n".join(f"- {nm} picked {a['pick'] or '(no answer)'}: {a['why']}" for nm, a in answers)
        try:
            d = ask(cl, M["pick"], [DECIDER_SYSTEM], 0, f"ARTICLE:\n{text}\n\nWHAT THE ANALYSTS SAID\n{notes_}\n\nCANDIDATES\n"
                    + "\n\n".join(defn(i) for i in cands) + "\n\nReturn the JSON object only.", 800)
            fp = parse_id(d.get("pick", "")); fp = canon(fp) if fp in CAT else fp
            final = fp if (fp in cands or fp == "NONE") else (picks[0] if picks else "NONE")
            deciding_fact = str(d.get("deciding_fact", ""))[:400]
            dq = str(d.get("quote", ""))
            if dq and norm(dq) in norm(text): answers.append(("Decider", {"pick": final, "quote": dq, "quote_ok": True, "category": "", "domain": "", "top5": [], "why": deciding_fact, "kind": ""}))
        except Exception:
            final = picks[0] if picks else "NONE"; flags.append("deciding call failed")
        flags.append("the three agents picked different risks")
    backers = [a for _, a in answers if a.get("pick") == final]
    quote = next((a["quote"] for a in backers if a.get("quote_ok")), "")
    cats = collections.Counter(a["category"] for a in backers if a.get("category")) or collections.Counter(a["category"] for _, a in answers if a.get("category"))
    category = cats.most_common(1)[0][0] if cats else ""
    kinds = collections.Counter(a["kind"] for _, a in answers if a.get("kind"))
    agree = votes.get(final, 0)
    if final in CAT:
        if agree < 3: flags.append(f"{agree} of 3 agents picked {final}")
        if not quote: flags.append("quote not word for word")
        if kinds.get("COMMENTARY", 0) >= 2: flags.append("commentary, not a reported incident")
        if not category: flags.append("no category decided")
    else:
        flags.append("agents found no AI risk in this article")
    if any(not a.get("pick") for nm, a in answers if nm != "Decider"): flags.append("an agent gave no usable answer")
    res = {"row_id": row, "picked_risk_id": final, "picked_raw_id": final, "vote_winner": top_pick, "finalists": ";".join(dict.fromkeys(picks)),
           "deciding_fact": deciding_fact or next((a["why"] for a in backers if a.get("why")), ""), "quote": quote,
           "primary_risk": f"{category} Risks" if (category and final in CAT) else "", "catalogue_primary_risk": "",
           "secondary_risks": "", "mit_domain": CAT[final]["domains"] if final in CAT else "",
           "domain_votes": ";".join(a["domain"] for nm, a in answers if nm != "Decider"),
           "raw_votes": ";".join(f"{nm}:{a['pick'] or '-'}" for nm, a in answers if nm != "Decider"),
           "votes": ";".join(f"{nm}:{a['pick'] or '-'}" for nm, a in answers if nm != "Decider"),
           "agreement": f"{agree}/3", "article_kind": "COMMENTARY" if kinds.get("COMMENTARY", 0) >= 2 else ("INCIDENT" if kinds else ""),
           "decision": "REVIEW" if flags else "AUTO", "review_reasons": "; ".join(flags),
           "reviewer_notes": " | ".join(f"{nm}: {a['domain'] or '-'} / {a['pick'] or '-'} / {a['category'] or '-'}" for nm, a in answers if nm != "Decider"),
           "rules": "specialists", "processing_status": "ok"}
    return res

# ---------- Asad's diagram (7 Dec): two passes, shared domain ----------
# Article -> 3 agents each pick 1 domain + quote -> domain vote (2 of 3 agree, else human review)
# -> 3 agents each pick from that domain -> risk alignment (2 of 3 agree, else human review)
# -> rules tag Technical/Operational/Business (not stored in the catalogue) -> evidence check (publish or hold).
_POOL_TEXT = {}

def _pool_lines(domain):
    """Every risk in the domain (plus its near-identical copies filed elsewhere) with title and the first sentence of its definition."""
    if domain not in _POOL_TEXT:
        out = []
        for i in [i for i in CAT if (CAT[i].get("domains") or "").strip() == domain and i in LINE_BY_ID]:   # exactly that domain
            r = CAT[i]; d = " ".join((r.get("description") or "").split())
            sents = re.split(r"(?<=[.!?])\s", d)
            first = sents[0] if len(sents[0]) >= 120 or len(sents) == 1 else sents[0] + " " + sents[1]
            out.append(f"{i} | {r['risk_title'].strip()} :: {first[:450]}")
        _POOL_TEXT[domain] = out
    return _POOL_TEXT[domain]

DIAGRAM_PICK_HEAD = ("You map one news or regulator article to a risk in an AI risk catalogue. The domain has already been decided; the list "
                     "below holds every catalogue risk in that domain, each with its title and the first sentence of its definition. "
                     "Pick the single risk whose definition matches how the harm in the article happened: who acted, what the AI system did "
                     "(or what was claimed about it), and the kind of harm. " "Choose the most specific candidate whose core matches what the article reports actually happened; a general failure risk is right when the article's story is the malfunction itself. " "What counts as an AI system: driver-assistance and automated-driving software, recognition and detection systems, recommendation and ranking systems, chatbots and other generative models. An outage or bug in ordinary software, network or database configuration is not an AI risk, so it is NONE unless the article says an AI system caused it, or the failure exposed personal data or harmed people through an AI feature. If an ordinary configuration, database or file change broke a product that happens to contain an AI model, and the model itself did nothing wrong, that is also NONE. Software that applies a fixed rule a person wrote (such as an age cutoff) is not an AI system either. " "Pick NONE only when the article shows no harm that runs through "
                     "an AI system or a claim about one. Never pick a risk that is not on the list.\n\nHOW TO MATCH (our reviewer's guidance)\n")

def _domain_pass(cl, M, text):
    systems = domain_systems(); out = []
    user = f"ARTICLE:\n{text[:8000]}\n\nReturn the JSON object only."
    for k in range(3):
        try:
            d = ask(cl, M["short"], [systems[(k * 3) % len(systems)]], 1, user, 1200, raw_fallback=True)
            if "_raw" in d:   # no JSON in the reply: take the first domain it names, no quote
                d = {"domain": d["_raw"], "why": "read from a plain-text reply", "quote": ""}
            q = str(d.get("quote", ""))
            out.append({"domain": _canon_domain(d.get("domain")), "quote": q, "quote_ok": bool(q.strip()) and norm(q) in norm(text), "why": str(d.get("why", ""))[:200]})
        except Exception as e:
            out.append({"domain": "", "quote": "", "quote_ok": False, "why": f"failed: {str(e)[:60]}"})
    return out

MAX_TEXT = 60000   # very long PDFs: keep under the model's context; quotes still come from the text read

def run_article_diagram(cl, M, row, text):
    flags = []
    text = text[:MAX_TEXT]
    doms = _domain_pass(cl, M, text)
    if all(d["why"].startswith("failed") for d in doms):
        raise RuntimeError("all three domain agents failed: " + doms[0]["why"])
    dv = collections.Counter(d["domain"] for d in doms if d["domain"])
    domain, dn = dv.most_common(1)[0] if dv else ("", 0)
    base = {"row_id": row, "picked_raw_id": "", "secondary_risks": "", "catalogue_primary_risk": "", "rules": "diagram",
            "domain_votes": ";".join(d["domain"] for d in doms), "processing_status": "ok"}
    if dn < 2:
        return {**base, "picked_risk_id": "", "vote_winner": "", "finalists": "", "mit_domain": "", "primary_risk": "", "quote": "",
                "raw_votes": "", "votes": "", "agreement": "domain 0/3" if not dv else f"domain {dn}/3",
                "decision": "REVIEW", "review_reasons": "the three agents did not agree on a domain (" + " / ".join(d["domain"] or "-" for d in doms) + "); held for a person",
                "reviewer_notes": " | ".join(f"Agent {k+1}: {d['domain'] or '-'} - {d['why']} (quote{'' if d['quote_ok'] else ' NOT word for word'}: {d['quote'][:160]})" for k, d in enumerate(doms))}
    pool = _pool_lines(domain); allowed = {l.split("|", 1)[0].strip() for l in pool}
    head = DIAGRAM_PICK_HEAD + _guidance().replace("Choose the five catalogue risks", "Consider the catalogue risks") + "\n" + V10_RULES + \
           '\nFirst list your top five risks from the list, best match first, then give your pick (normally your first one, or NONE). ' \
           'Return only this JSON object: {"top5": ["RISK-n", "RISK-n", "RISK-n", "RISK-n", "RISK-n"], "pick": "RISK-n or NONE", ' \
           '"why": "one or two sentences: the deciding fact", "quote": "12 to 30 consecutive words from the article, exactly as written"}'
    orders = [pool, pool[::-1], sorted(pool, key=lambda l: l.split("|", 1)[-1].strip().lower())]
    picks = []
    for k in range(3):
        try:
            d = ask(cl, M["pick"], [head, f"DOMAIN: {domain}\nRISKS IN THIS DOMAIN\n" + "\n".join(orders[k])], 2, f"ARTICLE:\n{text}\n\nReturn the JSON object only.", 1500)
            p = parse_id(d.get("pick", ""))                   # no duplicate-map collapsing: the December catalogue has unique titles
            if p in CAT and p not in allowed: p = ""          # never outside the shared domain
            if p not in CAT and p != "NONE": p = ""
            q = str(d.get("quote", ""))
            top = [t for t in dict.fromkeys(parse_id(x) for x in (d.get("top5") or [])) if t in allowed][:5]
            if p in allowed and p not in top: top = [p] + top[:4]
            picks.append({"pick": p, "top5": top, "why": str(d.get("why", ""))[:300], "quote": q, "quote_ok": bool(q.strip()) and norm(q) in norm(text) and quote_long_enough(q)})
        except Exception as e:
            picks.append({"pick": "", "top5": [], "why": f"failed: {str(e)[:60]}", "quote": "", "quote_ok": False})
    if all(p["why"].startswith("failed") for p in picks):
        raise RuntimeError("all three risk agents failed: " + picks[0]["why"])
    rv = collections.Counter(p["pick"] for p in picks if p["pick"])
    final, rn = rv.most_common(1)[0] if rv else ("", 0)
    cross = False
    if rn < 2:
        # Asad (call 3): "they pick their top five ... we agree, cross-matched". A risk on at least 2 of the 3 agents'
        # top-five lists counts as 2-of-3 agreement; ties go to the risk ranked higher across the lists.
        seen = collections.Counter(); rank = collections.defaultdict(int)
        for p in picks:
            for r_, t in enumerate(p["top5"]): seen[t] += 1; rank[t] += 5 - r_
        shared = [t for t in seen if seen[t] >= 2]
        if shared:
            final = max(shared, key=lambda t: (seen[t], rank[t])); rn = seen[final]; cross = True
    res = {**base, "vote_winner": final, "finalists": ";".join(dict.fromkeys(p["pick"] for p in picks if p["pick"])),
           "raw_votes": ";".join(p["pick"] or "-" for p in picks), "votes": ";".join(p["pick"] or "-" for p in picks),
           "agreement": f"domain {dn}/3, risk {rn}/3" + (" (top-five cross-match)" if cross else ""),
           "reviewer_notes": ("all readers: no AI risk. " if all(p["pick"] == "NONE" for p in picks) else "")
                             + "Domain " + domain + " | " + " | ".join(f"Agent {k+1}: {p['pick'] or '-'} (top five: {', '.join(p['top5']) or '-'}) - {p['why']}" for k, p in enumerate(picks))}
    if rn < 2:
        return {**res, "picked_risk_id": "", "mit_domain": "", "primary_risk": "", "quote": "", "decision": "REVIEW",
                "review_reasons": f"the three agents did not agree on a risk in {domain} ({res['raw_votes']}); held for a person"}
    backers = [p for p in picks if p["pick"] == final] or [p for p in picks if final in p["top5"]]
    quote = next((p["quote"] for p in backers if p["quote_ok"]), "")
    res.update({"picked_risk_id": final, "picked_raw_id": final, "quote": quote, "deciding_fact": next((p["why"] for p in backers if p["why"]), ""),
                "mit_domain": CAT[final]["domains"] if final in CAT else "", "primary_risk": ""})
    if final == "NONE":
        flags.append("agents found no AI risk in this article")
    else:
        res = classify_primary(cl, M, text, res)            # rules tag T / O / B from the shared category definitions
        if not res.get("primary_risk"): flags.append("no category decided")
        if not quote: flags.append("evidence check: no word-for-word quote")
        if cross: flags.append(f"agents agreed on {final} only through their top-five lists, not their first picks; a person confirms")
    res["decision"] = "REVIEW" if flags else "AUTO"
    res["review_reasons"] = "; ".join(flags)
    return res

# ---------- Asad's diagram + two safety nets (7 Dec evening, after the first 58-run results) ----------
# Same boxes: 3 agents vote on the domain (2 of 3), 3 agents pick from the domain (2 of 3), T/O/B per article, evidence check.
# Safety net 1: each domain agent also names its second domain; every domain named by at least 2 agents is searched
#   (the domain step was hiding the right risk when the agents' first choice differed from the catalogue's filing).
# Safety net 2: one judge reads the FULL definitions of the agents' shared candidates (at most 10) and picks
#   (one-line definitions made agents pick near-duplicates). Publishes on its own only if the judge's pick is on at least
#   2 agents' top-five lists; otherwise a person confirms. No risk-ID rules.
JUDGE_SYSTEM = ("You make the final choice for one news or regulator article. Three analysts each listed their top five catalogue risks; "
                "the candidates below are the ones they shared, with each risk's full definition and its domain. Choose the single "
                "candidate whose definition matches how the harm in the article happened: who acted, what the AI system did (or what was "
                "claimed about it), and the kind of harm. Prefer the risk whose core mechanism is the article's mechanism over a broader "
                "or narrower neighbour; a near-identical risk that adds a detail the article does not report loses. Name the harm the "
                "article is about, not a contributing technical detail. " "Choose the most specific candidate whose core matches what the article reports actually happened; a general failure risk is right when the article's story is the malfunction itself. " "What counts as an AI system: driver-assistance and automated-driving software, recognition and detection systems, recommendation and ranking systems, chatbots and other generative models. An outage or bug in ordinary software, network or database configuration is not an AI risk, so it is NONE unless the article says an AI system caused it, or the failure exposed personal data or harmed people through an AI feature. If an ordinary configuration, database or file change broke a product that happens to contain an AI model, and the model itself did nothing wrong, that is also NONE. Software that applies a fixed rule a person wrote (such as an age cutoff) is not an AI system either. " "Choose NONE only when "
                "the article shows no harm that runs through an AI system or a claim about one. Never choose a risk that is not listed.\n\n")

def _risk_agents(cl, M, text, domain):
    pool = _pool_lines(domain); allowed = {l.split("|", 1)[0].strip() for l in pool}
    head = DIAGRAM_PICK_HEAD + _guidance().replace("Choose the five catalogue risks", "Consider the catalogue risks") + "\n" + V10_RULES + \
           '\nFirst list your top five risks from the list, best match first, then give your pick (normally your first one, or NONE). ' \
           'Return only this JSON object: {"top5": ["RISK-n", "RISK-n", "RISK-n", "RISK-n", "RISK-n"], "pick": "RISK-n or NONE", ' \
           '"why": "one or two sentences: the deciding fact", "quote": "12 to 30 consecutive words from the article, exactly as written"}'
    orders = [pool, pool[::-1], sorted(pool, key=lambda l: l.split("|", 1)[-1].strip().lower())]
    out = []
    for k in range(3):
        try:
            d = ask(cl, M["pick"], [head, f"DOMAIN: {domain}\nRISKS IN THIS DOMAIN\n" + "\n".join(orders[k])], 2, f"ARTICLE:\n{text}\n\nReturn the JSON object only.", 1500)
            p = parse_id(d.get("pick", ""))
            if p in CAT and p not in allowed: p = ""
            if p not in CAT and p != "NONE": p = ""
            top = [t for t in dict.fromkeys(parse_id(x) for x in (d.get("top5") or [])) if t in allowed][:5]
            if p in allowed and p not in top: top = [p] + top[:4]
            q = str(d.get("quote", ""))
            out.append({"pick": p, "top5": top, "why": str(d.get("why", ""))[:300], "quote": q, "quote_ok": bool(q.strip()) and norm(q) in norm(text) and quote_long_enough(q), "domain": domain})
        except Exception as e:
            out.append({"pick": "", "top5": [], "why": f"failed: {str(e)[:60]}", "quote": "", "quote_ok": False, "domain": domain})
    return out

EVENT_SYSTEM = ("You sort news articles. Answer whether the article REPORTS A SPECIFIC REAL-WORLD EVENT involving an AI system: "
                "an AI system caused, contributed to or nearly caused harm, failed, was misused, or a named party faces an enforcement, "
                "legal or regulatory action over an AI system or claims about one. Answer NO for opinion and analysis pieces, policy or "
                "bill proposals that act on no named party, product launches, research overviews, market or price news, and predictions. "
                'Return only this JSON object: {"reports_event": "YES or NO", "why": "one short sentence"}')

def event_check_enabled():
    return os.environ.get("PICKER_EVENT_CHECK", "1").strip() != "0"

def reports_event(cl, M, text):
    """True if the article reports a real event, False if it reads as commentary/policy/launch news, None if the check failed."""
    try:
        d = ask(cl, M["short"], [EVENT_SYSTEM], 0, f"ARTICLE:\n{text[:8000]}\n\nReturn the JSON object only.", 200)
        v = str(d.get("reports_event", "")).strip().upper()
        return True if v.startswith("Y") else False if v.startswith("N") else None
    except Exception:
        return None

def run_article_diagram_plus(cl, M, row, text):
    flags = []
    text = text[:MAX_TEXT]
    # pass 1: domain vote, with each agent's second choice
    systems = domain_systems(); doms = []
    user = (f"ARTICLE:\n{text[:8000]}\n\nReturn the JSON object only, and add \"second_domain\": the next most likely of the seven "
            "domains (a different one).")
    for k in range(3):
        try:
            d = ask(cl, M["short"], [systems[(k * 3) % len(systems)]], 1, user, 1200, raw_fallback=True)
            if "_raw" in d: d = {"domain": d["_raw"], "second_domain": "", "why": "read from a plain-text reply", "quote": ""}
            q = str(d.get("quote", ""))
            first, second = _canon_domain(d.get("domain")), _canon_domain(d.get("second_domain"))
            doms.append({"domain": first, "second": second if second != first else "", "quote": q, "quote_ok": bool(q.strip()) and norm(q) in norm(text), "why": str(d.get("why", ""))[:200]})
        except Exception as e:
            doms.append({"domain": "", "second": "", "quote": "", "quote_ok": False, "why": f"failed: {str(e)[:60]}"})
    if all(d["why"].startswith("failed") for d in doms):
        raise RuntimeError("all three domain agents failed: " + doms[0]["why"])
    named = collections.Counter(); firsts = collections.Counter(d["domain"] for d in doms if d["domain"])
    for d in doms:
        for x in {d["domain"], d["second"]} - {""}: named[x] += 1
    searched = sorted([x for x in named if named[x] >= 2], key=lambda x: (-firsts[x], -named[x]))[:2]
    base = {"row_id": row, "picked_raw_id": "", "secondary_risks": "", "catalogue_primary_risk": "", "rules": "diagram_plus",
            "domain_votes": ";".join(f"{d['domain']}>{d['second']}" for d in doms), "processing_status": "ok"}
    dom_notes = " | ".join(f"Agent {k+1}: {d['domain'] or '-'} (then {d['second'] or '-'})" for k, d in enumerate(doms))
    if not searched:
        return {**base, "picked_risk_id": "", "vote_winner": "", "finalists": "", "mit_domain": "", "primary_risk": "", "quote": "",
                "raw_votes": "", "votes": "", "agreement": "domain 0/3", "decision": "REVIEW",
                "review_reasons": "the three agents did not agree on a domain (" + " / ".join(d["domain"] or "-" for d in doms) + "); held for a person",
                "reviewer_notes": dom_notes}
    # pass 2: 3 agents per searched domain
    agents = []
    for dm in searched: agents += _risk_agents(cl, M, text, dm)
    if all(a["why"].startswith("failed") for a in agents):
        raise RuntimeError("all risk agents failed: " + agents[0]["why"])
    # NONE: at least 2 of the 3 agents in every searched domain say NONE
    none_all = all(sum(1 for a in agents if a["domain"] == dm and a["pick"] == "NONE") >= 2 for dm in searched)
    seen = collections.Counter(); rank = collections.defaultdict(int)
    for a in agents:
        for r_, t in enumerate(a["top5"]): seen[t] += 1; rank[t] += 5 - r_
    cands = sorted(seen, key=lambda t: (-seen[t], -rank[t]))[:10]
    notes = (("all readers: no AI risk. " if none_all else "") + "Domains " + " + ".join(searched) + " | " + dom_notes + " | "
             + " | ".join(f"{a['domain'][:14]} agent: {a['pick'] or '-'} (top five: {', '.join(a['top5']) or '-'})" for a in agents))
    res = {**base, "finalists": ";".join(cands), "raw_votes": ";".join(a["pick"] or "-" for a in agents), "votes": ";".join(a["pick"] or "-" for a in agents),
           "reviewer_notes": notes}
    if none_all:
        return {**res, "picked_risk_id": "NONE", "vote_winner": "NONE", "mit_domain": "", "primary_risk": "", "quote": "",
                "agreement": f"domain {firsts.most_common(1)[0][1] if firsts else 0}/3, agents NONE", "decision": "REVIEW",
                "review_reasons": "agents found no AI risk in this article"}
    if not cands:
        return {**res, "picked_risk_id": "", "vote_winner": "", "mit_domain": "", "primary_risk": "", "quote": "", "agreement": "no candidates",
                "decision": "REVIEW", "review_reasons": "the agents named no usable risk; held for a person"}
    # judge reads the full definitions of the shared candidates
    tax = _tax_module()
    try:
        d = ask(cl, M["pick"], [JUDGE_SYSTEM + tax.render_tiebreaks(tax.load()) + "\n" + V10_RULES +
                                '\nReturn only this JSON object: {"deciding_fact": "...", "pick": "RISK-n or NONE", "quote": "12 to 30 consecutive words from the article, exactly as written"}'],
                0, f"ARTICLE:\n{text}\n\nCANDIDATES\n" + "\n\n".join(f"{defn(i)}\nDomain: {CAT[i].get('domains')}\nOn {seen[i]} of {len(agents)} analysts' top-five lists" for i in cands)
                + "\n\nReturn the JSON object only.", 1200)
        jp = parse_id(d.get("pick", ""))
        if jp not in cands and jp != "NONE": raise ValueError("judge picked outside the candidates")
        jq = str(d.get("quote", "")); jfact = str(d.get("deciding_fact", ""))[:400]
    except Exception as e:
        jp, jq, jfact = cands[0], "", ""; flags.append(f"judge step failed ({str(e)[:60]}); took the most shared candidate")
    final = jp
    shared = seen.get(final, 0)
    backers = [a for a in agents if final in a["top5"]]
    quote = jq if (jq and norm(jq) in norm(text)) else next((a["quote"] for a in backers if a["quote_ok"]), "")
    res.update({"picked_risk_id": final, "picked_raw_id": final, "vote_winner": cands[0], "quote": quote, "deciding_fact": jfact,
                "mit_domain": CAT[final]["domains"] if final in CAT else "", "primary_risk": "",
                "agreement": f"domain {firsts.most_common(1)[0][1] if firsts else 0}/3, judge's pick on {shared} of {len(agents)} lists"})
    if final == "NONE":
        flags.append("judge found no AI risk in this article")
    else:
        res = classify_primary(cl, M, text, res)
        if not res.get("primary_risk"): flags.append("no category decided")
        if not quote: flags.append("evidence check: no word-for-word quote")
        if shared < 2: flags.append(f"judge's pick {final} was on only {shared} agent list; a person confirms")
        if event_check_enabled():
            # Tested 8 Dec: opinion and policy pieces from AI news feeds were picked as risks. The pick stays; the record is held.
            ev = reports_event(cl, M, text)
            res["reports_event"] = {True: "yes", False: "no", None: "check failed"}[ev]
            if ev is False: flags.append("reads as commentary, policy or product news, not a reported incident; a person confirms")
            elif ev is None: flags.append("incident check failed; a person confirms")
    res["decision"] = "REVIEW" if flags else "AUTO"
    res["review_reasons"] = "; ".join(flags)
    return res

def run_article(cl, M, row, text, run_no, use_prec):
    if OPTS.get("flow") in ("specialists", "diagram", "diagram_plus"):
        text = text[:MAX_TEXT]
        res = {"specialists": run_article_specialists, "diagram": run_article_diagram, "diagram_plus": run_article_diagram_plus}[OPTS["flow"]](cl, M, row, text)
        return tag_article(cl, M, text, res) if OPTS["tags"] else res
    res = run_article_inner(cl, M, row, text, run_no, use_prec)
    if OPTS["boundary_swap"]: res = apply_boundary_swap(res, text)
    res = classify_primary(cl, M, text, res) if OPTS["primary_type"] else res
    return tag_article(cl, M, text, res) if OPTS["tags"] else res

def run_article_inner(cl, M, row, text, run_no, use_prec):
    first = run_article_core(cl, M, row, text, run_no, use_prec)
    if OPTS["consensus"] > 1 or OPTS["strict_auto"] or OPTS["verifier"] or OPTS["ai_cause"]:
        return safety_layer(cl, M, row, text, run_no, use_prec, first)
    return first

SL_CACHE = {}
def strong_votes():
    """Votes needed to count as clear agreement: 4 of 5 as before; with 3 judges it must be all 3 (never looser than 80%)."""
    return math.ceil(0.8 * OPTS["judges"])

def run_article_core(cl, M, row, text, run_no, use_prec):
    key = f"{row}:{hashlib.sha256(text.encode()).hexdigest()[:16]}"
    # extra consensus passes (run_no >= 100) reuse this run's shortlist: shortlist recall is already ~100%, the variance is in the final choice
    if (OPTS["reuse"] or run_no >= 100) and key in SL_CACHE:
        outs = [(d, ids) for d, ids in SL_CACHE[key]["outs"]]; union = SL_CACHE[key]["union"]
        dvotes, pool = SL_CACHE[key].get("votes", []), SL_CACHE[key].get("pool")
    else:
        outs, union, dvotes, pool = shortlists(cl, M, row, text)
        SL_CACHE[key] = {"outs": [[d, ids] for d, ids in outs], "union": union, "votes": dvotes, "pool": pool}
    pool_set = set(pool) if pool is not None else None
    if OPTS["boundary_rules"]:
        # make sure the grader's official sibling is on the list whenever a family member is (domain first: only siblings inside the chosen domains)
        for members, add in BOUNDARY_FAMILIES:
            if any(m in union for m in members):
                union = list(union) + [a for a in add if a in CAT and a not in union and (pool_set is None or a in pool_set)]
    mech = [d.get("mechanism", "") for d, _ in outs]
    gates = [d.get("supports_ai_risk") is True or str(d.get("supports_ai_risk")).lower() == "true" for d, _ in outs]
    if OPTS["skip_not_ai"] and gates and not any(gates):
        # All 3 readers independently say the article shows no AI risk. On the 100 graded articles this happened 11 times;
        # the 5 judges then voted NONE 5/5 every time and all 11 were right. Skip the judges and checks; the record still
        # goes to a person (AIRI holds every NONE for review).
        return {"row_id": row, "picked_risk_id": "NONE", "picked_raw_id": "NONE", "vote_winner": "NONE", "finalists": "", "domain_votes": ";".join(dvotes),
                "deciding_fact": "", "claim_status": "", "aiw_evidence": "", "group_rules_shown": "", "contrast_check": "", "devils_advocate": "",
                "twins": "", "twin_rulings": "", "rules": OPTS["rules"], "override_note": "", "reviewer_notes": "all readers: no AI risk in this article (judges skipped)",
                "fact_check": "n/a", "case_check": "n/a", "primary_risk": "", "secondary_risks": "", "mit_domain": "",
                "raw_votes": "", "votes": "", "agreement": "readers 3/3 not AI", "decision": "AUTO", "review_reasons": "",
                "quote": "", "quote_found_in_text": "", "reason": " | ".join(m for m in mech if m)[:1500], "precedents_shown": "", "precedent_method": "skipped (all readers: not AI)",
                "shortlist_ids": ";".join(union), "supports_ai_risk_readers": "/".join(str(g) for g in gates),
                "input_sha256": hashlib.sha256(text.encode()).hexdigest()}
    vkey = key
    cached_votes = OPTS["reuse_votes"] and vkey in VOTE_CACHE
    precs, prec_method = [], "off"
    if cached_votes:
        precs, prec_method = VOTE_CACHE[vkey]["precs"], VOTE_CACHE[vkey]["prec_method"] + " (reused)"
    elif use_prec and not any(gates):
        prec_method = "none (all readers: not AI)"
    elif use_prec:
        try: precs, prec_method = precedents_llm(cl, M, row, mech), "llm"
        except Exception: precs, prec_method = precedents(row, mech, union), "tfidf_fallback"
    P = []; raw_votes = []
    if cached_votes:
        P = [dict(x) for x in VOTE_CACHE[vkey]["P"]]; raw_votes = list(VOTE_CACHE[vkey]["raw"])
    for p in (range(0) if cached_votes else range(1, OPTS["judges"] + 1)):
        d = ask(cl, M["pick"], [pk_system()], 0, packet(row, text, outs, union, precs, f"v7-run{run_no}-{row}-{p}") + "\n\nReturn the JSON object for this packet only.", 1200)
        pk = parse_id(d.get("pick", "NONE")); raw_votes.append(pk)
        pk = canon(pk) if pk in CAT else pk
        ru = parse_id(d.get("runner_up", "")); ru = canon(ru) if ru in CAT else ru
        P.append({"pick": pk, "runner_up": ru, "quote": d.get("quote", ""), "reason": d.get("reason", "")})
    VOTE_CACHE[vkey] = {"precs": precs, "prec_method": prec_method.replace(" (reused)", ""), "P": [dict(x) for x in P], "raw": list(raw_votes)}
    picks = [p["pick"] for p in P]
    # --- vote (unchanged from v6) ---
    pts = collections.Counter()
    for p in P:
        pts[p["pick"]] += 2
        if p["runner_up"]: pts[p["runner_up"]] += 1
    top, n = collections.Counter(picks).most_common(1)[0]
    if n >= OPTS["judges"] // 2 + 1: vote_pick, agree = top, f"{n}/{OPTS['judges']}"
    else:
        best = max(pts[x] for x in picks); vote_pick, agree, n = [x for x in picks if pts[x] == best][0], "split", 0
    # finalists: top 3 by points among real catalogue risks (+ NONE if anyone voted it)
    finalists = [x for x, _ in pts.most_common() if x in CAT][:3]
    if "NONE" in picks and "NONE" not in finalists: finalists.append("NONE")
    if vote_pick not in finalists: finalists.insert(0, vote_pick)
    flags = []
    # --- v7 fix 4: twin check. Near-identical risks join the head-to-head even if few judges voted for them ---
    twins = []
    if OPTS["twins"] and OPTS["final"] and vote_pick in CAT:
        try:
            twins = find_twins(cl, M, vote_pick, union)
        except Exception:
            flags.append("twin check failed")
        for t in twins:
            if t not in finalists and sum(1 for x in finalists if x in CAT) < 5:
                finalists.insert(len([x for x in finalists if x in CAT]), t)
    # --- v7 fix 1: head-to-head between the finalists only (full definitions) ---
    h2h_pick, deciding_fact, claim_status = vote_pick, "", ""
    real = [x for x in finalists if x in CAT]
    if OPTS["final"] and (len(real) >= 2 or (real and "NONE" in finalists)):
        try:
            d = ask(cl, M["pick"], [pk_system(), H2H_SYSTEM], 0, h2h_packet(row, text, outs, finalists), 1200)
            hp = parse_id(d.get("pick", "")); hp = canon(hp) if hp in CAT else hp
            if hp not in finalists and OPTS["rules"] in ("v9", "v10"):
                flags.append("final round reply unusable")
            if hp in finalists:
                h2h_pick, deciding_fact, claim_status = hp, str(d.get("deciding_fact", "")), str(d.get("status", ""))
                if d.get("quote"): P.append({"pick": hp, "runner_up": "", "quote": d.get("quote", ""), "quote_2": str(d.get("quote_2", "") or ""), "reason": str(d.get("reason", "")) or deciding_fact})
        except Exception:
            flags.append("head-to-head failed")
    override_note = ""
    if OPTS["rules"] in ("v8", "v9", "v10") and h2h_pick != vote_pick and vote_pick in CAT:
        if OPTS["lean_checks"] and n < strong_votes():
            # Lean mode (6 Dec): on the 100 the override path never turned a wrong pick into a right one, so the
            # head-to-head only flags the record for a person; the vote winner stays.
            override_note = f"final round preferred {h2h_pick}; kept the {agree} vote winner"
            flags.append(f"head-to-head preferred {h2h_pick} over the {agree} vote winner")
            h2h_pick = vote_pick
        elif n >= strong_votes():
            override_note = f"final round preferred {h2h_pick}; kept the {agree} vote winner"
            flags.append(f"final round disagreed with a {agree} vote")
            h2h_pick = vote_pick
        else:
            hq = next((p for p in reversed(P) if p["pick"] == h2h_pick and p.get("quote")), None)
            hquote = (hq["quote"] + (" [...] " + hq.get("quote_2", "") if hq and hq.get("quote_2") else "")) if hq else ""
            better = majority_contrast(cl, M, h2h_pick, vote_pick, hquote) if hquote and norm(hq["quote"]) in norm(text) else "NO QUOTE"
            allowed, why = True, ""
            if better == "A" and OPTS["rules"] in ("v9", "v10"):
                try: allowed, why = override_allowed(cl, M, text, vote_pick, h2h_pick, hquote)
                except Exception: allowed, why = False, "override check failed"
            if better != "A":
                override_note = f"final round preferred {h2h_pick} but its quote did not beat {vote_pick} ({better}); kept the vote winner"
                h2h_pick = vote_pick
            elif not allowed:
                override_note = f"final round preferred {h2h_pick} without stronger case-specific evidence ({why}); kept the vote winner {vote_pick}"
                h2h_pick = vote_pick
            else:
                override_note = f"final round overrode the split vote with evidence"
                flags.append(f"head-to-head chose {h2h_pick} over vote winner {vote_pick}")
    elif h2h_pick != vote_pick: flags.append(f"head-to-head chose {h2h_pick} over vote winner {vote_pick}")
    final = h2h_pick
    if final != "NONE" and final not in CAT: final, agree = "NONE", agree + "-invalid"
    same = [p for p in P if p["pick"] == final]
    src = next((p for p in reversed(same) if p["quote"] and norm(p["quote"]) in norm(text)), same[-1] if same else P[0])
    q = src["quote"] if final != "NONE" else ""
    q2 = src.get("quote_2", "") if final != "NONE" else ""
    quote_snapped = ""
    if OPTS["rules"] in ("v9", "v10") and final != "NONE":
        for name in ("q", "q2"):
            val = q if name == "q" else q2
            if val and norm(val) not in norm(text):
                fixed = snap_quote(val, text)
                if fixed:
                    quote_snapped += f"{name} snapped to the article's exact words; "
                    if name == "q": q = fixed
                    else: q2 = fixed
    q_ok = (bool(q) and norm(q) in norm(text) and (not q2 or norm(q2) in norm(text))) if final != "NONE" else True
    rival = next((x for x in finalists if x != final and x in CAT), None)
    # --- v7 fix 2: contrast quote check (does the quote favour the pick over its closest rival?) ---
    contrast = "n/a"
    if OPTS["final"] and not OPTS["lean_checks"] and final != "NONE" and q_ok and rival:
        if OPTS["rules"] in ("v8", "v9", "v10"):
            contrast = majority_contrast(cl, M, final, rival, q + (" [...] " + q2 if q2 else ""))
            if contrast in ("B", "ERROR"): flags.append(f"quote favours {rival} over the pick" if contrast == "B" else "contrast check failed")
        else:
            try:
                v = ask(cl, M["pick"], [CONTRAST_SYSTEM], 0, contrast_packet(final, rival, q + (" [...] " + q2 if q2 else "")), 300)
                contrast = str(v.get("better", "")).strip().upper()
            except Exception:
                contrast = "ERROR"
            clear_cut = n >= strong_votes() and h2h_pick == vote_pick
            if contrast == "B" or contrast == "ERROR" or (contrast != "A" and not clear_cut):
                flags.append(f"quote does not clearly favour the pick over {rival}")
    # --- v8: the quote must prove the deciding fact, not just the topic ---
    fact_check = "n/a"
    if OPTS["rules"] in ("v8", "v9", "v10") and final != "NONE" and q_ok:
        claim = deciding_fact if h2h_pick == final and deciding_fact else src.get("reason", "")
        try:
            if OPTS["rules"] in ("v9", "v10"):
                v = ask(cl, M.get("check", M["pick"]), [ARTICLE_FACT_SYSTEM], 0, f"ARTICLE:\n{text.strip()}\n\nDECIDING FACT:\n{claim}\n\nReturn the JSON object only.", 400)
                shows = v.get("documented") is True or str(v.get("documented")).lower() == "true"
                if str(v.get("documented")).lower() not in ("true", "false"): shows = False
            else:
                v = ask(cl, M.get("check", M["pick"]), [FACT_CHECK_SYSTEM], 0, f"DECIDING FACT:\n{claim}\n\nQUOTE(S) FROM THE ARTICLE:\n{q}" + (f"\n[...]\n{q2}" if q2 else ""), 400)
                shows = v.get("shows_fact") is True or str(v.get("shows_fact")).lower() == "true"
            fact_check = "shows the fact" if shows else f"missing: {str(v.get('missing', ''))[:160]}"
            if not shows: flags.append("article does not document the deciding fact" if OPTS["rules"] in ("v9", "v10") else "quote does not prove the deciding fact")
        except Exception:
            fact_check = "error"; flags.append("fact check failed")
    # --- case check: the quote must be about the article's main incident and show the deciding fact ---
    case_check = "n/a"
    if OPTS["case_check"] and final != "NONE" and q_ok:
        claim = deciding_fact if h2h_pick == final and deciding_fact else src.get("reason", "")
        def _case(qq):
            v = ask(cl, M["pick"], [CASE_SYSTEM], 0, f"ARTICLE:\n{text.strip()}\n\nPICKED RISK: {final} | {CAT[final]['risk_title']}\nDECIDING FACT:\n{claim}\n\nQUOTE:\n{qq}\n\nReturn the JSON object only.", 700)
            sc, sf = str(v.get("same_case")).lower(), str(v.get("shows_fact")).lower()
            if sc not in ("true", "false") or sf not in ("true", "false"): raise ValueError("unusable reply")
            return sc == "true", sf == "true", str(v.get("better_quote", "") or "").strip(), str(v.get("main_incident", ""))[:160]
        try:
            same, shows, better, main_inc = _case(q + (" [...] " + q2 if q2 else ""))
            if same and shows:
                case_check = "quote is about the main incident"
            else:
                bq = better if better and norm(better) in norm(text) else (snap_quote(better, text) if better else "")
                if bq:
                    same2, shows2, _, _ = _case(bq)
                    if same2 and shows2:
                        q, q2 = bq, ""
                        case_check = f"quote replaced with main-incident quote ({main_inc})"
                    else:
                        case_check = f"replacement quote failed ({main_inc})"
                if not case_check.startswith("quote replaced"):
                    if not same:
                        flags.append("quote is not about the article's main incident")
                        if case_check == "n/a": case_check = f"wrong case ({main_inc})"
                    else:
                        case_check = case_check if case_check != "n/a" else f"quote does not show the deciding fact ({main_inc})"
        except Exception:
            case_check = "error"; flags.append("case check failed")
    # --- v7 fix 3: devil's advocate for the closest rival ---
    advocate = "n/a"
    if OPTS["final"] and not OPTS["lean_checks"] and final != "NONE" and rival:
        try:
            v = ask(cl, M["pick"], [pk_system(), ADVOCATE_SYSTEM], 0, advocate_packet(row, text, outs, final, rival), 1500)
            wins = v.get("advocate_wins") is True or str(v.get("advocate_wins")).lower() == "true"
            if OPTS["rules"] in ("v9", "v10") and str(v.get("advocate_wins")).lower() not in ("true", "false"):
                flags.append("devil's advocate reply unusable")
            advocate = "rival wins" if wins else "pick holds"
            if wins: flags.append(f"devil's advocate: {rival} fits better")
        except Exception:
            advocate = "error"; flags.append("devil's advocate failed")
    # --- v7 fix 4b: the pick must beat every twin on a fact the article documents, or the article goes to a person ---
    rulings = []
    family = [x for x in dict.fromkeys([vote_pick] + twins) if x in CAT and x != final]
    if OPTS["twins"] and OPTS["final"] and not OPTS["lean_checks"] and final in CAT:
        for t in family:
            try:
                if OPTS["rules"] in ("v8", "v9", "v10"):
                    v = ask(cl, M["pick"], [pk_system(), TWIN_RULING_V8_SYSTEM], 0, twin_packet(row, text, outs, final, t), 800)
                    verdict = str(v.get("verdict", "")).strip().upper(); gap = str(v.get("gap", "") or "").strip()
                    rulings.append(f"{t}: {verdict}{' | gap: ' + gap[:120] if gap else ''} - {str(v.get('why', ''))[:140]}")
                    if verdict not in ("P", "T", "EQUAL"): flags.append(f"twin ruling reply unusable ({t})")
                    if verdict == "T": flags.append(f"twin {t} fits the documented facts better")
                    elif gap and OPTS["rules"] == "v8": flags.append(f"evidence gap vs twin {t}: {gap[:100]}")
                    continue
                v = ask(cl, M["pick"], [pk_system(), TWIN_RULING_SYSTEM], 0, twin_packet(row, text, outs, final, t), 800)
                verdict = str(v.get("verdict", "")).strip().upper(); fq = str(v.get("fact_quote", "") or "")
                ok = verdict == "P" and bool(fq) and norm(fq) in norm(text)
                rulings.append(f"{t}: {verdict}{'' if ok or verdict != 'P' else ' (fact not word for word)'} - {str(v.get('why', ''))[:160]}")
                if not ok: flags.append(f"twin {t} not ruled out by a fact in the article")
            except Exception:
                rulings.append(f"{t}: error"); flags.append("twin ruling failed")
    aiw_evidence = ""
    if final in CAT and AIW_TITLE.search(CAT[final]["risk_title"] or ""):
        try:
            v = ask(cl, M["pick"], [AIW_SYSTEM], 0, f"ARTICLE:\n{text.strip()}\n\nReturn the JSON object only.", 600)
            cq, fq = str(v.get("claim_quote", "")), str(v.get("finding_quote", ""))
            ok_c, ok_f = bool(cq) and norm(cq) in norm(text), bool(fq) and norm(fq) in norm(text)
            aiw_evidence = f"claim: {cq} || finding: {fq}"
            if not (ok_c and ok_f): flags.append("AI-washing needs both the claim and the regulator's finding, verbatim")
        except Exception:
            flags.append("AI-washing evidence check failed")
    rival_notes = []
    if OPTS["rules"] in ("v9", "v10"):
        rival_sig = [f for f in flags if f.startswith("quote favours")
                     or (f.startswith("devil's advocate:") and f.endswith("fits better"))
                     or (f.startswith("twin ") and f.endswith("fits the documented facts better"))]
        if len(rival_sig) < 2:
            rival_notes = rival_sig; flags = [f for f in flags if f not in rival_sig]
    if OPTS["judges"] > 1 and n < strong_votes(): flags.append(f"fewer than {strong_votes()} of {OPTS['judges']} votes")
    if not q_ok: flags.append("quote not word for word")
    if OPTS["domain_first"]:
        voted = {v for v in dvotes if v}
        if not voted: flags.append("domain agents gave no valid domain; the whole catalogue was searched")
        elif final in CAT and pool_set is not None and final not in pool_set:
            flags.append(f"picked {final} is outside the chosen domain(s) {', '.join(sorted(voted))}")
    if len(set(gates)) > 1: flags.append("readers disagree on AI")
    if final == "NONE" and all(gates): flags.append("NONE but readers said AI-related")
    raw_final = next((rv for rv, p in zip(raw_votes, P) if p["pick"] == final), final)
    return {"row_id": row, "picked_risk_id": final, "picked_raw_id": raw_final, "vote_winner": vote_pick, "finalists": ";".join(finalists),
            "deciding_fact": deciding_fact, "claim_status": claim_status, "aiw_evidence": aiw_evidence, "group_rules_shown": " | ".join(group_rules(finalists)),
            "contrast_check": contrast, "devils_advocate": advocate, "twins": ";".join(twins), "twin_rulings": " | ".join(rulings), "rules": OPTS["rules"], "override_note": override_note, "reviewer_notes": " | ".join(([quote_snapped.strip()] if quote_snapped else []) + rival_notes + [r for r in rulings if "gap:" in r] + ([f"fact check: {fact_check}"] if fact_check not in ("n/a", "shows the fact") else []) + ([f"case check: {case_check}"] if case_check not in ("n/a", "quote is about the main incident") else [])), "fact_check": fact_check, "case_check": case_check,
            "primary_risk": CAT[final]["primary_risk"] if final in CAT else "", "secondary_risks": "" if OPTS["taxonomy_v2"] else (CAT[final]["secondary_risks"] if final in CAT else ""), "mit_domain": CAT[final]["domains"] if final in CAT else "", "domain_votes": ";".join(dvotes),
            "raw_votes": "|".join(raw_votes), "votes": "|".join(picks), "agreement": agree,
            "decision": "REVIEW" if flags else "AUTO", "review_reasons": "; ".join(flags),
            "quote": q + (" [...] " + q2 if q2 else ""), "quote_found_in_text": "yes" if (final != "NONE" and q_ok) else ("" if final == "NONE" else "no"),
            "reason": src["reason"], "precedents_shown": ";".join(f"{p['case']}>{p['pick']}" for p in precs), "precedent_method": prec_method,
            "shortlist_ids": ";".join(union), "supports_ai_risk_readers": "/".join(str(g) for g in gates),
            "input_sha256": hashlib.sha256(text.encode()).hexdigest()}

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--set", required=True)
    ap.add_argument("--runs", type=int, default=1)
    ap.add_argument("--limit", type=int, default=0)
    ap.add_argument("--provider", choices=["bedrock", "bedrock-55", "anthropic", "anthropic-batch"], default="bedrock")
    ap.add_argument("--cache", action="store_true", help="cache system prompts and the article part of the judges' packet (same text, lower price)")
    ap.add_argument("--skip-not-ai", action="store_true", help="when all 3 readers say the article shows no AI risk, return NONE without the judges (the record is still held for review)")
    ap.add_argument("--cache-ttl", choices=["5m", "1h"], default="5m", help="how long system prompts and the catalogue stay cached (1h for articles that arrive minutes apart)")
    ap.add_argument("--check-model", default="", help="cheaper model for the simple checks (tags, fact checks, twin detection), e.g. claude-haiku-4-5")
    ap.add_argument("--boundary-swap", action="store_true", help="apply the reviewer's boundary rules after the pick")
    ap.add_argument("--pick-model", default="")
    ap.add_argument("--profile", default="airi-picker")
    ap.add_argument("--no-precedents", action="store_true")
    ap.add_argument("--judges", type=int, default=5)
    ap.add_argument("--no-final", action="store_true")
    ap.add_argument("--reuse-shortlists", action="store_true")
    ap.add_argument("--auto-publish", action="store_true")
    ap.add_argument("--no-twins", action="store_true")
    ap.add_argument("--twin-mode", choices=["broad", "narrow"], default="broad")
    ap.add_argument("--rules", choices=["v7", "v8", "v9", "v10"], default="v7", help="v8 = reviewer's hold rules; v9 = v8 with gap as a note, rival checks hold only when 2+ agree, article-level fact check")
    ap.add_argument("--case-check", action="store_true", help="hold when the quote is not about the article's main incident; swap in a better main-incident quote when the article has one")
    ap.add_argument("--primary-type", action="store_true", help="classify primary type from the article (reviewer's rule) instead of copying the catalogue label")
    ap.add_argument("--consensus", type=int, default=1, help="run the whole picker N times independently; auto-publish only if all N agree and would auto-publish")
    ap.add_argument("--strict-auto", action="store_true", help="auto-publish only on a unanimous vote with no reviewer notes")
    ap.add_argument("--verifier", default="", help="model for an independent second opinion on auto-publish picks, e.g. claude-opus-5-5")
    ap.add_argument("--ai-cause", action="store_true", help="hold an auto-publish pick when AI is only incidental to the incident (e.g. a plain IT outage)")
    ap.add_argument("--reuse-votes", action="store_true", help="reuse saved judge votes and precedents (isolates later steps)")
    a = ap.parse_args()
    OPTS.update(judges=a.judges, final=not a.no_final, reuse=a.reuse_shortlists, twins=not a.no_twins, twin_mode=a.twin_mode, rules=a.rules, reuse_votes=a.reuse_votes, case_check=a.case_check, consensus=a.consensus, strict_auto=a.strict_auto, verifier=a.verifier, primary_type=a.primary_type, ai_cause=a.ai_cause, cache=a.cache, cache_ttl=a.cache_ttl, boundary_swap=a.boundary_swap, skip_not_ai=a.skip_not_ai)
    if a.consensus > 1 and a.reuse_votes:
        print("NOTE: --consensus needs independent votes, so saved votes are not reused.", flush=True)
        OPTS.update(reuse_votes=False); a.reuse_votes = False
    M = dict(BEDROCK if a.provider == "bedrock" else BEDROCK_55 if a.provider == "bedrock-55" else ANTHROPIC)
    if a.pick_model: M["pick"] = a.pick_model
    if a.check_model: M["check"] = a.check_model
    folder = HERE / "inputs" / a.set
    rows = sorted(p.stem for p in folder.glob("*.txt"))
    if a.limit: rows = rows[:a.limit]
    texts = {r: (folder / f"{r}.txt").read_text(encoding="utf-8") for r in rows}
    out_dir = HERE / "results_v7"; out_dir.mkdir(exist_ok=True)
    cl = Bedrock(a.profile) if a.provider in ("bedrock", "bedrock-55") else (AnthropicBatch() if a.provider == "anthropic-batch" else AnthropicAPI())
    tag = f"{a.set}_{a.provider}_{M['pick'].split('.')[-1]}" + ("_noprec" if a.no_precedents else "") + (f"_j{a.judges}" if a.judges != 5 else "") + ("_nofinal" if a.no_final else "") + ("_notwins" if a.no_twins else ("_twinsnarrow" if a.twin_mode == "narrow" else "_twins")) + (f"_{a.rules}rules" if a.rules != "v7" else "") + ("_casecheck" if a.case_check else "") + (f"_c{a.consensus}" if a.consensus > 1 else "") + ("_strict" if a.strict_auto else "") + ("_verify" if a.verifier else "") + ("_ptype" if a.primary_type else "") + ("_aicause" if a.ai_cause else "") + ("_cache" if a.cache else "") + (f"_check-{a.check_model}" if a.check_model else "") + ("_boundary" if a.boundary_swap else "")
    cache_file = out_dir / f"shortlists_{a.set}_{M['short'].split('.')[-1]}.json"
    if cache_file.exists(): SL_CACHE.update(json.loads(cache_file.read_text()))
    vote_file = out_dir / f"votes_{a.set}_{M['pick'].split('.')[-1]}.json"
    if vote_file.exists(): VOTE_CACHE.update(json.loads(vote_file.read_text()))
    print(f"{len(rows)} articles x {a.runs} run(s) | shortlist {M['short']} | pick {M['pick']} | precedents {'off' if a.no_precedents else 'on'} ({len(BANK)} in bank) | twin map {len(CANON)} ids", flush=True)
    allrows = []
    for run in range(1, a.runs + 1):
        t0 = time.time(); out = []
        with cf.ThreadPoolExecutor(max_workers=120 if a.provider == "anthropic-batch" else 6) as ex:
            futs = {ex.submit(run_article, cl, M, r, texts[r], run, not a.no_precedents): r for r in rows}
            for f in cf.as_completed(futs):
                r = futs[f]
                try: res = f.result(); res["processing_status"] = "success"
                except Exception as e: res = {"row_id": r, "picked_risk_id": "", "processing_status": f"error: {str(e)[:400]}"}
                res["run"] = str(run); out.append(res)
                print(run, r, res.get("picked_risk_id") or res["processing_status"][:160], res.get("agreement", ""), res.get("decision", ""), flush=True)
                if getattr(cl, "money", 0) > float(os.environ.get("MAX_SPEND", "1e9")):
                    print(f"STOPPING: spend ${cl.money:.2f} passed the MAX_SPEND cap. Nothing more will be charged.", flush=True)
                    ex.shutdown(cancel_futures=True); break
                if len(out) >= 4 and all(x["processing_status"] != "success" for x in out):
                    print("STOPPING: every call is failing. Nothing more will be charged.", flush=True)
                    ex.shutdown(cancel_futures=True); sys.exit(1)
        retry = [x["row_id"] for x in out if x["processing_status"] != "success"]
        for r in retry:
            print(f"retrying {r} once", flush=True)
            try:
                res = run_article(cl, M, r, texts[r], run, not a.no_precedents); res["processing_status"] = "success (retried)"
            except Exception as e:
                res = {"row_id": r, "picked_risk_id": "", "processing_status": f"error after retry: {str(e)[:400]}"}
            res["run"] = str(run); out = [x for x in out if x["row_id"] != r] + [res]
            print(run, r, res.get("picked_risk_id") or res["processing_status"][:160], res.get("agreement", ""), res.get("decision", ""), flush=True)
        out.sort(key=lambda x: x["row_id"])
        if a.consensus == 1:
            cache_file.write_text(json.dumps(SL_CACHE))
            if not vote_file.exists() or not a.reuse_votes: vote_file.write_text(json.dumps(VOTE_CACHE))
        if not a.auto_publish:
            for x in out:
                if x.get("decision") == "AUTO": x["decision"] = "SUGGEST (would auto-publish)"
        (out_dir / f"{tag}_run{run}.json").write_text(json.dumps(out, indent=1))
        allrows += out
        print(f"run {run} done in {time.time()-t0:.0f}s, cost so far about ${cl.money:.2f}", flush=True)
    cols = ["run", "row_id", "picked_risk_id", "picked_raw_id", "vote_winner", "finalists", "deciding_fact", "claim_status", "aiw_evidence", "group_rules_shown", "contrast_check", "devils_advocate", "twins", "twin_rulings", "rules", "override_note", "fact_check", "case_check", "consensus_picks", "second_opinion", "ai_cause", "set_aside_pick", "boundary_rule", "safety", "primary_risk", "catalogue_primary_risk", "primary_why", "secondary_risks", "mit_domain", "domain_votes", "reviewer_notes", "raw_votes", "decision", "review_reasons", "processing_status", "votes", "agreement", "quote",
            "quote_found_in_text", "reason", "precedents_shown", "precedent_method", "shortlist_ids", "supports_ai_risk_readers", "input_sha256"]
    with (out_dir / f"{tag}_rows.csv").open("w", newline="", encoding="utf-8") as f:
        w = csv.DictWriter(f, fieldnames=cols, extrasaction="ignore"); w.writeheader(); w.writerows(allrows)
    print(f"\nTokens {dict(cl.u)}\nApprox cost ${cl.money:.2f} (list prices; add ~10% margin). Results in results_v7/")
    n_art = max(1, len(rows) * a.runs)
    print(f"Per article: ${cl.money / n_art:.3f}  (same calls the old way: ${cl.base_money / n_art:.3f})")
    for k, v in cl.by_step.most_common(): print(f"  {k:32s} ${v / n_art:.4f}/article  ({cl.calls[k] / n_art:.1f} calls/article)")
    (out_dir / f"{tag}_cost.json").write_text(json.dumps({"articles": n_art, "total": cl.money, "per_article": cl.money / n_art, "old_way_per_article": cl.base_money / n_art, "by_step": dict(cl.by_step), "calls": dict(cl.calls), "tokens": dict(cl.u)}, indent=1))

if __name__ == "__main__":
    main()
