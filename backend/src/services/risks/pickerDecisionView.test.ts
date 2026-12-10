import { test } from "node:test";
import assert from "node:assert/strict";
import { mapPickerDecision } from "./riskDto.js";

const base = { picked_risk_id: "RISK-841", risk_title: "AI Capability Misrepresentation", decision: "AUTO", review_reasons: [], quote: "q", agreement: "5/5", rules: "v9", cost_usd: 0.31 };
test("published pick reads 'Published'", () => {
  const v = mapPickerDecision({ picker_v9: base, publication_status: "published" } as never)!;
  assert.match(v.line, /^Published/); assert.equal(v.decidedBy, "Picker + record checks");
});
test("shadow-mode hold reads 'Would publish (shadow mode)'", () => {
  const v = mapPickerDecision({ picker_v9: base, publication_status: "held", decision_reason: "PICKER_HOLD" } as never)!;
  assert.match(v.line, /^Would publish \(shadow mode\)/); assert.equal(v.decidedBy, "Shadow mode");
});
test("picker hold shows its first reason", () => {
  const v = mapPickerDecision({ picker_v9: { ...base, decision: "REVIEW", review_reasons: ["fewer than 4 of 5 votes"] }, publication_status: "held" } as never)!;
  assert.equal(v.line, "Held: fewer than 4 of 5 votes"); assert.equal(v.decidedBy, "Picker");
});
test("a record-check hold is labelled as a record check", () => {
  const v = mapPickerDecision({ picker_v9: base, publication_status: "held", decision_reason: "SEVERITY_UNSUPPORTED" } as never)!;
  assert.match(v.line, /record check \(SEVERITY_UNSUPPORTED\)/); assert.equal(v.decidedBy, "Record check");
});
test("NONE reads as no AI risk; no picker data returns null", () => {
  assert.match(mapPickerDecision({ picker_v9: { ...base, picked_risk_id: "NONE" } } as never)!.line, /no AI risk/);
  assert.equal(mapPickerDecision({} as never), null);
});
