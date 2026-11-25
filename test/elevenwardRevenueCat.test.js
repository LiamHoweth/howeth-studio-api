import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, before, describe, it } from "node:test";
import { createApp } from "../src/app.js";

const ACCOUNT = "11111111-1111-4111-8111-111111111111";
const ANON = "$RCAnonymousID:0f8fad5bd9cb469fa16570867728950e";

function fixture(name) {
  return JSON.parse(readFileSync(new URL(`./fixtures/revenuecat/${name}`, import.meta.url), "utf8"));
}

// HTTP-level regression tests: these exercise only the public webhook contract so
// they fail against the previous implementation (400 for guests/TRANSFER/TEST).
describe("RevenueCat webhook HTTP contract", () => {
  let server;
  let origin;
  const processed = [];
  const failures = [];
  const alerts = [];
  let failNextProcessing = false;

  before(async () => {
    const elevenwardDatabase = {
      async ping() { return true; },
      async processRevenueCatEvent(event) {
        if (failNextProcessing) {
          failNextProcessing = false;
          throw new Error("database unavailable");
        }
        processed.push(event);
        return { duplicate: false, outcome: "test" };
      },
      async recordWebhookFailure(failure) { failures.push(failure); }
    };
    const app = createApp({
      database: {},
      env: { REVENUECAT_WEBHOOK_SECRET: "revenuecat-secret" },
      elevenwardDatabase,
      elevenwardProviderAuth: {},
      elevenwardAlerts: { remoteConfigured: false, sent: alerts, async notify(code, details) { alerts.push({ code, ...details }); } },
      elevenwardRevocationWorker: null
    });
    server = app.listen(0, "127.0.0.1");
    await new Promise((resolve) => server.once("listening", resolve));
    origin = `http://127.0.0.1:${server.address().port}`;
  });

  after(() => new Promise((resolve) => server.close(resolve)));

  async function post(body) {
    const response = await fetch(`${origin}/v1/elevenward/webhooks/revenuecat`, {
      method: "POST",
      headers: { authorization: "Bearer revenuecat-secret", "content-type": "application/json" },
      body: JSON.stringify(body)
    });
    return { status: response.status, body: await response.json().catch(() => null) };
  }

  it("accepts an anonymous guest purchase with HTTP 200 and keeps every app user ID", async () => {
    const result = await post(fixture("guest_non_renewing_purchase.json"));
    assert.equal(result.status, 200);
    const event = processed.at(-1);
    assert.equal(event.kind, "entitlement");
    assert.deepEqual(event.appUserIds, [ANON]);
    assert.equal(event.entitlementId, "vip_starter_pack");
    assert.equal(event.state, "active");
  });

  it("routes a refund for an aliased guest using aliases, not only app_user_id", async () => {
    const result = await post(fixture("aliased_refund_cancellation.json"));
    assert.equal(result.status, 200);
    const event = processed.at(-1);
    assert.equal(event.state, "refunded");
    assert.ok(event.appUserIds.includes(ACCOUNT));
    assert.ok(event.appUserIds.includes(ANON));
  });

  it("accepts TRANSFER events and passes both sides of the transfer", async () => {
    const result = await post(fixture("transfer_account_to_account.json"));
    assert.equal(result.status, 200);
    const event = processed.at(-1);
    assert.equal(event.kind, "transfer");
    assert.deepEqual(event.from, [ACCOUNT]);
    assert.deepEqual(event.to, ["22222222-2222-4222-8222-222222222222"]);
  });

  it("acknowledges TEST, informational, unknown and other-app events deliberately with 200", async () => {
    for (const name of ["test_event.json", "billing_issue.json", "future_unknown_type.json", "other_app_product.json"]) {
      const result = await post(fixture(name));
      assert.equal(result.status, 200, name);
      assert.equal(processed.at(-1).kind, "ignored", name);
    }
    assert.equal(processed.at(-4).reason, "informational_type");
    assert.equal(processed.at(-2).reason, "unhandled_type");
    assert.equal(processed.at(-1).reason, "unmapped_product");
  });

  it("stores an event with null entitlement_ids from its exact product mapping", async () => {
    const result = await post(fixture("account_initial_purchase_null_entitlements.json"));
    assert.equal(result.status, 200);
    assert.equal(processed.at(-1).entitlementId, "double_money");
  });

  it("finds the entitlement mapped to the product even when it is not listed first", async () => {
    const result = await post(fixture("multi_entitlement_all_access.json"));
    assert.equal(result.status, 200);
    assert.equal(processed.at(-1).entitlementId, "all_access");
  });

  it("treats CANCELLATION without a refund reason as a revocation", async () => {
    await post(fixture("developer_revocation.json"));
    assert.equal(processed.at(-1).state, "revoked");
  });

  it("maps the Mac App Store to the Apple store and alerts on unsupported stores without retry loops", async () => {
    assert.equal((await post(fixture("mac_app_store_purchase.json"))).status, 200);
    assert.equal(processed.at(-1).sourceStore, "app_store");
    const before = alerts.length;
    const stripe = await post(fixture("stripe_purchase.json"));
    assert.equal(stripe.status, 200);
    assert.equal(processed.at(-1).reason, "unsupported_store");
    assert.equal(failures.at(-1).reason, "unsupported_store");
    assert.equal(alerts.length, before + 1);
  });

  it("rejects malformed events with 400, records the failure and raises an alert", async () => {
    const before = alerts.length;
    const result = await post({ event: { id: "rc-evt-broken", type: "INITIAL_PURCHASE" } });
    assert.equal(result.status, 400);
    assert.equal(result.body.reason, "missing_app_user_id");
    assert.deepEqual(failures.at(-1), { eventId: "rc-evt-broken", eventType: "INITIAL_PURCHASE", reason: "missing_app_user_id" });
    assert.equal(alerts.length, before + 1);
    assert.equal(alerts.at(-1).code, "revenuecat_webhook_failure");
    assert.equal(JSON.stringify(alerts.at(-1)).includes(ACCOUNT), false);
  });

  it("returns 500 so RevenueCat retries when processing fails, and alerts", async () => {
    failNextProcessing = true;
    const before = alerts.length;
    const result = await post(fixture("developer_revocation.json"));
    assert.equal(result.status, 500);
    assert.equal(failures.at(-1).reason, "processing_error");
    assert.equal(alerts.length, before + 1);
  });

  it("still rejects unauthenticated requests before parsing", async () => {
    const response = await fetch(`${origin}/v1/elevenward/webhooks/revenuecat`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(fixture("test_event.json"))
    });
    assert.equal(response.status, 401);
  });
});

