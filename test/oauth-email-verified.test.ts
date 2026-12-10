// The key is looked up by the token's email, and anyone can sign up with a password
// under someone else's address: an address counts only when the token says it is verified.

import { test } from "node:test";
import assert from "node:assert/strict";
import { emailFromClaims } from "../api/_lib/oauth.js";

const NS = "https://scrapeunblocker.com/email";

test("a verified namespaced email is used", () => {
  assert.deepEqual(emailFromClaims({ [NS]: "a@b.co", [`${NS}_verified`]: true }, NS), { email: "a@b.co" });
});

test("a namespaced email without its verified claim is refused", () => {
  assert.deepEqual(emailFromClaims({ [NS]: "a@b.co" }, NS), { unverifiedEmail: true });
  assert.deepEqual(emailFromClaims({ [NS]: "a@b.co", [`${NS}_verified`]: false }, NS), { unverifiedEmail: true });
  assert.deepEqual(emailFromClaims({ [NS]: "a@b.co", [`${NS}_verified`]: "true" }, NS), { unverifiedEmail: true });
});

test("the standard verified claim does not vouch for the namespaced email", () => {
  assert.deepEqual(emailFromClaims({ [NS]: "a@b.co", email_verified: true }, NS), { unverifiedEmail: true });
});

test("the verified claim name can be set", () => {
  assert.deepEqual(emailFromClaims({ [NS]: "a@b.co", "https://x/ev": true }, NS, "https://x/ev"), { email: "a@b.co" });
});

test("the standard email needs the standard email_verified", () => {
  assert.deepEqual(emailFromClaims({ email: "a@b.co", email_verified: true }, undefined), { email: "a@b.co" });
  assert.deepEqual(emailFromClaims({ email: "a@b.co" }, undefined), { unverifiedEmail: true });
});

test("no email at all is neither", () => {
  assert.deepEqual(emailFromClaims({ sub: "auth0|1" }, NS), {});
});
