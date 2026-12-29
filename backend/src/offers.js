import { fetchOfferRecords, findOrderByGoatNumber, updateOrder } from "./airtable.js";
import { sizeMapFor, tryAllScales } from "./sizeLookup.js";
import { postToDiscord } from "./runnerHealth.js";
import { recordPurchaseStatuses } from "./purchaseStatus.js";
import { skuFor, skuParts, tryOtherSku } from "./skuChoice.js";
import {
  blockPauseMs,
  canPlace,
  first,
  judgeOffer,
  needsRemoval,
  needsUpdate,
  offerIsLive,
  offerKey,
  offerTotalNow,
  rateFromOffers,
  recentBlocks,
  stillWanted,
  totalUnderAsk
} from "./offerRules.js";

const CACHE_MS = 20 * 1000;
const SWEEP_EVERY_MS = 3 * 60 * 1000;
// Once an hour the runner reads its orders much further back: GOAT cancels some
// only after three weeks, and two pages hold about eleven days.
const DEEP_EVERY_MS = 60 * 60 * 1000;
const RECENT_PAGES = 2;
const DEEP_PAGES = 8;
const RECENT_ORDERS = 50;
const LOCK_MS = 4 * 60 * 1000;
const PACE_MS = 20 * 1000;
const REMOVE_RETRY_MS = 2 * 60 * 1000;
const PLACE_RETRY_MS = 12 * 60 * 60 * 1000;
const DRY_RUN_RETRY_MS = 15 * 60 * 1000;   // short, so switching to live starts soon
const SIZE_RETRY_MS = 30 * 60 * 1000;
const BUY_NOW_RETRY_MS = 6 * 60 * 60 * 1000;
const BUY_NOW_VALID_MS = 15 * 60 * 1000;
const GONE_AFTER_MS = 10 * 60 * 1000;
const GONE_AFTER_SWEEPS = 2;

// How many offers one account may have out, all its stores together. A safety
// stop, not a target: there are about 130 orders for the main account.
const maxLive = () => Number(process.env.GOAT_OFFER_MAX_LIVE ?? 250);

const startedAt = new Date().toISOString(); // everything below starts empty at a restart

let cache = { at: 0, records: [] };
const locks = new Map();       // recordId -> until
const retryAt = new Map();     // recordId -> time of the next placing attempt
const buyNow = new Map();      // recordId -> { at }
const buyNowTried = new Map(); // recordId -> time
const askSeen = new Map();     // recordId -> { usd, times }: for sale, but buying it failed
const missing = new Map();     // recordId -> sweeps in a row it was not seen
const runners = new Map();     // runner key -> { sweptAt, offerAt, pausedUntil, pauseReason, last }

const runnerState = (key) => {
  if (!runners.has(key)) runners.set(key, { sweptAt: 0, offerAt: 0, pausedUntil: 0, blocks: [] });
  return runners.get(key);
};

export const runnerKeyOf = ({ runnerName, accountGroupKey }) => `${runnerName}|${accountGroupKey || "-"}`;

async function records({ fresh = false } = {}) {
  if (fresh || Date.now() - cache.at > CACHE_MS) {
    cache = { at: Date.now(), records: await fetchOfferRecords() };
  }
  return cache.records;
}

const forget = () => { cache.at = 0; };

async function write(recordId, fields) {
  forget();
  return updateOrder(recordId, fields);
}

const cleared = (error = "") => ({
  "GOAT Offer Live?": false,
  "GOAT Offer ID": "",
  "GOAT Offer Order Number": "",
  "GOAT Offer Total": null,
  "GOAT Offer USD": null,
  "GOAT Offer Error": error
});

// The order's own card and address, for the checkout to be checked against.
function merchantOf(fields) {
  return {
    goatAddress: first(fields["GOAT Address"]) || "",
    paymentMethod: first(fields["GOAT Payment Method"]) || "Creditcard",
    creditcardLast4: String(first(fields["GOAT Creditcard"]) || "")
  };
}

/*
 * Next offer job for this runner, or null. `matches` says whether an order
 * belongs to the runner; purchases go between removing and raising, so the
 * caller asks in two steps.
 */
