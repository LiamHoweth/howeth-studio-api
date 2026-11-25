import { ELEVENWARD_ENTITLEMENTS, ELEVENWARD_PRODUCTS } from "./elevenwardValidation.js";

// RevenueCat webhook event types (https://www.revenuecat.com/docs/integrations/webhooks/event-types-and-fields).
// Elevenward sells permanent non-consumables only, so any CANCELLATION removes access.
const GRANTING_TYPES = new Set([
  "INITIAL_PURCHASE",
  "NON_RENEWING_PURCHASE",
  "RENEWAL",
  "UNCANCELLATION",
  "REFUND_REVERSED",
  "SUBSCRIPTION_EXTENDED"
]);
const REMOVING_TYPES = new Set(["CANCELLATION", "EXPIRATION", "REFUND"]);
// Acknowledged deliberately with HTTP 200 and no entitlement change.
export const REVENUECAT_IGNORED_TYPES = new Set([
  "TEST",
  "BILLING_ISSUE",
  "SUBSCRIPTION_PAUSED",
  "PRODUCT_CHANGE",
  "INVOICE_ISSUANCE",
  "TEMPORARY_ENTITLEMENT_GRANT",
  "VIRTUAL_CURRENCY_TRANSACTION",
  "EXPERIMENT_ENROLLMENT",
  "PURCHASE_REDEEMED",
  "SUBSCRIBER_ALIAS",
  "PRICE_INCREASE_CONSENT_REQUIRED",
  "PRICE_INCREASE_CONSENT_APPROVED"
]);
const STORES = { APP_STORE: "app_store", MAC_APP_STORE: "app_store", PLAY_STORE: "play_store", PROMOTIONAL: "promotional" };
const ENTITLEMENT_FOR_PRODUCT = new Map([...ELEVENWARD_PRODUCTS].map(([entitlement, product]) => [product, entitlement]));
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const MAX_APP_USER_IDS = 50;

function object(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function text(value, max) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  // eslint-disable-next-line no-control-regex
  return trimmed.length >= 1 && trimmed.length <= max && !/[\u0000-\u001f\u007f]/.test(trimmed) ? trimmed : null;
}

function appUserIds(values) {
  const ids = [];
  for (const value of values) {
    const cleaned = text(value, 200);
    if (cleaned && !ids.includes(cleaned)) ids.push(cleaned);
    if (ids.length >= MAX_APP_USER_IDS) break;
  }
  return ids;
}

function millis(value) {
  return Number.isSafeInteger(value) && value > 0 ? new Date(value).toISOString() : null;
}

/** Elevenward account IDs are UUIDs; anonymous `$RCAnonymousID:` values never are. */
export function accountIdCandidates(ids) {
  return ids.filter((id) => UUID.test(id)).map((id) => id.toLowerCase());
}

/**
 * Classifies an authenticated RevenueCat webhook body.
 * - `invalid`: malformed or contradictory for an Elevenward product (HTTP 400, alert).
 * - `ignored`: deliberately acknowledged without state change (HTTP 200).
 * - `entitlement`: a grant or removal for every app user ID the customer has used.
 * - `transfer`: purchases moved between app user IDs.
 */
