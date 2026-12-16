import assert from "node:assert/strict";
import { test } from "node:test";

import {
  MAX_EVENT_BYTES,
  contentLengthOk,
  extractBearerToken,
  isAuthorized,
  timingSafeEqual,
} from "../src/runtime/security.js";

const SECRET = "s3cr3t-token";

test("MAX_EVENT_BYTES is 8 MiB", () => {
  assert.equal(MAX_EVENT_BYTES, 8 * 1024 * 1024);
});

test("timingSafeEqual: equal strings are equal", () => {
  assert.equal(timingSafeEqual("secret", "secret"), true);
  assert.equal(timingSafeEqual("a", "a"), true);
  assert.equal(timingSafeEqual(SECRET, SECRET), true);
  assert.equal(timingSafeEqual("with spaces and\ttabs", "with spaces and\ttabs"), true);
  assert.equal(timingSafeEqual("café", "café"), true);
});

test("timingSafeEqual: empty strings", () => {
  assert.equal(timingSafeEqual("", ""), true);
  assert.equal(timingSafeEqual("", "a"), false);
  assert.equal(timingSafeEqual("a", ""), false);
});

test("timingSafeEqual: unequal strings are not equal", () => {
  assert.equal(timingSafeEqual("secret", "secreu"), false);
  assert.equal(timingSafeEqual("Secret", "secret"), false);
  assert.equal(timingSafeEqual("aaaa", "aaab"), false);
  assert.equal(timingSafeEqual("café", "cafe"), false);
});

test("timingSafeEqual: same prefix, differing later characters", () => {
  assert.equal(timingSafeEqual("shared-prefix-aaa", "shared-prefix-bbb"), false);
  assert.equal(timingSafeEqual("shared-prefix-aaa", "shared-prefix-aab"), false);
  assert.equal(timingSafeEqual("abc", "abd"), false);
});

test("timingSafeEqual: different lengths are not equal", () => {
  assert.equal(timingSafeEqual("abc", "ab"), false);
  assert.equal(timingSafeEqual("ab", "abc"), false);
  assert.equal(timingSafeEqual("secret", "secret-token"), false);
  assert.equal(timingSafeEqual("secret-token", "secret"), false);
  // Length difference is folded in even when the extra char is NUL (charCode 0).
  assert.equal(timingSafeEqual("a" + String.fromCharCode(0), "a"), false);
  assert.equal(timingSafeEqual("a", "a" + String.fromCharCode(0)), false);
});

test("isAuthorized: no secret configured is open dev mode", () => {
  // undefined secret: everything passes, with or without headers.
  assert.equal(isAuthorized({ authorization: null, tokenHeader: null }, undefined), true);
  assert.equal(isAuthorized({ authorization: "Bearer wrong", tokenHeader: "wrong" }, undefined), true);
  assert.equal(isAuthorized({ authorization: "Bearer " + SECRET, tokenHeader: SECRET }, undefined), true);
  // Empty-string secret behaves the same as undefined.
  assert.equal(isAuthorized({ authorization: null, tokenHeader: null }, ""), true);
  assert.equal(isAuthorized({ authorization: "Bearer wrong", tokenHeader: "wrong" }, ""), true);
});

test("isAuthorized: token header match and mismatch", () => {
  assert.equal(isAuthorized({ authorization: null, tokenHeader: SECRET }, SECRET), true);
  assert.equal(isAuthorized({ authorization: null, tokenHeader: "wrong" }, SECRET), false);
  assert.equal(isAuthorized({ authorization: null, tokenHeader: SECRET + "x" }, SECRET), false);
  assert.equal(isAuthorized({ authorization: null, tokenHeader: "" }, SECRET), false);
});