export async function nextOfferTask({ runner, matches, step }) {
  const key = runnerKeyOf(runner);
  const state = runnerState(key);
  const now = Date.now();
  const mine = (await records()).filter((record) => matches(record.fields));
  const free = (record) => !(locks.get(record.id) > now);

  const lock = (record, type, extra = {}) => {
    locks.set(record.id, now + LOCK_MS);
    state.offerAt = now;
    return {
      type,
      recordId: record.id,
      sku: skuFor(record.id, first(record.fields["SKU"])),
      offerId: String(first(record.fields["GOAT Offer ID"]) || ""),
      goatUrl: "https://www.goat.com/account/offers",
      runner,
      ...extra
    };
  };

  if (step === "urgent") {
    // Taking an offer down goes first, also while paused: the pair may have
    // been bought on StockX a moment ago.
    const remove = mine.find(
      (record) =>
        free(record) &&
        (needsRemoval(record.fields, now) ||
          (wantsBuyNow(record, now) && first(record.fields["GOAT Offer ID"])))
    );
    if (remove) return lock(remove, "GOAT_OFFER_REMOVE");

    const open = mine.some((record) => first(record.fields["GOAT Offer ID"]));
    if (open && now - state.sweptAt >= SWEEP_EVERY_MS) {
      state.sweptAt = now;
      const deep = now - (state.deepAt || 0) >= DEEP_EVERY_MS;
      if (deep) state.deepAt = now;
      return {
        type: "GOAT_OFFER_SWEEP",
        orderPages: deep ? DEEP_PAGES : RECENT_PAGES,
        recordId: "sweep",
        goatUrl: "https://www.goat.com/account/offers",
        runner
      };
    }

    const buy = mine.find(
      (record) => free(record) && wantsBuyNow(record, now) && stillWanted(record.fields, now)
    );
    if (buy) {
      buyNow.delete(buy.id);
      buyNowTried.set(buy.id, now);
      locks.set(buy.id, now + LOCK_MS);
      return { purchase: buy, limit: offerTotalNow(buy.fields, now) };
    }

    return null;
  }

  if (state.pausedUntil > now || now - state.offerAt < PACE_MS) return null;

  const update = mine.find((record) => free(record) && needsUpdate(record.fields, now));
  const place = update ? null : pickPlacement(mine, now, free);
  const chosen = update || place;
  if (!chosen) return null;

  const fields = chosen.fields;
  locks.set(chosen.id, now + LOCK_MS);
  const { sizeMap, error, temporary } = await sizeMapFor({
    recordId: chosen.id,
    brand: first(fields["Brand"]),
    euSize: first(fields["Size"])
  });

  if (!sizeMap) {
    locks.set(chosen.id, now + SIZE_RETRY_MS);
    retryAt.set(chosen.id, now + (temporary ? SIZE_RETRY_MS : PLACE_RETRY_MS));
    await write(chosen.id, { "GOAT Offer Error": String(error).slice(0, 300) });
    return null;
  }

  const mayBuyNow = !(now - (buyNowTried.get(chosen.id) || 0) < BUY_NOW_RETRY_MS);
  if (mayBuyNow) askSeen.delete(chosen.id);

  const limit = offerTotalNow(fields, now);
  const ask = askSeen.get(chosen.id);
  const rate = ask ? rateFromOffers(cache.records.filter((record) => offerIsLive(record.fields))) : null;

  return lock(chosen, update ? "GOAT_OFFER_UPDATE" : "GOAT_OFFER_PLACE", {
    sizeMap,
    maxTotal: rate ? Math.min(limit, totalUnderAsk(ask.usd, rate, ask.times)) : limit,
    lastTotal: Number(first(fields["GOAT Offer Total"])) || null,
    mayBuyNow,
    merchant: merchantOf(fields)
  });
}

const wantsBuyNow = (record, now) => now - (buyNow.get(record.id)?.at || 0) < BUY_NOW_VALID_MS;

function pickPlacement(mine, now, free) {
  const out = mine.filter((record) => first(record.fields["GOAT Offer ID"]));
  if (out.length >= maxLive()) return null;

  // GOAT keeps one offer per pair and size; a second order waits its turn.
  const taken = new Set(out.map((record) => offerKey(record.fields)));

  return mine
    .filter(
      (record) =>
        free(record) &&
        !(retryAt.get(record.id) > now) &&
        !taken.has(offerKey(record.fields)) &&
        canPlace(record.fields, now)
    )
    .sort((a, b) => Date.parse(b.fields["Order Date"] || "") - Date.parse(a.fields["Order Date"] || ""))[0] || null;
}

