import assert from "node:assert/strict";
import { test } from "node:test";
import { buildRiskFieldEdit, RiskFieldValidationError } from "./reviewEditableFields.js";

const current = { riskTitle: "t", articleTitle: "a", domains: null, primaryRisk: null, secondaryRisk: null, sector: null, industry: null, intent: null, qualityScore: null, likelihood: 3, impact: 3, aiProductName: null, aiProductVendor: null, extractionJson: { picker_v9: { picked_risk_id: "RISK-1246" } } };

test("reviewer sets the catalogue risk: stored as reviewer_risk_id and logged", () => {
  const r = buildRiskFieldEdit(current as never, { catalogueRiskId: "risk-413" }, { normalizeDomain: (d: string) => d });
  assert.equal(r.extractionJson.reviewer_risk_id, "RISK-413");
  assert.deepEqual(r.changes.catalogueRiskId, { from: "", to: "RISK-413" });
});
test("a malformed catalogue risk is refused", () => {
  assert.throws(() => buildRiskFieldEdit(current as never, { catalogueRiskId: "413" }, { normalizeDomain: (d: string) => d }), RiskFieldValidationError);
});

test("editing a held record a person already approved sends it back for a fresh approval", () => {
  const approved = { ...current, extractionJson: { ...current.extractionJson, review_status: "approved", publication_status: "held", reviewed_at: "2026-12-06T15:00:00.000Z" } };
  const r = buildRiskFieldEdit(approved as never, { catalogueRiskId: "RISK-413" }, { normalizeDomain: (d: string) => d });
  assert.equal(r.extractionJson.review_status, "pending");
  assert.deepEqual(r.changes.reviewStatus, { from: "approved", to: "pending" });
  const untouched = buildRiskFieldEdit(approved as never, {}, { normalizeDomain: (d: string) => d });
  assert.equal(untouched.extractionJson.review_status, "approved");
});
