import { useCallback, useEffect, useId, useMemo, useState } from "react";
import { toast } from "react-toastify";
import { AlertTriangle, CheckCircle2, Clock3, Database, History, RefreshCw, Search, Send, ShieldX, Undo2, X } from "lucide-react";
import type { LucideIcon } from "lucide-react";
import { PageHeader } from "../../Layout/PageHeader";
import { setDocumentPageTitle } from "../../../utils/pageTitle";
import { authFetch } from "../../../utils/authFetch";
import "../Users/usersPage.css";
import "../Jobs/jobsPage.css";
import "../Observability/observabilityPage.css";
import "./aiqEvidencePage.css";

type Json = Record<string, unknown>;
type Decision = { displayId: string; recordId: string; title: string | null; decision: string; reason: string };
type Version = { version: number; status: string; state: string; retraction_reason: string | null; ingested_at: string; record: Json };

async function getJson(path: string, init?: RequestInit): Promise<{ ok: boolean; data: Json }> {
  try {
    const res = await authFetch(`/aiq-evidence${path}`, init);
    return { ok: res.ok, data: (await res.json().catch(() => ({}))) as Json };
  } catch {
    return { ok: false, data: { error: "Network error" } };
  }
}

const s = (v: unknown) => (v == null || v === "" ? "—" : String(v));
const when = (v: unknown) => {
  if (!v) return "—";
  const d = new Date(String(v));
  return Number.isNaN(d.getTime()) ? String(v) : d.toLocaleString();
};
const ids = (v: unknown) => (Array.isArray(v) && v.length ? v.join(", ") : "—");

/** Plain-English reason for the "What AIRI sends" table. */
function plainReason(reason: string): string {
  const r = reason.replace(/^never exported: /, "");
  if (r.startsWith("unchanged")) return "Already sent. Nothing has changed since";
  if (r === "already retracted") return "Already withdrawn from AI-Q";
  if (r.includes("waiting for a person to approve")) return "Waiting for a person to approve it in Review";
  if (r.includes("only sends what a person approved")) return "Published automatically before shadow mode. This server only sends what a person approved";
  if (r.startsWith("fails the export contract")) return r.replace("fails the export contract: ", "AI-Q would refuse it: ");
  if (r.includes("edited after the decision")) return "Edited after approval. Needs a fresh approval";
  if (r.includes("no catalogue risk")) return "Approved without a catalogue risk. Set one in Edit";
  if (r.startsWith("rejected by a reviewer")) return "Rejected in Review. Not sent";
  if (r.startsWith("reviewed and kept in AIRI")) return "Reviewed, kept in AIRI without Move to Risks. Not sent";
  const held = /^held \+ ([A-Z_]+)/.exec(r);
  if (held) return `Held (${held[1]}). Not sent`;
  const pub = /^published \+ ([A-Z_]+): stays in AIRI/.exec(r);
  if (pub) return `Published as ${pub[1]}. Only verified or person-approved records are sent`;
  return r;
}

const TRACKED: [string, string][] = [["suggested_risk_ids", "risk"], ["domain", "domain"], ["likelihood", "likelihood"], ["impact", "impact"], ["risk_title", "title"], ["summary", "summary"], ["quote", "quote"], ["use_case_tags", "use case"], ["jurisdictions", "where"]];

/** The version before this one in the list (versions may arrive newest or oldest first). */
function prevRecord(all: { version: number; record: Record<string, unknown> }[], i: number): Record<string, unknown> | null {
  const v = all[i]!.version;
  const prev = all.filter((x) => x.version < v).sort((a, b) => b.version - a.version)[0];
  return prev ? prev.record : null;
}

/** Plain list of the fields a correction changed, so a reviewer can check it reached AI-Q. */
function changedFrom(cur: Record<string, unknown>, prev: Record<string, unknown> | null): string {
  if (!prev) return "First version";
  const changed = TRACKED.filter(([k]) => JSON.stringify(cur[k] ?? null) !== JSON.stringify(prev[k] ?? null)).map(([k, label]) => {
    const short = (x: unknown) => (Array.isArray(x) ? x.join(", ") : String(x ?? "")).slice(0, 40);
    return ["domain", "likelihood", "impact", "suggested_risk_ids"].includes(k) ? `${label}: ${short(prev[k])} → ${short(cur[k])}` : label;
  });
  return changed.length ? changed.join("; ") : "No field changes";
}

