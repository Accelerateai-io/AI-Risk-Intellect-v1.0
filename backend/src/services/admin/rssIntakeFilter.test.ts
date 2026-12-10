import test from "node:test";
import assert from "node:assert/strict";
import { intakeDecision, mentionsAi } from "./rssIntakeFilter.js";

const broad = (title: string, url = "https://example.gov/news/item") => ({ url, title, intakeMode: "broad" });

test("broad feed: non-AI regulator headlines are skipped (8 Dec run)", () => {
  for (const title of [
    "FDA Approves First Treatment for Limb-Girdle Muscular Dystrophy",
    "Sunflower Food Company Recalls Sunflower Seeds Because of Possible Health Risk",
    "SEC Proposes Amendments to Broker-Dealer Financial Responsibility Requirements",
    "Agencies Announce Dollar Thresholds for Smaller Loan Exemption",
    "NIST's Nanoscale Simulations Could Help Manufacturers",
    "Teachers accused of misconduct keep working in California schools",
  ]) {
    assert.deepEqual(intakeDecision(broad(title)), { queue: false, reason: "not_ai_headline" }, title);
  }
});

test("broad feed: AI headlines are queued", () => {
  for (const title of [
    "SEC Charges Investment Adviser for Misleading Claims About Its AI",
    "FDA clears artificial intelligence tool for stroke detection",
    "Privacy Violations in LLMs",
    "FAA probes Amazon delivery drone after autonomous flight fault",
    "Deepfake video of CEO used in wire fraud",
    "Hugging Face appears to be hosting malicious models",
    "Zero-day robotics vulnerabilities found in warehouse robots",
    "Kaiser nurses say the chatbot gets triage wrong",
  ]) {
    assert.equal(intakeDecision(broad(title)).queue, true, title);
  }
});

test("'AI' must be a capitalised word, not letters inside other words", () => {
  assert.equal(mentionsAi("Said, rain and maintenance updates"), false);
  assert.equal(mentionsAi("Thai airline adds routes"), false);
  assert.equal(mentionsAi("New AI rules for hospitals"), true);
});

test("incident, ai and unset feeds always queue; context never queues", () => {
  assert.deepEqual(intakeDecision({ url: "https://news.ltn.com.tw/news/5664456", intakeMode: "incident" }), { queue: true });
  assert.deepEqual(intakeDecision({ url: "https://x.test/a", title: "Chip prices", intakeMode: "ai" }), { queue: true });
  assert.deepEqual(intakeDecision({ url: "https://x.test/a", title: "Chip prices" }), { queue: true });
  assert.deepEqual(intakeDecision({ url: "https://x.test/a", title: "AI bill passes", intakeMode: "context" }), { queue: false, reason: "context_feed" });
});

test("no stored headline: falls back to words in the address", () => {
  assert.equal(intakeDecision(broad("", "https://www.fda.gov/news-events/press-announcements/fda-approves-first-treatment")).queue, false);
  assert.equal(intakeDecision(broad("", "https://www.nist.gov/news/2026/05/nist-expands-ai-consortiums-scope")).queue, true);
});

test("RSS_INTAKE_FILTER=0 turns the filter off", () => {
  assert.deepEqual(intakeDecision(broad("FDA Approves First Treatment"), { RSS_INTAKE_FILTER: "0" }), { queue: true });
  assert.deepEqual(intakeDecision({ url: "https://x.test", intakeMode: "context" }, { RSS_INTAKE_FILTER: "0" }), { queue: true });
});
