// The Flutter -> Unity analytics consent projection (docs/ELEVENWARD_CONSENT_MIGRATION.md).
// The client implementation lives in the Unity app; this reference keeps the
// shared vectors self-consistent and checks that every replay the projection can
// produce is accepted by the server exactly as the spec says.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { analyticsPolicyVersions } from "../src/elevenwardRoutes.js";
import { validateConsent } from "../src/elevenwardValidation.js";

const VECTORS = new URL("./fixtures/consent-migration/vectors.json", import.meta.url);
const vectors = JSON.parse(readFileSync(VECTORS, "utf8"));
const manifest = JSON.parse(readFileSync(new URL("./fixtures/consent-migration/vectors.manifest.json", import.meta.url), "utf8"));

// Exactly what Dart jsonDecode accepts around a boolean: JSON whitespace (RFC 8259) only. String.prototype.trim and
// C# string.Trim also strip no-break spaces, byte order marks and other Unicode spaces, which Flutter reads as no choice.
const JSON_WHITESPACE = /^[ \t\n\r]*(true|false)[ \t\n\r]*$/;

function projectConsent({ flutterConsent, unity, unityPolicyVersion, flutterPolicyVersion = "2026-09" }) {
  const match = typeof flutterConsent === "string" ? JSON_WHITESPACE.exec(flutterConsent) : null;
  const flutter = match ? match[1] === "true" : null;
  const result = (write, replay, outcome) => ({ write, replayBeforeFirstEvent: replay, importQueue: false, outcome });
  if (unity === "granted" || unity === "denied") return result(null, true, "unity_choice_kept");
  if (flutter === false) return result(false, true, "denied");
  if (flutter === null) return result(null, false, "unasked");
  if (unity === "unreadable") return result(null, false, "unasked_unverified_store");
  if (unityPolicyVersion !== flutterPolicyVersion) return result(null, false, "unasked_policy_changed");
  return result(true, true, "granted");
}

describe("Flutter to Unity consent projection vectors", () => {
  it("are the final, pinned file for this contract", () => {
    assert.equal(vectors.contract, "elevenward-consent-migration/1");
    assert.equal(vectors.status, "final");
    assert.equal(manifest.contract, vectors.contract);
    assert.equal(createHash("sha256").update(readFileSync(VECTORS)).digest("hex"), manifest.sha256,
      "the vectors are frozen: a change in meaning needs elevenward-consent-migration/2 and a new file");
    assert.equal(vectors.cases.length, manifest.cases);
    assert.equal(new Set(vectors.cases.map((vector) => vector.name)).size, vectors.cases.length, "case names are unique");
  });

  for (const vector of vectors.cases) {
    it(vector.name, () => {
      const actual = projectConsent({
        flutterConsent: vector.flutter["analytics.consent"] ?? null,
        unity: vector.unity,
        unityPolicyVersion: vector.unityPolicyVersion
      });
      assert.deepEqual(actual, vector.expect);
    });
  }

  it("never projects a grant from anything but the exact JSON boolean true", () => {
    for (const vector of vectors.cases) {
      if (vector.expect.write === true) assert.match(vector.flutter["analytics.consent"], /^[ \t\n\r]*true[ \t\n\r]*$/, vector.name);
    }
  });

  it("covers false, absent, corrupt, pending, Unity-newer, unreadable and policy-change cases", () => {
    const outcomes = new Set(vectors.cases.map((vector) => vector.expect.outcome));
    for (const outcome of ["granted", "denied", "unasked", "unity_choice_kept", "unasked_unverified_store", "unasked_policy_changed"]) {
      assert.ok(outcomes.has(outcome), outcome);
    }
  });

  it("produces only replays the server accepts: a 2026-09 grant and a denial under any version", () => {
    const versions = analyticsPolicyVersions({});
    assert.deepEqual(versions, [vectors.policyVersion]);
    for (const vector of vectors.cases.filter((item) => item.expect.write !== null)) {
      const body = { state: vector.expect.write ? "granted" : "denied", policyVersion: vectors.policyVersion };
      const consent = validateConsent(body);
      assert.ok(consent, vector.name);
      assert.ok(consent.state === "denied" || versions.includes(consent.policyVersion), vector.name);
    }
  });
});