describe("RevenueCat event classification", async () => {
  const { classifyRevenueCatEvent, accountIdCandidates } = await import("../src/elevenwardRevenueCat.js");

  it("maps the documented refund reason and expiration to distinct states", () => {
    assert.equal(classifyRevenueCatEvent(fixture("aliased_refund_cancellation.json")).state, "refunded");
    const expiration = fixture("developer_revocation.json");
    expiration.event.type = "EXPIRATION";
    assert.equal(classifyRevenueCatEvent(expiration).state, "expired");
    const reversed = fixture("developer_revocation.json");
    reversed.event.type = "REFUND_REVERSED";
    assert.equal(classifyRevenueCatEvent(reversed).state, "active");
  });

  it("keeps event time for out-of-order protection", () => {
    assert.equal(classifyRevenueCatEvent(fixture("aliased_refund_cancellation.json")).eventAt, new Date(1795100000000).toISOString());
  });

  it("deduplicates and bounds app user IDs and only treats UUIDs as accounts", () => {
    const body = fixture("guest_non_renewing_purchase.json");
    body.event.aliases = [ANON, ANON, ACCOUNT.toUpperCase(), ...Array.from({ length: 80 }, (_, index) => `alias-${index}`)];
    const event = classifyRevenueCatEvent(body);
    assert.equal(event.appUserIds.length, 50);
    assert.deepEqual(accountIdCandidates(event.appUserIds), [ACCOUNT]);
  });

  it("keeps the existing contradiction check between entitlement and product", () => {
    const body = fixture("account_initial_purchase_null_entitlements.json");
    body.event.entitlement_ids = ["all_access"];
    assert.deepEqual(
      [classifyRevenueCatEvent(body).kind, classifyRevenueCatEvent(body).reason],
      ["invalid", "product_mismatch"]
    );
  });

  it("rejects a TRANSFER without both sides", () => {
    const body = fixture("transfer_account_to_account.json");
    body.event.transferred_to = [];
    assert.equal(classifyRevenueCatEvent(body).kind, "invalid");
  });

  it("gives promotional grants without a transaction a stable synthetic transaction", () => {
    const body = fixture("guest_non_renewing_purchase.json");
    body.event.store = "PROMOTIONAL";
    delete body.event.transaction_id;
    delete body.event.original_transaction_id;
    assert.equal(classifyRevenueCatEvent(body).transactionId, "promotional:rc-evt-guest-purchase");
  });
});
