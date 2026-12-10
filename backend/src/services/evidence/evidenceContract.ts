/**
 * The Evidence Record v1 contract, the same rules AI-Q's bridge applies on arrival
 * (aiq_evidence_bridge/src/validate.ts, itself a port of the sample's reference validator).
 * AIRI runs it before writing a version to the export log, so a record AI-Q would refuse is
 * never exported (it stays in AIRI with the reason) instead of being quarantined on the other side.
 * Keep the two copies identical.
 */
export const SCHEMA_VERSION = "evidence-record-1.0";
export const DOMAINS = [
  "Discrimination and Toxicity",
  "Privacy and Security",
  "Misinformation",
  "Malicious Actors and Misuse",
  "Human-Computer Interaction",
  "Socioeconomic and Environmental",
  "AI System Safety, Failures, and Limitations",
];
export const CHECKS = [
  "claim_is_demonstrated", "mitigations_reflected", "not_attributed_to_proposed_method",
  "severity_within_evidence", "evidence_type_consistent", "rationale_supported",
  "domain_correct", "primary_secondary_correct", "catalog_match",
];
/** A false result on any of these holds a record in AIRI; it may only cross if a person approved it. */
export const HOLD_CHECKS = ["claim_is_demonstrated", "not_attributed_to_proposed_method", "rationale_supported", "severity_within_evidence"];

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const HASH = /^sha256:[0-9a-f]{64}$/;
const DT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;
const isStr = (v: unknown): v is string => typeof v === "string" && v.trim().length > 0;
const isInt = (v: unknown): v is number => Number.isInteger(v);

/** Every reason a record fails the contract (empty when it passes). Same rules and wording as the reference. */
export function contractErrors(raw: unknown): string[] {
  const why: string[] = [];
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return ["record is not an object"];
  const r = raw as Record<string, unknown>;

  // Identity: every status.
  if (r.schema_version !== SCHEMA_VERSION) why.push(`unknown schema_version ${JSON.stringify(r.schema_version)}`);
  if (!UUID.test(String(r.record_id ?? ""))) why.push("record_id is not a uuid");
  if (!isInt(r.version) || r.version < 1) why.push("version must be an integer >= 1");
  if (!UUID.test(String(r.airi_row_id ?? ""))) why.push("airi_row_id is not a uuid");
  if (!HASH.test(String(r.content_hash ?? ""))) why.push("content_hash must be sha256:<64 hex>");
  if (!isInt(r.checkpoint) || r.checkpoint < 1) why.push("checkpoint must be an integer >= 1");
  if (!DT.test(String(r.published_at ?? ""))) why.push("published_at must be ISO 8601 UTC");
  if (isInt(r.version) && r.version > 1 && r.supersedes_version !== r.version - 1) why.push(`supersedes_version must be ${r.version - 1}`);
  if (isInt(r.version) && r.version === 1 && r.supersedes_version != null) why.push("supersedes_version must be null on version 1");

  // Lifecycle: status decides which other rules apply.
  if (!isStr(r.decision_reason)) why.push("decision_reason missing");
  if (isStr(r.approved_by) && !isStr(r.approval_reason)) why.push("approved_by needs approval_reason");
  if (r.status === "retracted") {
    if (!isStr(r.retraction_reason)) why.push("retracted record needs retraction_reason");
    return why; // retractions are exempt from source, quote and risk fields
  }
  if (r.status !== "verified") {
    why.push(`status must be verified or retracted, got ${JSON.stringify(r.status)}`);
    return why;
  }

  // CEO rule (6 Dec): only VERIFIED crosses, or a held record a person approved with reviewer, reason and time.
  // AI-Q enforces it too, so an AIRI regression can't let an unapproved record in.
  if (r.decision_reason !== "VERIFIED") {
    if (!isStr(r.approved_by) || !isStr(r.approval_reason)) why.push(`decision_reason ${JSON.stringify(r.decision_reason)} is not VERIFIED and has no approved_by + approval_reason`);
    // approved_at arrived with export v1.3; records from the v1 sample file don't carry the field at all.
    if ("approved_at" in r && !DT.test(String(r.approved_at ?? ""))) why.push("approved record needs approved_at (ISO 8601 UTC)");
  }

  // Verified records: every required field present and well-formed.
  if (!isStr(r.source_url)) why.push("source_url missing");
  if (!DT.test(String(r.retrieved_at ?? ""))) why.push("retrieved_at must be ISO 8601 UTC");
  if (!HASH.test(String(r.document_hash ?? ""))) why.push("document_hash must be sha256:<64 hex>");
  if (!isStr(r.quote) || r.quote.trim().length < 40) why.push("quote missing or shorter than 40 characters");
  if (!isStr(r.risk_title)) why.push("risk_title missing");
  if (!isStr(r.summary)) why.push("summary missing");
  if (!DOMAINS.includes(r.domain as string)) why.push(`domain ${JSON.stringify(r.domain)} is not one of the 7 catalogue domains`);
  for (const f of ["likelihood", "impact"]) {
    const v = r[f];
    if (!isInt(v) || v < 1 || v > 5) why.push(`${f} must be an integer 1-5`);
  }
  for (const f of ["likelihood_rationale", "impact_rationale"]) if (!isStr(r[f])) why.push(`${f} missing`);
  if (!["HIGH", "MEDIUM", "LOW"].includes(r.confidence as string)) why.push("confidence must be HIGH, MEDIUM or LOW");
  if (!isStr(r.pipeline_version)) why.push("pipeline_version missing");
  for (const f of ["use_case_tags", "jurisdictions", "affected_groups", "suggested_risk_ids"]) {
    if (r[f] !== undefined && !Array.isArray(r[f])) why.push(`${f} must be an array`);
  }
  const checks = r.checks;
  if (!checks || typeof checks !== "object" || Array.isArray(checks)) {
    why.push("checks missing");
  } else {
    const c = checks as Record<string, unknown>;
    for (const [k, v] of Object.entries(c)) {
      if (!CHECKS.includes(k)) why.push(`unknown check ${k}`);
      if (!(v === true || v === false || v === null)) why.push(`check ${k} must be true, false or null`);
    }
    const failedHold = HOLD_CHECKS.filter((k) => c[k] === false);
    if (failedHold.length && !isStr(r.approved_by)) why.push(`failed hold check(s) ${failedHold.join(", ")} without approved_by`);
  }
  return why;
}