export function classifyRevenueCatEvent(body) {
  if (!object(body) || !object(body.event)) return { kind: "invalid", reason: "malformed_body" };
  const raw = body.event;
  const eventId = text(raw.id, 200);
  const eventType = text(raw.type, 80);
  if (!eventId || !eventType) return { kind: "invalid", reason: "missing_event_identity", eventId, eventType };
  const base = { eventId, eventType, eventAt: millis(raw.event_timestamp_ms) };

  if (eventType === "TRANSFER") {
    const from = appUserIds(Array.isArray(raw.transferred_from) ? raw.transferred_from : []);
    const to = appUserIds(Array.isArray(raw.transferred_to) ? raw.transferred_to : []);
    if (!from.length || !to.length) return { kind: "invalid", reason: "transfer_without_customers", ...base };
    return { kind: "transfer", ...base, from, to };
  }
  if (!GRANTING_TYPES.has(eventType) && !REMOVING_TYPES.has(eventType)) {
    return { kind: "ignored", reason: REVENUECAT_IGNORED_TYPES.has(eventType) ? "informational_type" : "unhandled_type", ...base };
  }

  const ids = appUserIds([
    raw.app_user_id,
    raw.original_app_user_id,
    ...(Array.isArray(raw.aliases) ? raw.aliases : [])
  ]);
  if (!ids.length) return { kind: "invalid", reason: "missing_app_user_id", ...base };

  const productId = text(raw.product_id, 160);
  const listed = (Array.isArray(raw.entitlement_ids) ? raw.entitlement_ids : [raw.entitlement_id])
    .map((item) => text(item, 64))
    .filter((item) => item && ELEVENWARD_ENTITLEMENTS.has(item));
  const entitlementId = productId ? ENTITLEMENT_FOR_PRODUCT.get(productId) : undefined;
  if (!entitlementId) {
    return listed.length
      ? { kind: "invalid", reason: "product_mismatch", ...base }
      : { kind: "ignored", reason: "unmapped_product", ...base };
  }
  if (listed.length && !listed.includes(entitlementId)) return { kind: "invalid", reason: "product_mismatch", ...base };

  const sourceStore = STORES[raw.store];
  if (!sourceStore) return { kind: "ignored", reason: "unsupported_store", alert: true, ...base };
  const transactionId = text(raw.transaction_id, 240) ?? text(raw.original_transaction_id, 240) ??
    (sourceStore === "promotional" ? `promotional:${eventId}` : null);
  if (!transactionId) return { kind: "invalid", reason: "missing_transaction", ...base };

  let state = "active";
  if (eventType === "EXPIRATION") state = "expired";
  else if (eventType === "REFUND" || (eventType === "CANCELLATION" && raw.cancel_reason === "CUSTOMER_SUPPORT")) state = "refunded";
  else if (eventType === "CANCELLATION") state = "revoked";

  return {
    kind: "entitlement",
    ...base,
    appUserIds: ids,
    entitlementId,
    productId,
    sourceStore,
    transactionId,
    state,
    purchasedAt: millis(raw.purchased_at_ms)
  };
}

function providerError(code, status) {
  const error = new Error(`RevenueCat ${code}`);
  error.code = code;
  if (status) error.status = status;
  return error;
}

/**
 * RevenueCat REST API v1 client. Only customer deletion is used:
 * `DELETE /v1/subscribers/{app_user_id}` with a secret API key. A 404 confirms the
 * customer is already gone.
 */
export function createRevenueCatClient(env = process.env, fetchImpl = fetch, { timeoutMs = 10_000 } = {}) {
  const key = typeof env.REVENUECAT_SECRET_API_KEY === "string" ? env.REVENUECAT_SECRET_API_KEY.trim() : "";
  const baseUrl = (env.REVENUECAT_API_BASE_URL || "https://api.revenuecat.com/v1").replace(/\/+$/, "");
  const validBase = baseUrl.startsWith("https://");
  return {
    configured: Boolean(key) && validBase,
    async deleteCustomer(appUserId) {
      if (!key || !validBase) throw providerError("not_configured");
      let response;
      try {
        response = await fetchImpl(`${baseUrl}/subscribers/${encodeURIComponent(appUserId)}`, {
          method: "DELETE",
          headers: { authorization: `Bearer ${key}`, accept: "application/json" },
          signal: AbortSignal.timeout(timeoutMs)
        });
      } catch {
        throw providerError("provider_unavailable");
      }
      if (response.ok) return { status: "deleted" };
      if (response.status === 404) return { status: "not_found" };
      if (response.status === 401 || response.status === 403) throw providerError("provider_rejected", response.status);
      if (response.status === 429 || response.status >= 500) throw providerError("provider_unavailable", response.status);
      throw providerError("provider_rejected", response.status);
    }
  };
}
