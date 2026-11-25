// The StoreKit sandbox purchase matrix's webhook replay fixtures (test/fixtures/revenuecat-sandbox-matrix/matrix.json):
// every scenario builds valid RevenueCat bodies for Elevenward products in the sandbox environment, classifies the way
// its expected outcome says, and covers every matrix row that has a server side. scripts/replayRevenueCatMatrix.js
// replays them against real PostgreSQL.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { buildEvent, loadMatrix, scenarioVars } from "../scripts/replayRevenueCatMatrix.js";
import { classifyRevenueCatEvent } from "../src/elevenwardRevenueCat.js";
import { ELEVENWARD_PRODUCTS } from "../src/elevenwardValidation.js";

const matrix = loadMatrix();
const vars = { ...scenarioVars("unit", 1_795_000_000_000), X: "11111111-1111-4111-8111-111111111111", Y: "22222222-2222-4222-8222-222222222222" };
const deliveries = matrix.scenarios.flatMap((scenario) => scenario.events.filter((step) => !step.action)
  .map((step) => ({ scenario, step, body: buildEvent(step, vars) })));

describe("sandbox purchase matrix replay fixtures", () => {
  it("cover every matrix row with a server side", () => {
    const rows = new Set(matrix.scenarios.map((scenario) => scenario.row));
    for (const row of [0, 1, 2, 7, 8, 11, 12, 13, 15, 16, 17, 18, 19, 20, 21]) assert.ok(rows.has(row), `row ${row}`);
    assert.equal(matrix.environment, "SANDBOX");
  });

  it("are sandbox events for Elevenward products only, with unique IDs except the deliberate resend", () => {
    const products = new Set(ELEVENWARD_PRODUCTS.values());
    const ids = new Map();
    for (const { scenario, step, body } of deliveries) {
      assert.equal(body.event.environment, "SANDBOX", scenario.case);
      if (body.event.product_id && body.event.type !== "TEST") assert.ok(products.has(body.event.product_id), body.event.product_id);
      if (!step.expect.duplicate) {
        assert.ok(!ids.has(body.event.id), `repeated event ID ${body.event.id}`);
        ids.set(body.event.id, scenario.row);
      } else {
        assert.ok(ids.has(body.event.id), "a resend repeats an earlier event");
      }
      assert.doesNotMatch(JSON.stringify(body), /\$\{/, "every placeholder is filled");
    }
  });

  it("classify as their expected outcome says", () => {
    for (const { scenario, step, body } of deliveries) {
      const event = classifyRevenueCatEvent(body);
      const where = `row ${scenario.row}${scenario.variant ?? ""} ${body.event.id}`;
      assert.notEqual(event.kind, "invalid", `${where}: ${event.reason}`);
      const outcome = step.expect.outcome;
      if (outcome.startsWith("ignored:") && outcome !== "ignored:deleted_account") {
        assert.equal(event.kind, "ignored", where);
        assert.equal(`ignored:${event.reason}`, outcome, where);
      } else if (outcome.startsWith("transferred")) {
        assert.equal(event.kind, "transfer", where);
      } else {
        assert.equal(event.kind, "entitlement", where);
      }
    }
  });

  it("expect each final entitlement state from the event types (refund, revocation, reversal, stale delivery)", () => {
    const final = (row, variant) => matrix.scenarios.find((scenario) => scenario.row === row && scenario.variant === variant).entitlements;
    assert.deepEqual(final(11).X, [{ id: "vip_starter_pack", state: "refunded" }]);
    assert.deepEqual(final(12).X, [{ id: "double_development", state: "revoked" }]);
    assert.deepEqual(final(13).X, [{ id: "vip_starter_pack", state: "active" }]);
    assert.deepEqual(final(15).X, [{ id: "vip_starter_pack", state: "refunded" }], "the late purchase is stale");
    assert.deepEqual(final(18, "b"), { X: [], Y: [{ id: "vip_starter_pack", state: "active" }] });
  });
});