test("isAuthorized: bearer token match and mismatch", () => {
  assert.equal(isAuthorized({ authorization: "Bearer " + SECRET, tokenHeader: null }, SECRET), true);
  assert.equal(isAuthorized({ authorization: "Bearer wrong", tokenHeader: null }, SECRET), false);
  assert.equal(isAuthorized({ authorization: "Bearer " + SECRET + "x", tokenHeader: null }, SECRET), false);
  assert.equal(isAuthorized({ authorization: "Bearer ", tokenHeader: null }, SECRET), false);
});

test("isAuthorized: token header takes precedence over bearer", () => {
  // Matching token wins even when the bearer token is wrong.
  assert.equal(
    isAuthorized({ authorization: "Bearer wrong", tokenHeader: SECRET }, SECRET),
    true,
  );
  // Mismatching token loses even when the bearer token would have matched.
  assert.equal(
    isAuthorized({ authorization: "Bearer " + SECRET, tokenHeader: "wrong" }, SECRET),
    false,
  );
  // Both matching still passes.
  assert.equal(
    isAuthorized({ authorization: "Bearer " + SECRET, tokenHeader: SECRET }, SECRET),
    true,
  );
});

test("isAuthorized: missing or malformed headers are rejected when a secret is set", () => {
  assert.equal(isAuthorized({ authorization: null, tokenHeader: null }, SECRET), false);
  assert.equal(isAuthorized({ authorization: "", tokenHeader: null }, SECRET), false);
  assert.equal(isAuthorized({ authorization: "Bearer", tokenHeader: null }, SECRET), false);
  assert.equal(isAuthorized({ authorization: SECRET, tokenHeader: null }, SECRET), false);
  assert.equal(isAuthorized({ authorization: "Basic " + SECRET, tokenHeader: null }, SECRET), false);
  // Scheme match is case-sensitive: exactly "Bearer ".
  assert.equal(isAuthorized({ authorization: "bearer " + SECRET, tokenHeader: null }, SECRET), false);
});

test("contentLengthOk: null and invalid values pass (checked after read)", () => {
  assert.equal(contentLengthOk(null), true);
  assert.equal(contentLengthOk(""), true);
  assert.equal(contentLengthOk("not-a-number"), true);
  assert.equal(contentLengthOk("12x"), true);
  assert.equal(contentLengthOk("Infinity"), true);
  assert.equal(contentLengthOk(null, 100), true);
  assert.equal(contentLengthOk("garbage", 100), true);
});

test("contentLengthOk: under and exact limit pass, over limit fails", () => {
  assert.equal(contentLengthOk("0"), true);
  assert.equal(contentLengthOk("1024"), true);
  assert.equal(contentLengthOk(String(MAX_EVENT_BYTES - 1)), true);
  assert.equal(contentLengthOk(String(MAX_EVENT_BYTES)), true);
  assert.equal(contentLengthOk(String(MAX_EVENT_BYTES + 1)), false);
  assert.equal(contentLengthOk("999999999999"), false);
});

test("contentLengthOk: respects a custom maxBytes", () => {
  assert.equal(contentLengthOk("99", 100), true);
  assert.equal(contentLengthOk("100", 100), true);
  assert.equal(contentLengthOk("101", 100), false);
  assert.equal(contentLengthOk("0", 0), true);
  assert.equal(contentLengthOk("1", 0), false);
});

test("extractBearerToken: extracts the token after 'Bearer '", () => {
  assert.equal(extractBearerToken("Bearer abc123"), "abc123");
  assert.equal(extractBearerToken("Bearer " + SECRET), SECRET);
  assert.equal(extractBearerToken("Bearer "), "");
  assert.equal(extractBearerToken("Bearer abc def"), "abc def");
});

test("extractBearerToken: returns null when there is no bearer token", () => {
  assert.equal(extractBearerToken(null), null);
  assert.equal(extractBearerToken(""), null);
  assert.equal(extractBearerToken("Bearer"), null);
  assert.equal(extractBearerToken("Basic abc123"), null);
  assert.equal(extractBearerToken("bearer abc123"), null);
  assert.equal(extractBearerToken(" Bearer abc123"), null);
  assert.equal(extractBearerToken(SECRET), null);
});