export async function submitOfferResult(recordId, payload) {
  const status = payload.status;
  const key = runnerKeyOf(payload.runner || {});
  const state = runnerState(key);
  const now = Date.now();
  const iso = new Date(now).toISOString();

  state.last = { at: iso, status, error: payload.errorMessage || "" };

  if (status === "OFFER_BLOCKED") {
    const fresh = !(state.pausedUntil > now);
    if (fresh) state.blocks = recentBlocks(state.blocks, now);
    const pauseMs = blockPauseMs(state.blocks.length);
    state.pausedUntil = Math.max(state.pausedUntil, now + pauseMs);
    state.pauseReason = payload.errorMessage || "blocked";
    locks.delete(recordId);

    if (fresh) {
      await postToDiscord(
        `🟠 **${payload.runner?.runnerName || "GOAT runner"}** · GOAT offers: GOAT refused a request, so no new offers for ${pauseMs / 60000} minutes. Bids on StockX go on. \`${String(state.pauseReason).slice(0, 250)}\``
      );
    }
    return { paused: true };
  }

  if (status === "OFFER_SWEEP") return applySweep(payload, now, iso);

  // The offer exists on GOAT but is not placed yet. Written down first, so it
  // can always be found back and taken down.
  if (status === "OFFER_CREATED") {
    return write(recordId, {
      "GOAT Offer ID": String(payload.offerId),
      "GOAT Offer Size": String(payload.size ?? ""),
      "GOAT Offer Placed At": iso,
      "GOAT Offer Updated At": iso,
      "GOAT Offer Error": ""
    });
  }

  if (status === "OFFER_PLACED") {
    locks.delete(recordId);
    missing.delete(recordId);
    return write(recordId, {
      "GOAT Offer Live?": true,
      "GOAT Offer Order Number": String(payload.goatOrderNumber || ""),
      "GOAT Offer Total": Number(payload.maxTotal),
      "GOAT Offer USD": Number(payload.offerUsd),
      "GOAT Offer Updated At": iso,
      "GOAT Offer Error": ""
    });
  }

  if (status === "OFFER_UPDATED") {
    locks.delete(recordId);
    return write(recordId, {
      "GOAT Offer Total": Number(payload.maxTotal),
      "GOAT Offer USD": Number(payload.offerUsd),
      "GOAT Offer Updated At": iso,
      "GOAT Offer Error": ""
    });
  }

  if (status === "OFFER_REMOVED") {
    locks.delete(recordId);
    missing.delete(recordId);
    return write(recordId, cleared());
  }

  // Not on GOAT's list any more when it had to go: bought or expired. The
  // next sweep tells which; the ID stays on the order until then.
  if (status === "OFFER_REMOVE_MISSING") {
    locks.set(recordId, now + REMOVE_RETRY_MS);
    state.sweptAt = 0;
    return write(recordId, { "GOAT Offer Error": "Not on GOAT's list while removing, checking if it was accepted" });
  }

  if (status === "OFFER_BUY_NOW") {
    locks.delete(recordId);
    buyNow.set(recordId, { at: now });
    return { buyNow: true };
  }

  if (status === "OFFER_DRY_RUN") {
    locks.set(recordId, now + DRY_RUN_RETRY_MS);
    return { dryRun: true };
  }

  if (status === "OFFER_FAILED") {
    const removing = payload.type === "GOAT_OFFER_REMOVE";

    // Not known, or GOAT takes no offers on that page (422).
    if (/^No GOAT product for SKU|^GOAT POST \/web-api\/v1\/wants answered 422/.test(payload.errorMessage || "") && tryOtherSku(recordId)) {
      locks.delete(recordId);
      return { otherSku: true };
    }

    if (/^No .+ size for EU/.test(payload.errorMessage || "") && tryAllScales(recordId)) {
      locks.delete(recordId);
      return { allScales: true };
    }

    const forSale = String(payload.errorMessage || "").match(/^For sale at \$([\d.]+), buying it was tried already/);
    const times = (askSeen.get(recordId)?.times || 0) + 1;
    if (forSale && !payload.offerRemoved && times <= 3) {
      buyNowTried.set(recordId, buyNowTried.get(recordId) || now);
      askSeen.set(recordId, { usd: Number(forSale[1]), times });
      locks.delete(recordId);
      return { underAsk: true };
    }

    locks.set(recordId, now + REMOVE_RETRY_MS);
    if (payload.type === "GOAT_OFFER_PLACE") retryAt.set(recordId, now + PLACE_RETRY_MS);

    const error = String(payload.errorMessage || "Unknown error").slice(0, 300);
    if (!removing && payload.offerRemoved) return write(recordId, cleared(error));
    return write(recordId, { "GOAT Offer Error": error });
  }

  throw new Error(`Invalid GOAT offer status: ${status}`);
}

