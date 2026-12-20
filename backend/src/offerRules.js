/*
 * What an offer on GOAT may cost, and when it has to go up or go away.
 *
 * An order that cannot be bought outright gets an offer on StockX and on GOAT
 * at the same time. Both climb over 24 hours from the moment offers started.
 * All amounts here are the total we pay in euro: offer plus GOAT's shipping.
 */
import { skuParts } from "./skuChoice.js";

export const RAMP_HOURS = 24;
export const MAX_ORDER_AGE_HOURS = 144;
export const RAISE_STEP_EUR = 2;
export const RAISE_EVERY_MS = 2 * 60 * 60 * 1000;

// Same margins as the Outsource Engine (decisionEngine.js). Prices include
// VAT, so the 5 base costs do too.
const BASE_COSTS = 6.05;
const MIN_MARGIN = 10;
const START_MARGIN = 0.1;
const END_MARGIN = 0.05;

export function first(value) {
  const raw = Array.isArray(value) ? value[0] : value;
  return raw && typeof raw === "object" ? raw.name ?? null : raw ?? null;
}

const text = (value) => String(first(value) ?? "").trim();

export function isOn(value) {
  const raw = first(value);
  return raw === true || raw === 1 || ["1", "true"].includes(String(raw).toLowerCase());
}

const withMargin = (budget, margin) =>
  Math.min((budget - BASE_COSTS) / (1 + margin), budget - MIN_MARGIN);

// { start, max } in euro, or null when the order has no usable budget.
export function offerLimits(fields) {
  const maximum = Number(first(fields["Maximum Buying Price"]));
  if (!(maximum > 0)) return null;

  const targetRaw = Number(first(fields["Target Buying Price"]));
  const target = targetRaw > 0 ? Math.min(targetRaw, maximum) : maximum;

  // A store on its own account pays its own price; we keep nothing on it.
  if (text(fields["Merchant GOAT Account Mode"]).toUpperCase() === "DEDICATED_ACCOUNT") {
    return { start: target, max: maximum };
  }

  const max = withMargin(maximum, END_MARGIN);
  const start = Math.min(withMargin(target, START_MARGIN), max);

  return start > 0 ? { start, max } : null;
}

export function offerClockStart(fields) {
  for (const name of ["StockX Offer Start Time", "Outsource Start Time", "Order Date"]) {
    const time = Date.parse(first(fields[name]) || "");
    if (Number.isFinite(time)) return time;
  }
  return null;
}

export function offerTotalNow(fields, now = Date.now()) {
  const limits = offerLimits(fields);
  const start = offerClockStart(fields);
  if (!limits || start === null) return null;

  const share = Math.min(1, Math.max(0, (now - start) / (RAMP_HOURS * 3600 * 1000)));
  return Math.floor(limits.start + share * (limits.max - limits.start));
}

export function orderAgeHours(fields, now = Date.now()) {
  const time = Date.parse(first(fields["Order Date"]) || "");
  return Number.isFinite(time) ? (now - time) / 3600000 : Infinity;
}

// Still looking for a pair, and nobody has found one yet.
export function stillWanted(fields, now = Date.now()) {
  return (
    isOn(fields["Merchant GOAT Offers Enabled"]) &&
    text(fields["Fulfillment Status"]) === "Outsource" &&
    text(fields["Most Valid Sourcing"]) === "StockX" &&
    text(fields["Delivery"]) !== "Express" &&
    !text(fields["StockX Order Number"]) &&
    !text(fields["GOAT Order Number"]) &&
    !text(fields["Linked Inventory Unit"]) &&
    orderAgeHours(fields, now) < MAX_ORDER_AGE_HOURS &&
    !/ORDER_PLACED/.test(text(fields["LastAction"]))
  );
}

// A StockX bid that vanished may have been accepted; nothing new until that
// is known. And a GOAT purchase that was tried needs a look by a person.
const unclear = (fields) =>
  /^BID_MISSING/.test(text(fields["LastAction"])) ||
  !["", "NO_VALID_PRICE", "RETRY_ALLOWED", "SIZE_NOT_FOUND", "PRODUCT_NOT_FOUND"].includes(text(fields["GOAT LastAction"]));

export const offerIsLive = (fields) => isOn(fields["GOAT Offer Live?"]);

export function needsRemoval(fields, now = Date.now()) {
  return !!text(fields["GOAT Offer ID"]) && !stillWanted(fields, now);
}

