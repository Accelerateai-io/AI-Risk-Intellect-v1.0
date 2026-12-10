import assert from "node:assert/strict";
import { test } from "node:test";
import { jwtExpiresIn } from "./jwt.js";

test("a bare number is seconds, not milliseconds", () => {
  assert.equal(jwtExpiresIn("900"), 900);
  assert.equal(jwtExpiresIn("45m"), "45m");
  assert.equal(jwtExpiresIn("7d"), "7d");
});

test("two access tokens for the same user in the same second are different", async () => {
  const { signAccessToken, hashToken } = await import("./jwt.js");
  const payload = { sub: "u1", email: "a@b.c", username: "a", role: "admin" as const };
  const a = signAccessToken(payload);
  const b = signAccessToken(payload);
  assert.notEqual(a, b);
  assert.notEqual(hashToken(a), hashToken(b));
});