function decisionBadge(d: string) {
  if (d === "send new version") return <span className="aiqEv__badge aiqEv__badge--ok">Will send</span>;
  if (d === "send retraction") return <span className="aiqEv__badge aiqEv__badge--bad">Will withdraw</span>;
  if (d === "unchanged") return <span className="aiqEv__badge aiqEv__badge--info">Already in AI-Q</span>;
  return <span className="aiqEv__badge aiqEv__badge--muted">Not sent</span>;
}

function Metric({ icon: Icon, accent, label, value, hint }: { icon: LucideIcon; accent: string; label: string; value: string; hint: string }) {
  return (
    <article className="obsMetricCard">
      <span className={`obsMetricCard__icon obsMetricCard__icon--${accent}`} aria-hidden><Icon size={22} strokeWidth={2} /></span>
      <div className="obsMetricCard__body">
        <p className="obsMetricCard__label">{label}</p>
        <p className="obsMetricCard__value">{value}</p>
        <p className="obsMetricCard__hint">{hint}</p>
      </div>
    </article>
  );
}

/** Read-only view of the AIRI → AI-Q evidence bridge: what AIRI sends and why, and what AI-Q holds. */
export function AiqEvidencePage() {
  const fid = useId();
  const [health, setHealth] = useState<Json | null>(null);
  const [cross, setCross] = useState<Json | null>(null);
  const [plan, setPlan] = useState<Json | null>(null);
  const [records, setRecords] = useState<Json[]>([]);
  const [quarantine, setQuarantine] = useState<Json[]>([]);
  const [history, setHistory] = useState<{ id: string; label: string; versions: Version[] } | null>(null);
  const [loading, setLoading] = useState(true);
  const [sending, setSending] = useState(false);
  const [search, setSearch] = useState("");
  const [only, setOnly] = useState<"all" | "send" | "not">("all");

  useEffect(() => setDocumentPageTitle("AI-Q Evidence"), []);

  const load = useCallback(async () => {
    setLoading(true);
    const [h, c, p, r, q] = await Promise.all([
      getJson("/health"), getJson("/crosscheck"), getJson("/plan"), getJson("/records?limit=200"), getJson("/quarantine"),
    ]);
    setLoading(false);
    if (!h.ok) toast.error(s(h.data.error ?? "Could not reach the AI-Q side"), { autoClose: 5000 });
    setHealth(h.ok ? h.data : null);
    setCross(c.ok ? c.data : null);
    setPlan(p.ok ? p.data : null);
    setRecords(r.ok ? ((r.data.records as Json[]) ?? []) : []);
    setQuarantine(q.ok ? ((q.data.items as Json[]) ?? []) : []);
  }, []);

  useEffect(() => { void load(); }, [load]);

  async function sendNow() {
    setSending(true);
    const out = await getJson("/send-now", { method: "POST" });
    setSending(false);
    if (!out.ok) {
      const err = out.data.error as Json | string | undefined;
      toast.error(typeof err === "string" ? err : s((err as Json | undefined)?.message ?? out.data.message ?? "Could not send"), { autoClose: 5000 });
      return;
    }
    const ex = out.data.exported as Json; const sy = out.data.synced as Json;
    toast.success(`Sent: AIRI wrote ${s(ex?.versionsWritten)} change(s), AI-Q sync ${s(sy?.status)}`, { autoClose: 5000 });
    void load();
  }

  async function openHistory(id: string, label: string) {
    const out = await getJson(`/records/${id}/history`);
    if (!out.ok) { toast.error("Could not load the versions", { autoClose: 4000 }); return; }
    setHistory({ id, label, versions: (out.data.versions as Version[]) ?? [] });
  }

  const decisions = useMemo(() => {
    const all = ((plan?.decisions as Decision[]) ?? []).slice()
      .sort((a, b) => b.displayId.localeCompare(a.displayId, undefined, { numeric: true }));
    const f = search.trim().toLowerCase();
    return all.filter((d) =>
      (only === "all" || (only === "send" ? d.decision !== "not sent" : d.decision === "not sent")) &&
      (!f || `${d.displayId} ${d.title ?? ""} ${d.reason}`.toLowerCase().includes(f)));
  }, [plan, search, only]);

  const counts = (health?.records as Record<string, number>) ?? {};
  const crossOk = cross?.ok === true;
  const dash = loading ? "—" : undefined;

  return (
    <main className="mainLayout__content observabilityPage jobsPage">
      <PageHeader
        title="AI-Q Evidence"
        subtitle="What AIRI sends to AI-Q, why, and what AI-Q holds. On this server only records a person approved are sent."
        pageIcon={Database}
        actions={
          <>
            <button type="button" className="usersPage__inviteBtn" onClick={() => void load()} disabled={loading} aria-busy={loading}>
              <RefreshCw size={18} strokeWidth={2} className={loading ? "pageHeader__refreshIcon--spin" : undefined} aria-hidden />
              Refresh
            </button>
            <button type="button" className="usersPage__inviteBtn" onClick={() => void sendNow()} disabled={sending} title="Admins: run AIRI's export and AI-Q's sync now">
              <Send size={18} strokeWidth={2} aria-hidden />
              {sending ? "Sending…" : "Send now"}
            </button>
          </>
        }
      />

      {health?.last_error ? <p className="aiqEv__alert">Last sync error: {s(health.last_error)}</p> : null}
      {cross && !crossOk ? <p className="aiqEv__alert">AI-Q is out of step with AIRI. {s(cross.advice)}</p> : null}

      <div className="observabilityPage__summary" role="group" aria-label="AI-Q side">
        <Metric icon={CheckCircle2} accent="green" label="In AI-Q" value={dash ?? String(counts.current_verified ?? 0)} hint="Evidence records AI-Q can use" />
        <Metric icon={Undo2} accent="amber" label="Withdrawn" value={dash ?? String(counts.retracted ?? 0)} hint="Retracted by AIRI, history kept" />
        <Metric icon={ShieldX} accent="violet" label="Refused" value={dash ?? s(health?.quarantine_open ?? 0)} hint="Quarantined by AI-Q's checks" />
        <Metric icon={crossOk ? CheckCircle2 : AlertTriangle} accent={crossOk ? "cyan" : "amber"} label="Matches AIRI" value={dash ?? (cross ? (crossOk ? "In step" : "Out of step") : "—")} hint="Nightly cross-check, run live" />
        <Metric icon={Clock3} accent="blue" label="Last sync" value={dash ?? (health?.last_success_at ? new Date(String(health.last_success_at)).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }) : "—")} hint="Every 15 min, or Send now" />
      </div>

      <section className="aiqEv__section" aria-labelledby={`${fid}-in`}>
        <div className="observabilityPage__sectionHead">
          <h2 id={`${fid}-in`} className="observabilityPage__sectionTitle">In AI-Q now</h2>
          <p className="observabilityPage__sectionMeta">Click a row to see every version: corrections and withdrawals</p>
        </div>
        <div className="observabilityPage__tablePanel">
          <div className="observabilityPage__tableWrap">
            <table className="observabilityPage__table">
              <thead><tr><th>Record</th><th>Risk sent</th><th>Title</th><th>Use case · where</th><th>Approved by</th><th>Reason</th><th>Version</th><th>Sent</th></tr></thead>
              <tbody>
                {records.length === 0 ? (
                  <tr><td colSpan={8} className="aiqEv__empty">{loading ? "Loading…" : "Nothing in AI-Q yet. Approve a held record in Review, then Send now."}</td></tr>
                ) : records.map((r) => (
                  <tr key={String(r.record_id)} className="aiqEv__row--click" onClick={() => void openHistory(String(r.record_id), s(r.display_id))}>
                    <td><strong>{s(r.display_id)}</strong></td>
                    <td><span className="observabilityPage__modelBadge">{ids(r.suggested_risk_ids)}</span></td>
                    <td className="aiqEv__wrap">{s(r.risk_title)}</td>
                    <td className="aiqEv__wrap aiqEv__muted">{[...((r.use_case_tags as string[]) ?? []), ...((r.decision_domains as string[]) ?? []), ...((r.jurisdictions as string[]) ?? [])].join(" · ") || "Not stated"}</td>
                    <td>{r.approved_by ? s(r.approved_by) : <span className="aiqEv__badge aiqEv__badge--info">Verified</span>}</td>
                    <td className="aiqEv__wrap aiqEv__muted">{s(r.approval_reason)}</td>
                    <td>v{s(r.version)}</td>
                    <td className="aiqEv__muted">{when(r.published_at)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      </section>

      {history ? (
        <section className="aiqEv__section" aria-labelledby={`${fid}-hist`}>
          <div className="observabilityPage__sectionHead">
            <h2 id={`${fid}-hist`} className="observabilityPage__sectionTitle"><History size={14} aria-hidden /> Versions of {history.label}</h2>
            <button type="button" className="jobsPage__clearBtn aiqEv__closeBtn" onClick={() => setHistory(null)} aria-label="Close versions"><X size={18} strokeWidth={2} aria-hidden /></button>
          </div>
          <div className="observabilityPage__tablePanel">
            <div className="observabilityPage__tableWrap">
              <table className="observabilityPage__table">
                <thead><tr><th>Version</th><th>State</th><th>Risk</th><th>Domain</th><th>L / I</th><th>Changed from previous</th><th>Approved by</th><th>Reason or withdrawal reason</th><th>Received</th></tr></thead>
                <tbody>{history.versions.map((v, _i, all) => (
                  <tr key={v.version}>
                    <td>v{v.version}</td>
                    <td><span className={`aiqEv__badge aiqEv__badge--${v.state === "current" ? "ok" : v.state === "retracted" ? "bad" : "muted"}`}>{v.state === "current" ? "Current" : v.state === "retracted" ? "Withdrawn" : "Superseded"}</span></td>
                    <td><span className="observabilityPage__modelBadge">{ids(v.record.suggested_risk_ids)}</span></td>
                    <td className="aiqEv__wrap">{s(v.record.domain)}</td>
                    <td>{s(v.record.likelihood)} / {s(v.record.impact)}</td>
                    <td className="aiqEv__wrap">{v.state === "retracted" ? "Withdrawn" : changedFrom(v.record, prevRecord(all.filter((x) => x.state !== "retracted"), all.filter((x) => x.state !== "retracted").indexOf(v)))}</td>
                    <td>{s(v.record.approved_by)}</td>
                    <td className="aiqEv__wrap aiqEv__muted">{s(v.retraction_reason ?? v.record.approval_reason)}</td>
                    <td className="aiqEv__muted">{when(v.ingested_at)}</td>
                  </tr>))}
                </tbody>
              </table>
            </div>
          </div>
        </section>
      ) : null}

      <section className="aiqEv__section" aria-labelledby={`${fid}-plan`}>
        <div className="observabilityPage__sectionHead">
          <h2 id={`${fid}-plan`} className="observabilityPage__sectionTitle">What AIRI sends, and why</h2>
          <p className="observabilityPage__sectionMeta">{decisions.length} records · viewing this changes nothing</p>
        </div>
        <div className="jobsPage__filters" style={{ marginBottom: "0.85rem" }}>
          <div className="jobsPage__filter">
            <label htmlFor={`${fid}-only`}>SHOW</label>
            <select id={`${fid}-only`} value={only} onChange={(e) => setOnly(e.target.value as typeof only)}>
              <option value="all">All records</option>
              <option value="send">Sent or will be sent</option>
              <option value="not">Not sent</option>
            </select>
          </div>
          <div className="jobsPage__searchWrap">
            <Search className="jobsPage__searchIcon" size={18} strokeWidth={2} aria-hidden />
            <input type="search" className="jobsPage__searchInput" placeholder="Search R-number, title or reason…" value={search} onChange={(e) => setSearch(e.target.value)} aria-label="Search records" />
          </div>
        </div>
        <div className="observabilityPage__tablePanel">
          <div className="observabilityPage__tableWrap">
            <table className="observabilityPage__table">
              <thead><tr><th>Record</th><th>Title</th><th>Next export</th><th>Why</th></tr></thead>
              <tbody>
                {decisions.length === 0 ? (
                  <tr><td colSpan={4} className="aiqEv__empty">{loading ? "Loading…" : "No records match."}</td></tr>
                ) : decisions.map((d) => (
                  <tr key={d.recordId}>
                    <td><strong>{d.displayId}</strong></td>
                    <td className="aiqEv__wrap">{s(d.title)}</td>
                    <td>{decisionBadge(d.decision)}</td>
                    <td className="aiqEv__wrap aiqEv__muted" title={d.reason}>{plainReason(d.reason)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      </section>

      <section className="aiqEv__section" aria-labelledby={`${fid}-q`}>
        <div className="observabilityPage__sectionHead">
          <h2 id={`${fid}-q`} className="observabilityPage__sectionTitle">Refused by AI-Q</h2>
          <p className="observabilityPage__sectionMeta">AIRI checks the same rules before sending, so this should stay empty</p>
        </div>
        <div className="observabilityPage__tablePanel">
          <div className="observabilityPage__tableWrap">
            <table className="observabilityPage__table">
              <thead><tr><th>Record</th><th>Version</th><th>Reason</th><th>Received</th></tr></thead>
              <tbody>
                {quarantine.length === 0 ? (
                  <tr><td colSpan={4} className="aiqEv__empty">Nothing refused.</td></tr>
                ) : quarantine.map((q) => (
                  <tr key={String(q.id)}>
                    <td className="aiqEv__mono">{s(q.record_id)}</td><td>{s(q.version)}</td>
                    <td className="aiqEv__wrap">{s(q.reason)}</td><td className="aiqEv__muted">{when(q.received_at)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      </section>
    </main>
  );
}
