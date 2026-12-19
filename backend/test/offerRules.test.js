import { test } from "node:test";
import assert from "node:assert/strict";
import * as R from "../src/offerRules.js";

const now = Date.parse("2026-12-19T22:00:00Z");
const ago = (hours) => new Date(now - hours * 3600000).toISOString();
const order = (extra = {}) => ({
  "Store Name": ["ALC SELECT STORE SL"], SKU: "AV3595-102", Size: "44",
  "Order Date": ago(30), "Outsource Start Time": ago(24), "Fulfillment Status": "Outsource",
  "Most Valid Sourcing": "StockX", "Target Buying Price": 150, "Maximum Buying Price": 160,
  "Merchant GOAT Offers Enabled": [true], "Merchant GOAT Account Mode": ["MAIN_ACCOUNT"], LastAction: "BID_CREATED",
  ...extra
});

test("main account keeps 10% + 5 at the start, 5% + 5 at the end, never under 10", () => {
  const { start, max } = R.offerLimits(order());
  assert.equal(start.toFixed(2), "130.86");
  assert.equal(max.toFixed(2), "146.62");
  assert.equal(R.offerLimits(order({ "Target Buying Price": 60, "Maximum Buying Price": 70 })).max, 60);
});

test("a store on its own account goes from its target to its maximum", () => {
  assert.deepEqual(R.offerLimits(order({ "Merchant GOAT Account Mode": ["DEDICATED_ACCOUNT"] })), { start: 150, max: 160 });
});

test("the total climbs over 24 hours and stops there", () => {
  assert.equal(R.offerTotalNow(order({ "StockX Offer Start Time": ago(0) }), now), 130);
  assert.equal(R.offerTotalNow(order({ "StockX Offer Start Time": ago(12) }), now), 138);
  assert.equal(R.offerTotalNow(order({ "StockX Offer Start Time": ago(90) }), now), 146);
});

test("offers only for stores that have them on, and for open orders", () => {
  assert.equal(R.canPlace(order(), now), true);
  for (const off of [
    { "Merchant GOAT Offers Enabled": undefined }, { "Merchant GOAT Offers Enabled": [false] },
    { "Most Valid Sourcing": "Dewu" }, { "Fulfillment Status": "Store Fulfilled" }, { Delivery: "Express" },
    { "Order Date": ago(145) }, { "StockX Order Number": "03-X" }, { "Linked Inventory Unit": ["rec1"] },
    { LastAction: "ORDER_PLACED" }, { LastAction: "BID_MISSING_NO_ORDER_FOUND" },
    { "GOAT LastAction": "PURCHASE_IN_PROGRESS" }, { "GOAT LastAction": "PURCHASE_FAILED" },
    { "GOAT Offer Live?": true }
  ]) assert.equal(R.canPlace(order(off), now), false, JSON.stringify(off));
});

test("bought on StockX or too old: the offer comes down", () => {
  const live = { "GOAT Offer ID": "5", "GOAT Offer Live?": true };
  assert.equal(R.needsRemoval(order(live), now), false);
  assert.equal(R.needsRemoval(order({ ...live, "Fulfillment Status": "StockX Processing" }), now), true);
  assert.equal(R.needsRemoval(order({ ...live, LastAction: "ORDER_PLACED" }), now), true);
  assert.equal(R.needsRemoval(order({ ...live, "Order Date": ago(150) }), now), true);
  assert.equal(R.needsRemoval(order({ "Fulfillment Status": "Found" }), now), false);
});

test("raised by steps and at most every two hours, lowered at once", () => {
  const live = { "GOAT Offer ID": "5", "GOAT Offer Live?": true, "GOAT Offer Updated At": ago(3) };
  assert.equal(R.needsUpdate(order({ ...live, "GOAT Offer Total": 140 }), now), true);
  assert.equal(R.needsUpdate(order({ ...live, "GOAT Offer Total": 145 }), now), false);
  assert.equal(R.needsUpdate(order({ ...live, "GOAT Offer Total": 140, "GOAT Offer Updated At": ago(1) }), now), false);
  assert.equal(R.needsUpdate(order({ ...live, "GOAT Offer Total": 150, "GOAT Offer Updated At": ago(0) }), now), true);
});

test("main account never buys up to the store's maximum", () => {
  assert.equal(R.mainPurchaseLimit(order(), now).toFixed(2), "130.86");
  assert.equal(R.mainPurchaseLimit(order({ "Merchant GOAT Offers Enabled": undefined }), now), null);
  assert.equal(R.mainPurchaseLimit(order({ "Order Date": ago(200) }), now), null);
});

test("what became of an offer", () => {
  const fields = order({ "GOAT Offer ID": "5", "GOAT Offer Size": "10", "GOAT Offer Order Number": "77", "GOAT Offer Placed At": ago(5) });
  const row = { number: "78", sku: "AV3595 102", size: 10, purchasedAt: ago(1) };
  assert.equal(R.judgeOffer(fields, { active: [{ id: 5 }], orders: [] }).state, "live");
  assert.equal(R.judgeOffer(fields, { active: [], orders: [{ number: "77" }] }).order.number, "77");
  assert.equal(R.judgeOffer(fields, { active: [], orders: [row] }).order.number, "78");
  assert.equal(R.judgeOffer(fields, { active: [], orders: [{ ...row, purchasedAt: ago(9) }] }).state, "gone");
  assert.equal(R.judgeOffer(fields, { active: [], orders: [{ ...row, size: 10.5 }] }).state, "gone");
  assert.equal(R.judgeOffer(fields, { active: [], orders: [row], taken: new Set(["78"]) }).state, "gone");
});
