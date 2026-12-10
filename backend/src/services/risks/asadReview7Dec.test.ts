import { test } from "node:test";
import assert from "node:assert/strict";
import { approvedSecondary } from "./preSaveFieldValidation.js";
import { applyAssessorCorrections, notAiByAllReaders } from "./workflowDecision.js";

test("checker category names map onto our list", () => {
  assert.equal(approvedSecondary("Compliance/Legal Risk"), "Compliance/Regulatory Risk");
  assert.equal(approvedSecondary("Performance Risk"), "Technical/Performance Risk");
  assert.equal(approvedSecondary("Fairness & Equity Risk"), "Ethical Risk");
  assert.equal(approvedSecondary("security risk"), "Security Risk");
  assert.equal(approvedSecondary("Made Up Risk"), null);
});

test("a corrected domain is not shown as failed", () => {
  const ext: Record<string, unknown> = { risk: { domains: "Privacy and Security", primary_risk: "Operational Risks", secondary_risks: "Security Risk" } };
  const assessment = { checks: {
    domain_correct: { pass: false, corrected: "Privacy & Security" },
    primary_secondary_correct: { pass: false, corrected_primary: "Operational Risks", corrected_secondary: "Security Risk" },
  } } as never;
  applyAssessorCorrections(ext, assessment, "");
  const checks = (assessment as { checks: Record<string, { pass: boolean }> }).checks;
  assert.equal(checks.domain_correct!.pass, true);
  assert.equal(checks.primary_secondary_correct!.pass, true);
});

test("all readers say not AI -> auto-reject; an AI-cause set-aside still goes to a person", () => {
  assert.equal(notAiByAllReaders({ picker_v9: { picked_risk_id: "NONE", reviewer_notes: "all readers: no AI risk in this article (judges skipped)" } }), true);
  assert.equal(notAiByAllReaders({ picker_v9: { picked_risk_id: "NONE", reviewer_notes: "all 3 readers: no AI risk in this article (judges skipped)" } }), true);
  assert.equal(notAiByAllReaders({ picker_v9: { picked_risk_id: "NONE", set_aside_pick: "RISK-43", reviewer_notes: "AI was not the cause" } }), false);
  assert.equal(notAiByAllReaders({ picker_v9: { picked_risk_id: "RISK-1", reviewer_notes: "" } }), false);
});

import { applyScoreRepair } from "./workflowDecision.js";

test("score repair lowers inflated scores and settles the check; never raises them", () => {
  const ext: Record<string, unknown> = { risk_scoring: { likelihood: 4, impact: 5 } };
  const a = applyScoreRepair(ext, { checks: { severity_within_evidence: { pass: false, score_only: true, corrected_likelihood: 3, corrected_impact: 3 } } } as never);
  assert.equal((ext.risk_scoring as { likelihood: number }).likelihood, 3);
  assert.equal((ext.risk_scoring as { impact: number }).impact, 3);
  assert.equal((a.checks as Record<string, { pass: boolean }>).severity_within_evidence!.pass, true);
  const ext2: Record<string, unknown> = { risk_scoring: { likelihood: 2, impact: 2 } };
  const b = applyScoreRepair(ext2, { checks: { severity_within_evidence: { pass: false, score_only: true, corrected_likelihood: 4, corrected_impact: 4 } } } as never);
  assert.equal((ext2.risk_scoring as { likelihood: number }).likelihood, 2);
  assert.equal((b.checks as Record<string, { pass: boolean }>).severity_within_evidence!.pass, false);
  const ext3: Record<string, unknown> = { risk_scoring: { likelihood: 4, impact: 4 } };
  const c = applyScoreRepair(ext3, { checks: { severity_within_evidence: { pass: false, corrected_likelihood: 2, corrected_impact: 2 } } } as never);
  assert.equal((c.checks as Record<string, { pass: boolean }>).severity_within_evidence!.pass, false, "text problems stay held");
});

import { inheritFromCatalogueRisk } from "./workflowDecision.js";
import { intentFromSource } from "./preSaveFieldValidation.js";

test("domain first: domain comes from the chosen catalogue risk, category from the category agent; disagreements are logged", () => {
  const ext: Record<string, unknown> = {
    picker_v9: { picked_risk_id: "RISK-82", mit_domain: "Malicious Actors and Misuse", catalogue_primary_risk: "Operational Risks", article_primary_risk: "Technical Risks" },
    risk: { domains: "Misinformation", primary_risk: "Operational Risks", secondary_risks: "Security Risk" },
    verifier_checks: { domain_correct: { pass: false, reason: "x" } },
  };
  inheritFromCatalogueRisk(ext);
  const r = ext.risk as Record<string, string>;
  assert.equal(r.domains, "Malicious Actors and Misuse");
  assert.equal(r.primary_risk, "Technical Risks");
  assert.equal(r.secondary_risks, "");
  assert.equal((ext.catalogue_review_notes as string[]).length, 2);
  assert.equal((ext.verifier_checks as Record<string, { pass: boolean }>).domain_correct!.pass, true);
});

test("domain first: the catalogue's category column is never used; without an agent answer the record step's category stands", () => {
  const ext: Record<string, unknown> = {
    picker_v9: { picked_risk_id: "RISK-82", mit_domain: "Malicious Actors and Misuse", catalogue_primary_risk: "Technical Risks", article_primary_risk: "" },
    risk: { domains: "Misinformation", primary_risk: "Operational Risks", secondary_risks: "" },
    verifier_checks: { primary_secondary_correct: { pass: false, reason: "x" } },
  };
  inheritFromCatalogueRisk(ext);
  const r = ext.risk as Record<string, string>;
  assert.equal(r.primary_risk, "Operational Risks");
  assert.equal((ext.verifier_checks as Record<string, { pass: boolean }>).primary_secondary_correct!.pass, false);
});

test("taxonomy v2: no picked risk means nothing is overwritten", () => {
  const ext: Record<string, unknown> = { picker_v9: { picked_risk_id: "NONE" }, risk: { domains: "Misinformation", primary_risk: "Business Risks" } };
  inheritFromCatalogueRisk(ext);
  assert.equal((ext.risk as Record<string, string>).domains, "Misinformation");
});

test("taxonomy v2: intent is not flipped by keywords", () => {
  assert.equal(intentFromSource("Accidental", "The chatbot gave harmful advice; researchers found an exploit."), "Accidental");
  assert.equal(intentFromSource("bogus", "text"), "Unknown");
});
