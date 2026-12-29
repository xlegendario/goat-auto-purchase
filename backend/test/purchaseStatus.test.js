import test from "node:test";
import assert from "node:assert/strict";
import { purchaseStatusOf, statusChange } from "../src/purchaseStatus.js";

test("GOAT's status codes become the ones used for StockX purchases", () => {
  assert.equal(purchaseStatusOf("shipped_goat"), "ORDER_CREATED");
  assert.equal(purchaseStatusOf("shipped_buyer"), "AC_SHIPPED");
  assert.equal(purchaseStatusOf("buyer_confirmed"), "BUYER_RECEIVED");
  assert.equal(purchaseStatusOf("canceled"), "CANCELLED");
  assert.equal(purchaseStatusOf("goat_cancelled"), "CANCELLED");
  assert.equal(purchaseStatusOf("refunded"), "REFUNDED");
  assert.equal(purchaseStatusOf("something_new"), "SOMETHING_NEW");
  assert.equal(purchaseStatusOf(""), "");
});

test("a status is written once, dated from the purchase only when it is the first", () => {
  const iso = "2026-12-29T22:00:00.000Z";
  const order = { number: "1", status: "shipped_goat", purchasedAt: "2026-12-20T10:00:00.000Z" };
  const written = statusChange({}, order, iso);
  assert.deepEqual(written, {
    "Purchase Marketplace": "GOAT", "Purchase Status": "ORDER_CREATED",
    "Purchase Status Since": order.purchasedAt, "Purchase Status Title": "shipped_goat"
  });
  assert.equal(statusChange(written, order, iso), null);
  assert.deepEqual(statusChange(written, { ...order, status: "canceled" }, iso), {
    "Purchase Status": "CANCELLED", "Purchase Status Since": iso, "Purchase Status Title": "canceled"
  });
  assert.equal(statusChange({}, { number: "1", status: "" }, iso), null);
});
