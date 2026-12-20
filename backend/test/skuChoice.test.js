import { test } from "node:test";
import assert from "node:assert/strict";
import { skuFor, tryOtherSku } from "../src/skuChoice.js";
import { judgeOffer } from "../src/offerRules.js";

const BOTH = "IH1118-600 / IU5424-600";

test("searches by the first SKU, then the next, then starts over", () => {
  assert.equal(skuFor("a", BOTH), "IH1118-600");
  assert.equal(tryOtherSku("a"), true);
  assert.equal(skuFor("a", BOTH), "IU5424-600");
  assert.equal(skuFor("a", BOTH), "IU5424-600");
  assert.equal(tryOtherSku("a"), false);
  assert.equal(skuFor("a", BOTH), "IH1118-600");
});

test("a single SKU stays as it is, and a changed SKU starts again", () => {
  assert.equal(skuFor("b", "DZ5485-003"), "DZ5485-003");
  assert.equal(tryOtherSku("b"), false);
  skuFor("c", BOTH);
  tryOtherSku("c");
  assert.equal(skuFor("c", "DL408-0490/1183C102-751"), "DL408-0490");
});

test("an accepted offer is recognised by either SKU", () => {
  const fields = { SKU: BOTH, "GOAT Offer ID": "5", "GOAT Offer Size": "9", "GOAT Offer Placed At": "2026-12-20T01:00:00Z" };
  const order = { number: "77", size: 9, purchasedAt: "2026-12-20T02:00:00Z" };
  const state = (sku) => judgeOffer(fields, { active: [], orders: [{ ...order, sku }] }).state;
  assert.deepEqual(["IH1118 600", "IU5424 600", "IU5424 601"].map(state), ["accepted", "accepted", "gone"]);
});

test("GOAT refusing an offer on the first SKU moves on to the second", async () => {
  const { submitOfferResult } = await import("../src/offers.js");
  const sku = "DL408-0490/1183C102-751";
  assert.equal(skuFor("recRefused", sku), "DL408-0490");
  const result = await submitOfferResult("recRefused", {
    type: "GOAT_OFFER_PLACE",
    status: "OFFER_FAILED",
    errorMessage: "GOAT POST /web-api/v1/wants answered 422",
    runner: { runnerName: "test-runner" }
  });
  assert.deepEqual(result, { otherSku: true });
  assert.equal(skuFor("recRefused", sku), "1183C102-751");
});
