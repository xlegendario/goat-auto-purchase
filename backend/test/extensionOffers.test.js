import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";

const source = fs.readFileSync(new URL("../../extension/offers.js", import.meta.url), "utf8");

// offers.js in a page of our own, with GOAT's answers played back.
function page({ task, path = "/account/offers", ask = 20000, active = [], body = "", status = {}, context } = {}) {
  const calls = [];
  const sent = [];
  const store = context ? { goatOfferContext: context } : {};
  const location = { pathname: path, search: "?orderNumber=55", href: "" };
  const list = [...active];
  const reply = (code, data) => ({
    status: code,
    ok: code < 300,
    text: async () => (data === undefined ? "" : JSON.stringify(data))
  });

  const sandbox = {
    console: { log() {}, error() {}, warn() {} },
    setTimeout,
    URLSearchParams,
    window: { location },
    document: { cookie: "a=1; csrf=tok%3D1; b=2", body: { innerText: body } },
    currentTask: {
      recordId: "rec1",
      sizeMap: {},
      merchant: { goatAddress: "Street 1", paymentMethod: "Creditcard", creditcardLast4: "1234" },
      ...task
    },
    sleep: async () => {},
    normalizeText: (text) => String(text || "").toLowerCase().trim(),
    getVisibleElements: () => [{ innerText: "Place Offer" }],
    clickElement: () => {
      calls.push("CLICK");
      location.pathname = "/checkout/55/success";
    },
    verifyAddress: () => true,
    selectAndVerifyPayment: () => true,
    detectGoatPaymentFailurePopup: () => false,
    stopIfNeeded: async () => false,
    findGoatProduct: async () => ({ id: 7, gender: "men" }),
    resolveSizeForGender: () => 10,
    chrome: {
      runtime: {
        sendMessage: async (message) => {
          sent.push(message.payload);
          return { ok: true };
        }
      },
      storage: {
        local: {
          get: async (key) => ({ [key]: store[key] }),
          set: async (values) => Object.assign(store, values),
          remove: async (key) => { store[key] = undefined; }
        }
      }
    },
    fetch: async (url, { method, headers, body: sentBody }) => {
      if (method !== "GET" && headers["X-CSRF-TOKEN"] !== "tok=1") return reply(403);
      if (method !== "GET") calls.push(`${method} ${url} ${sentBody || ""}`.trim());
      const name = Object.keys(status).find((key) => url.includes(key));
      if (name) return reply(status[name]);
      if (url.includes("/offers/active")) return reply(200, { offers: list, metadata: { totalPages: 1 } });
      if (url.includes("/currencies")) return reply(200, { currencies: [{ isoCode: "EUR", rate: 0.95 }] });
      if (url.includes("buy_bar_data")) {
        return reply(200, [
          {
            sizeOption: { value: 10 },
            shoeCondition: "new_no_defects",
            boxCondition: "good_condition",
            lowestPriceCents: { amountUsdCents: ask }
          }
        ]);
      }
      if (url.includes("/users/me")) return reply(200, { id: 1 });
      if (url.includes("/orders?")) return reply(200, { orders: [] });
      if (method === "POST") return reply(200, { id: 99 });
      if (method === "PUT") list[0].offerAmountCents = JSON.parse(sentBody).want.offerAmountCents;
      if (method === "DELETE") list.length = 0;
      return reply(200);
    }
  };

  vm.createContext(sandbox);
  vm.runInContext(source, sandbox);
  return { run: () => sandbox.runOfferFlow(), calls, sent, location, store };
}

const place = { type: "GOAT_OFFER_PLACE", maxTotal: 100, mayBuyNow: true };
const listed = { id: 5, offerAmountCents: 6000, size: 10, productTemplateId: 7 };
const context = {
  recordId: "rec1",
  offerId: "99",
  offerUsd: 89,
  size: 10,
  rate: 0.95,
  maxTotal: 100,
  submitted: false
};
const checkout = (subtotal, total) =>
  `Size: US M 10\nItem Subtotal\n$${subtotal}\nShipping\n$15.31\nTotal\n$${total}`;

test("makes an offer of the limit less shipping, then goes to the checkout", async () => {
  const p = page({ task: place });
  await p.run();
  assert.match(p.calls[0], /^POST .*"offerAmountCents":8900,/);
  assert.equal(p.sent[0].status, "OFFER_CREATED");
  assert.equal(p.location.href, "/checkout?wantId=99");
});

test("buys instead when a pair is for sale within the offer", async () => {
  const p = page({ task: place, ask: 8900 });
  await p.run();
  assert.deepEqual([p.calls.length, p.sent[0].status], [0, "OFFER_BUY_NOW"]);
});

test("a dry run changes nothing", async () => {
  const p = page({ task: { ...place, dryRun: true } });
  await p.run();
  assert.deepEqual([p.calls.length, p.sent[0].status], [0, "OFFER_DRY_RUN"]);
});

test("leaves an offer somebody else made on the same pair alone", async () => {
  const p = page({ task: place, active: [listed] });
  await p.run();
  assert.deepEqual([p.calls.length, p.sent[0].status], [0, "OFFER_FAILED"]);
});

test("places on the checkout when everything matches", async () => {
  const p = page({ task: place, path: "/checkout", context, body: checkout(89, 104.31) });
  await p.run();
  assert.deepEqual(p.calls, ["CLICK"]);
  assert.equal(p.sent[0].status, "OFFER_PLACED");
  assert.equal(p.sent[0].goatOrderNumber, "55");
});

test("a higher total or another size is not placed, and the offer is taken away", async () => {
  for (const body of [
    checkout(89, 125),
    checkout(89, 104.31).replace("M 10", "M 10.5"),
    checkout(95, 110)
  ]) {
    const p = page({ task: place, path: "/checkout", context, body });
    await p.run();
    assert.deepEqual(p.calls, ["DELETE /web-api/v1/wants/99"]);
    assert.deepEqual([p.sent[0].status, p.sent[0].offerRemoved], ["OFFER_FAILED", true]);
  }
});

test("raises and removes our own offer", async () => {
  const up = page({ task: { type: "GOAT_OFFER_UPDATE", offerId: "5", maxTotal: 100 }, active: [{ ...listed }] });
  await up.run();
  assert.match(up.calls[0], /^PUT \/web-api\/v1\/wants\/5 .*8900/);
  assert.equal(up.sent[0].status, "OFFER_UPDATED");

  const off = page({ task: { type: "GOAT_OFFER_REMOVE", offerId: "5" }, active: [{ ...listed }] });
  await off.run();
  assert.deepEqual([off.calls[0], off.sent[0].status], ["DELETE /web-api/v1/wants/5", "OFFER_REMOVED"]);
});

test("an offer that is gone is looked into, not placed again", async () => {
  for (const type of ["GOAT_OFFER_UPDATE", "GOAT_OFFER_REMOVE"]) {
    const p = page({ task: { type, offerId: "5", maxTotal: 100 } });
    await p.run();
    assert.deepEqual([p.calls.length, p.sent[0].status], [0, "OFFER_REMOVE_MISSING"]);
  }
});

test("stops when GOAT refuses", async () => {
  for (const code of [401, 403, 429]) {
    const p = page({ task: { type: "GOAT_OFFER_SWEEP" }, status: { "/offers/active": code } });
    await p.run();
    assert.equal(p.sent[0].status, "OFFER_BLOCKED");
  }
});
