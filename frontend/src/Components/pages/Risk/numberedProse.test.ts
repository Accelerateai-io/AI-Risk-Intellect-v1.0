import assert from "node:assert/strict";
import { test } from "node:test";
import { splitNumberedPoints } from "./numberedProse.ts";

test("splits parenthesized numbered points and keeps the lead paragraph", () => {
  const parsed = splitNumberedPoints(
    "Privacy and data protection risks. Key concerns include: (1) Unauthorized training data collection - models trained without consent; (2) Data breach exposure - stored conversations vulnerable to access.",
  );
  assert.ok(parsed);
  assert.equal(parsed.intro, "Privacy and data protection risks. Key concerns include:");
  assert.deepEqual(parsed.points, [
    "Unauthorized training data collection - models trained without consent",
    "Data breach exposure - stored conversations vulnerable to access.",
  ]);
});

test("splits 1. and 2) markers", () => {
  const parsed = splitNumberedPoints("Controls: 1. Log the prompt 2) Review the output");
  assert.ok(parsed);
  assert.equal(parsed.intro, "Controls:");
  assert.deepEqual(parsed.points, ["Log the prompt", "Review the output"]);
});

test("leaves ordinary paragraphs unchanged", () => {
  assert.equal(splitNumberedPoints("Article 5(1) of the GDPR applies here."), null);
  assert.equal(splitNumberedPoints("Only one point: (1) a single clause."), null);
});
