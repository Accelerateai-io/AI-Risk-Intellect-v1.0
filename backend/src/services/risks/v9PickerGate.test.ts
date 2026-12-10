import { test } from "node:test";
import assert from "node:assert/strict";
import { publicationHolds } from "./publicationGate.js";

const base = { qualityScore: 0.9, domains: "Privacy and Security" };
test("picker REVIEW holds with its reasons", () => {
  const h = publicationHolds({ ...base, extractionJson: { picker_v9: { picked_risk_id: "RISK-1119", decision: "REVIEW", review_reasons: ["fewer than 4 of 5 votes"] } } });
  assert.deepEqual(h, ["Picker: fewer than 4 of 5 votes"]);
});
test("picker NONE holds", () => {
  const h = publicationHolds({ ...base, extractionJson: { picker_v9: { picked_risk_id: "NONE", decision: "AUTO" } } });
  assert.deepEqual(h, ["The picker found no AI risk in this article."]);
});
test("picker AUTO falls through to India's own gates", () => {
  const withPicker = publicationHolds({ ...base, extractionJson: { picker_v9: { picked_risk_id: "RISK-1119", decision: "AUTO" } } });
  const without = publicationHolds({ ...base, extractionJson: {} });
  assert.deepEqual(withPicker, without);
});
