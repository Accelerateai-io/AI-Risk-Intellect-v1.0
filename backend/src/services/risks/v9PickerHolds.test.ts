import { test } from "node:test";
import assert from "node:assert/strict";
import { applyDecisionToExtraction } from "./workflowDecision.js";
import { v9PickerHolds } from "./v9PickerHolds.js";

const publish = { publication: "publish", reason: "VERIFIED", confidence: "HIGH", catalogMatchStatus: "matched", notes: [] } as never;
test("existing checks would publish, picker says REVIEW: held", () => {
  const ext: Record<string, unknown> = { picker_v9: { picked_risk_id: "RISK-341", decision: "REVIEW", review_reasons: ["final round disagreed with a 4/5 vote"] } };
  applyDecisionToExtraction(ext, publish, null);
  assert.equal(ext.publication_status, "held");
  assert.equal(ext.decision_reason, "PICKER_HOLD");
});
test("picker found no AI risk: held", () => {
  const ext: Record<string, unknown> = { picker_v9: { picked_risk_id: "NONE", decision: "AUTO" } };
  applyDecisionToExtraction(ext, publish, null);
  assert.equal(ext.publication_status, "held");
});
test("picker AUTO and existing checks publish: published", () => {
  const ext: Record<string, unknown> = { picker_v9: { picked_risk_id: "RISK-841", decision: "AUTO" } };
  applyDecisionToExtraction(ext, publish, null);
  assert.equal(ext.publication_status, "published");
});

test("no pick because the agents did not agree: held with the real reason, not 'no AI risk'", () => {
  const holds = v9PickerHolds({ picker_v9: { picked_risk_id: "", decision: "REVIEW", review_reasons: ["the three agents did not agree on a domain (A / B / C); held for a person"] } });
  assert.deepEqual(holds, ["Picker: the three agents did not agree on a domain (A / B / C); held for a person"]);
});
