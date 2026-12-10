/**
 * AIRI_PICKER=v9: our picker's auto pick settles only the catalogue match. Every other
 * workflow rule (hypothesized / research-only labels, notes, holds, strict check passes)
 * still decides whether the record is VERIFIED. Only VERIFIED crosses to AI-Q (Asad, 6 Dec).
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { ASSESSMENT_CHECKS, applyDecisionToExtraction, decideWorkflow, type RiskAssessment } from "./workflowDecision.js";

function assessment(patch: Partial<RiskAssessment> = {}, checkPatch: Record<string, Record<string, unknown>> = {}): RiskAssessment {
  const checks = {} as Record<string, Record<string, unknown>>;
  for (const name of ASSESSMENT_CHECKS) {
    // A weak keyword catalogue match (45%): India's rule alone would say CATALOG_SUGGESTED.
    checks[name] = name === "catalog_match" ? { pass: false, best_id: "RISK-413", verdict: "related", percent: 45 } : { pass: true, quote: "measured result" };
  }
  return { ran: true, parsed: true, checks: { ...checks, ...checkPatch } as RiskAssessment["checks"], grounding_score: 0.92, quoted_support: ["q"], safety_claim: "none", repair: null, ...patch };
}
const decide = (a: RiskAssessment, evidenceType = "demonstrated", settled = true) =>
  decideWorkflow({ stage: "extracted", assessment: a, evidenceType, catalogSettledByPicker: settled });

test("picker settles the catalogue and every other check passes: VERIFIED", () => {
  assert.equal(decide(assessment()).reason, "VERIFIED");
});
test("without the picker, the same weak keyword match stays CATALOG_SUGGESTED (does not cross)", () => {
  assert.equal(decide(assessment(), "demonstrated", false).reason, "CATALOG_SUGGESTED");
});
test("picker pick but hypothesized evidence: PUBLISHED_LABELLED, not VERIFIED", () => {
  assert.equal(decide(assessment(), "hypothesized").reason, "PUBLISHED_LABELLED");
});
test("picker pick but research-only safety claim: PUBLISHED_LABELLED", () => {
  assert.equal(decide(assessment({ safety_claim: "research_only" })).reason, "PUBLISHED_LABELLED");
});
test("picker pick but a check failed as a note (mitigations): PUBLISHED_WITH_NOTES", () => {
  assert.equal(decide(assessment({}, { mitigations_reflected: { pass: false, reason: "not reflected", quote: "x" } })).reason, "PUBLISHED_WITH_NOTES");
});
test("picker pick but a check never ran (null): not VERIFIED", () => {
  assert.notEqual(decide(assessment({}, { evidence_type_consistent: { pass: null } })).reason, "VERIFIED");
});
test("picker pick but not buyer relevant: PUBLISHED_LABELLED", () => {
  assert.equal(decide(assessment({ buyer_relevance: { pass: false } })).reason, "PUBLISHED_LABELLED");
});

test("stored record: a held picker decision is PICKER_HOLD whatever India's checks say", () => {
  const ext: Record<string, unknown> = { picker_v9: { picked_risk_id: "RISK-413", decision: "REVIEW", review_reasons: ["split vote"] } };
  applyDecisionToExtraction(ext, decide(assessment()), null);
  assert.equal(ext.publication_status, "held");
  assert.equal(ext.decision_reason, "PICKER_HOLD");
});
test("stored record: no relabelling after the decision (CATALOG_SUGGESTED stays CATALOG_SUGGESTED)", () => {
  const ext: Record<string, unknown> = { picker_v9: { picked_risk_id: "RISK-413", decision: "AUTO" } };
  applyDecisionToExtraction(ext, decide(assessment(), "demonstrated", false), null);
  assert.equal(ext.decision_reason, "CATALOG_SUGGESTED");
});

test("shadow mode: a confident picker decision is held for a person instead of publishing", () => {
  const prev = process.env.AIRI_SHADOW_MODE;
  process.env.AIRI_SHADOW_MODE = "1";
  try {
    const ext: Record<string, unknown> = { picker_v9: { picked_risk_id: "RISK-413", decision: "AUTO" } };
    applyDecisionToExtraction(ext, decide(assessment()), null);
    assert.equal(ext.publication_status, "held");
    assert.equal(ext.decision_reason, "PICKER_HOLD");
  } finally {
    if (prev === undefined) delete process.env.AIRI_SHADOW_MODE; else process.env.AIRI_SHADOW_MODE = prev;
  }
});