export function canPlace(fields, now = Date.now()) {
  return (
    !offerIsLive(fields) &&
    stillWanted(fields, now) &&
    !unclear(fields) &&
    !!text(fields["SKU"]) &&
    !!text(fields["Size"]) &&
    (text(fields["Store Name"]) !== "SneakerAsk" || !!text(fields["LastSneakeraskPoll"])) &&
    offerTotalNow(fields, now) !== null
  );
}

export function needsUpdate(fields, now = Date.now()) {
  if (!offerIsLive(fields) || !stillWanted(fields, now) || unclear(fields)) return false;

  const total = offerTotalNow(fields, now);
  const last = Number(first(fields["GOAT Offer Total"]));
  if (total === null || !(last > 0)) return false;

  // The store's maximum came down: at once, we would lose money on it.
  if (total < last) return true;

  const updated = Date.parse(first(fields["GOAT Offer Updated At"]) || "");
  return total - last >= RAISE_STEP_EUR && !(now - updated < RAISE_EVERY_MS);
}

export function offerKey(fields) {
  return `${text(fields["SKU"]).toUpperCase()}|${text(fields["Size"])}`;
}

/*
 * The most we may pay outright on our main account, for an order the engine
 * sent to GOAT. Without it the runner would buy up to the store's maximum and
 * leave nothing for us.
 */
export function mainPurchaseLimit(fields, now = Date.now()) {
  if (!isOn(fields["Merchant GOAT Offers Enabled"])) return null;
  if (orderAgeHours(fields, now) >= MAX_ORDER_AGE_HOURS) return null;
  return offerLimits(fields)?.start ?? null;
}

/*
 * The engine chose to buy on GOAT, and for sure nothing was bought. Such an
 * order would wait there with no bid anywhere; as "StockX" it gets offers on
 * both. Payment, address and unknown failures stay for a person.
 */
export function offersInstead(status, fields) {
  return (
    ["NO_VALID_PRICE", "SIZE_NOT_FOUND", "PRODUCT_NOT_FOUND"].includes(status) &&
    !!fields &&
    isOn(fields["Merchant GOAT Offers Enabled"]) &&
    text(fields["Fulfillment Status"]) === "Outsource" &&
    text(fields["Most Valid Sourcing"]) === "GOAT"
  );
}

/*
 * What became of an offer, from the runner's list of live offers and recent
 * orders: "live", "accepted" (with the order) or "gone".
 */
export function judgeOffer(fields, sweep) {
  const id = text(fields["GOAT Offer ID"]);
  if (sweep.active.some((offer) => String(offer.id) === id)) return { state: "live" };

  const number = text(fields["GOAT Offer Order Number"]);
  const size = Number(text(fields["GOAT Offer Size"]));
  const placed = Date.parse(first(fields["GOAT Offer Placed At"]) || "");
  const compact = (value) => String(value || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
  const skus = skuParts(text(fields["SKU"])).map(compact);

  const order =
    (number && sweep.orders.find((row) => String(row.number) === number)) ||
    sweep.orders.find(
      (row) =>
        !sweep.taken?.has(String(row.number)) &&
        skus.includes(compact(row.sku)) &&
        Number(row.size) === size &&
        Date.parse(row.purchasedAt || "") >= placed
    );

  return order ? { state: "accepted", order } : { state: "gone" };
}

/*
 * Buying a pair outright failed while it is for sale within our limit. Until
 * that is tried again the order gets an offer just under the asking price
 * instead of none. The rate comes from our own offers out on GOAT: each total
 * was rounded down to whole dollars, so the lowest ratio is the closest.
 */
export const GOAT_SHIPPING_USD = 15.31;

export function rateFromOffers(records) {
  const rates = records
    .map(({ fields }) => Number(first(fields["GOAT Offer Total"])) / (Number(first(fields["GOAT Offer USD"])) + GOAT_SHIPPING_USD))
    .filter((rate) => rate > 0.6 && rate < 1.4);

  return rates.length ? Math.min(...rates) : null;
}

export function totalUnderAsk(askUsd, rate, stepsUnder = 1) {
  return Math.floor((askUsd - 2 * stepsUnder + GOAT_SHIPPING_USD) * rate * 100) / 100;
}

/*
 * How long to place no offers after GOAT refused a request. One refusal is
 * often a passing check (20-12-2026: the next request worked again), so it
 * starts short; more of them within a day and GOAT means it.
 */
const BLOCK_PAUSES_MS = [15, 60, 360].map((minutes) => minutes * 60 * 1000);

export const recentBlocks = (blocks, now) =>
  [...(blocks || []).filter((at) => now - at < 24 * 60 * 60 * 1000), now];

export const blockPauseMs = (count) =>
  BLOCK_PAUSES_MS[Math.min(Math.max(count, 1), BLOCK_PAUSES_MS.length) - 1];