async function applySweep(payload, now, iso) {
  const all = payload.orders || [];
  const key = runnerKeyOf(payload.runner || {});
  // An accepted offer is always among the newest orders.
  const sweep = { active: payload.active || [], orders: all.slice(0, RECENT_ORDERS) };
  runnerState(key).purchases = { at: iso, orders: sweep.orders };
  const { matches } = payload;
  const mine = (await records({ fresh: true })).filter((record) => matches(record.fields));
  const result = { live: 0, accepted: [], gone: [] };

  // Order numbers already on an order of ours cannot be this offer's order.
  sweep.taken = new Set();

  for (const record of mine) {
    const fields = record.fields;
    if (!first(fields["GOAT Offer ID"]) || locks.get(record.id) > now && !offerIsLive(fields)) continue;

    let verdict = judgeOffer(fields, sweep);

    if (verdict.state === "accepted") {
      const other = await findOrderByGoatNumber(verdict.order.number);
      if (other && other.id !== record.id) {
        sweep.taken.add(String(verdict.order.number));
        verdict = judgeOffer({ ...fields, "GOAT Offer Order Number": "" }, sweep);
      }
    }

    if (verdict.state === "live") {
      missing.delete(record.id);
      result.live++;
      // Placed, but the report of it never came in.
      if (!offerIsLive(fields)) {
        const usd = Number(sweep.active.find((offer) => String(offer.id) === String(first(fields["GOAT Offer ID"])))?.usd);
        await write(record.id, {
          "GOAT Offer Live?": true,
          "GOAT Offer USD": usd,
          "GOAT Offer Total": Number(first(fields["GOAT Offer Total"])) || offerTotalNow(fields, now)
        });
      }
      continue;
    }

    if (verdict.state === "accepted") {
      const { order } = verdict;
      sweep.taken.add(String(order.number));
      missing.delete(record.id);
      result.accepted.push(order.number);
      const wanted = first(fields["Fulfillment Status"]) === "Outsource";

      await write(record.id, {
        ...cleared(wanted ? "" : "Accepted while the order was already fulfilled: bought twice"),
        "GOAT LastAction": "PURCHASED",
        "GOAT ErrorMessage": "",
        "GOAT Final Price": Number(order.totalEur),
        "GOAT Bought Size": String(order.size ?? ""),
        "GOAT Purchased At": order.purchasedAt || iso,
        "GOAT Order Number": String(order.number),
        ...(wanted ? { "Fulfillment Status": "GOAT Processing" } : {})
      });

      if (!wanted) {
        await postToDiscord(
          `🔴 **Bought twice** · ${first(fields["Order ID"]) || record.id}: the GOAT offer was accepted (order ${order.number}, €${order.totalEur}) while the order was already fulfilled. Return one of the two.`
        );
      }
      continue;
    }

    // Two sweeps in a row and ten minutes: an accepted offer can be off the
    // list a moment before its order shows up.
    const times = (missing.get(record.id) || 0) + 1;
    missing.set(record.id, times);
    const updated = Date.parse(first(fields["GOAT Offer Updated At"]) || "");

    if (times >= GONE_AFTER_SWEEPS && !(now - updated < GONE_AFTER_MS)) {
      missing.delete(record.id);
      result.gone.push(record.id);
      await write(record.id, cleared("Expired or taken off on GOAT"));
    }
  }

  // Not waited for: recording where the pairs are must not hold up the runner.
  recordPurchaseStatuses(key, all, now, { deep: all.length > RECENT_ORDERS })
    .then((done) => done && (runnerState(key).statuses = { at: iso, ...done }))
    .catch((err) => console.error("GOAT purchase statuses not recorded:", err.message));

  return result;
}

/*
 * Whether a shoe is among the recent purchases the runner saw on its GOAT
 * account. For an order that hangs on "purchase in progress": nothing may be
 * bid on it before this says it was not bought. `oldest` shows how far back
 * the list goes.
 */
export function purchasesOf(runnerName, sku) {
  const compact = (value) => String(value || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
  const seen = [...runners].find(([key]) => key.startsWith(`${runnerName}|`))?.[1].purchases;
  if (!seen) return null;

  const skus = skuParts(sku).map(compact);
  return {
    at: seen.at,
    count: seen.orders.length,
    oldest: seen.orders.map((order) => order.purchasedAt).filter(Boolean).sort()[0] || null,
    matches: seen.orders
      .filter((order) => skus.includes(compact(order.sku)))
      .map(({ number, size, status, purchasedAt }) => ({ number, size, status, purchasedAt }))
  };
}

export function offerStatus() {
  const now = Date.now();
  return {
    startedAt,
    directBuysTried: buyNowTried.size,
    maxLive: maxLive(),
    cachedOrders: cache.records.length,
    withOffer: cache.records.filter((record) => first(record.fields["GOAT Offer ID"])).length,
    canPlace: cache.records.filter((record) => canPlace(record.fields, now)).length,
    runners: Object.fromEntries(
      [...runners].map(([key, state]) => [
        key,
        {
          sweptAt: state.sweptAt ? new Date(state.sweptAt).toISOString() : null,
          pausedUntil: state.pausedUntil > now ? new Date(state.pausedUntil).toISOString() : null,
          pauseReason: state.pausedUntil > now ? state.pauseReason : null,
          last: state.last || null,
          statuses: state.statuses || null
        }
      ])
    )
  };
}
