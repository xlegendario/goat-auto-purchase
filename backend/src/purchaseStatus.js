import { findOrdersByGoatNumbers, updateOrder } from "./airtable.js";
import { postToDiscord } from "./runnerHealth.js";

/*
 * Where the pairs we bought on GOAT are, per order, in the same Purchase
 * fields the StockX sweep fills. The after-order service (stockx-autobid
 * backend: purchaseCancels.js, purchaseAlerts.js) acts on them; this only
 * records. MAIN account only: SneakerAsk buys on its own account and follows
 * its pairs itself.
 */
const EVERY_MS = 30 * 60 * 1000;
const RETRY_MS = 5 * 60 * 1000;

// GOAT's own codes as seen on 29-12-2026, against the codes already in use
// for StockX. "shipped_goat" is what an order has from the minute it is
// placed: the seller still has to ship.
const STATUS = {
  shipped_goat: "ORDER_CREATED",
  with_courier: "SELLER_SHIPPED",
  goat_received: "AC_RECEIVED",
  goat_verified: "AC_AUTHENTICATION_SUCCESS",
  goat_packaged: "AC_STAGED_TO_SHIP",
  shipped_buyer: "AC_SHIPPED",
  delivered: "BUYER_RECEIVED",
  buyer_confirmed: "BUYER_RECEIVED",
  goat_issue: "GOAT_ISSUE"
};

export function purchaseStatusOf(raw) {
  const status = String(raw || "").trim().toLowerCase();
  if (!status) return "";
  if (STATUS[status]) return STATUS[status];
  if (/refund/.test(status)) return "REFUNDED";
  if (/cancel/.test(status)) return "CANCELLED";
  return status.toUpperCase();
}

const first = (value) => (Array.isArray(value) ? value[0] : value);

/** The fields to write for one order, or null when nothing changed. */
export function statusChange(fields, order, iso) {
  const status = purchaseStatusOf(order.status);
  if (!status) return null;

  const update = {};
  if (first(fields["Purchase Marketplace"]) !== "GOAT") update["Purchase Marketplace"] = "GOAT";
  if (first(fields["Purchase Status"]) !== status) {
    update["Purchase Status"] = status;
    update["Purchase Status Since"] =
      !fields["Purchase Status"] && status === "ORDER_CREATED" ? order.purchasedAt || iso : iso;
  }
  if (first(fields["Purchase Status Title"]) !== order.status) update["Purchase Status Title"] = order.status;

  return Object.keys(update).length ? update : null;
}

const nextAt = new Map(); // runner key -> time of the next recording
const said = new Set();   // unknown statuses, once each

export async function recordPurchaseStatuses(key, orders, now = Date.now(), { deep = false } = {}) {
  if (!orders.length || (!deep && now < (nextAt.get(key) || 0))) return null;
  nextAt.set(key, now + RETRY_MS);

  const byNumber = new Map(orders.map((order) => [String(order.number), order]));
  const records = await findOrdersByGoatNumbers([...byNumber.keys()]);
  const iso = new Date(now).toISOString();
  let updated = 0;

  for (const record of records) {
    const { fields } = record;
    const order = byNumber.get(String(first(fields["GOAT Order Number"]) || "").trim());
    if (!order || !String(first(fields["Merchant GOAT Account Mode"]) || "").includes("MAIN_ACCOUNT")) continue;

    const change = statusChange(fields, order, iso);
    if (!change) continue;
    await updateOrder(record.id, change);
    await new Promise((resolve) => setTimeout(resolve, 300)); // Airtable takes 5 requests a second from all services together
    updated++;

    const status = change["Purchase Status"];
    const label = `${first(fields["Order ID"])} (GOAT order ${order.number})`;
    if (status === "GOAT_ISSUE") {
      await postToDiscord(`🟠 **GOAT found a problem** with the pair for ${label}. GOAT may be waiting for an answer (a discount, for example): open the order on GOAT.`);
    } else if (status && !Object.values(STATUS).includes(status) && !["CANCELLED", "REFUNDED"].includes(status) && !said.has(status)) {
      said.add(status);
      await postToDiscord(`ℹ️ GOAT shows a status that is not known yet: \`${order.status}\` on ${label}.`);
    }
  }

  nextAt.set(key, now + EVERY_MS);
  return { orders: orders.length, matched: records.length, updated };
}
