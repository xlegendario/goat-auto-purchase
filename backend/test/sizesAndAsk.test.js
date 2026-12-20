import { test } from "node:test";
import assert from "node:assert/strict";
import { rateFromOffers, totalUnderAsk, GOAT_SHIPPING_USD } from "../src/offerRules.js";
import { sizeMapFor, tryAllScales } from "../src/sizeLookup.js";

const order = { recordId: "rec1", brand: "Salomon", euSize: "42 2/3" };

test("a size in the table is used without asking the engine", async () => {
  const { sizeMap } = await sizeMapFor(order, {
    fetchRow: async () => ({ fields: { "US Size": "9" } }),
    ask: async () => assert.fail()
  });
  assert.equal(sizeMap.usSize, "9");
});

test("not in the table: the engine, once per order", async () => {
  let asked = 0;
  const deps = { fetchRow: async () => null, ask: async () => (asked++, { sizeMap: { usSize: "US M 9" } }) };
  await sizeMapFor(order, deps);
  const { sizeMap } = await sizeMapFor(order, deps);
  assert.equal(sizeMap.usSize, "US M 9");
  assert.equal(sizeMap.euSize, "42 2/3");
  assert.equal(asked, 1);
});

test("the engine being away is temporary, no such size is not", async () => {
  const fetchRow = async () => null;
  const away = await sizeMapFor({ ...order, recordId: "rec2" }, { fetchRow, ask: async () => { throw new Error("down"); } });
  assert.equal(away.temporary, true);
  const none = await sizeMapFor({ ...order, recordId: "rec2" }, { fetchRow, ask: async () => ({ error: "no such size" }) });
  assert.deepEqual(none, { error: "no such size" });
});

test("a scale missing in the table is asked for once, past the table", async () => {
  assert.equal(tryAllScales("rec3"), true);
  assert.equal(tryAllScales("rec3"), false);
  const { sizeMap } = await sizeMapFor({ ...order, recordId: "rec3" }, {
    fetchRow: async () => assert.fail(),
    ask: async (id, full) => ({ sizeMap: { usGsSize: full ? "4.5Y" : null } })
  });
  assert.equal(sizeMap.usGsSize, "4.5Y");
});

test("the offer lands just under the asking price", () => {
  const rate = 0.9476;
  const live = [100, 151, 222].map((total) => ({
    fields: { "GOAT Offer Total": total, "GOAT Offer USD": Math.floor(total / rate - GOAT_SHIPPING_USD) }
  }));
  for (const ask of [70.6, 167.4, 210.24]) {
    const usd = Math.floor(totalUnderAsk(ask, rateFromOffers(live)) / rate - GOAT_SHIPPING_USD);
    assert.ok(usd < ask && usd >= ask - 4, `${usd} for ${ask}`);
  }
  assert.equal(rateFromOffers([]), null);
});

test("a GOAT purchase that bought nothing goes on as offers, only where those are on", async () => {
  const { offersInstead } = await import("../src/offerRules.js");
  const fields = { "Merchant GOAT Offers Enabled": [true], "Fulfillment Status": "Outsource", "Most Valid Sourcing": "GOAT" };
  assert.equal(offersInstead("SIZE_NOT_FOUND", fields), true);
  assert.equal(offersInstead("NO_VALID_PRICE", fields), true);
  assert.equal(offersInstead("PURCHASE_FAILED", fields), false);
  assert.equal(offersInstead("PURCHASED", fields), false);
  assert.equal(offersInstead("SIZE_NOT_FOUND", { ...fields, "Merchant GOAT Offers Enabled": [null] }), false);
  assert.equal(offersInstead("SIZE_NOT_FOUND", { ...fields, "Most Valid Sourcing": "StockX" }), false);
});

test("recent purchases on the account are found by either SKU", async () => {
  const { purchasesOf } = await import("../src/offers.js");
  assert.equal(purchasesOf("nobody", "X1"), null);
});
