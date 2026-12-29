/*
 * Offers on GOAT. Runs next to content-script.js in the same page and uses its
 * helpers (goatApi, findGoatProduct, resolveSizeForGender, checkout checks).
 *
 * Finding, raising and taking down go through GOAT's own web API from this
 * logged-in tab. Only placing needs a page: GOAT's checkout, where address and
 * card are checked before Place Offer is pressed.
 *
 * Offers are always in US dollars. The limit comes in euro as the total we may
 * pay, shipping included, and is turned into dollars at GOAT's own rate.
 */
const GOAT_SHIPPING_USD = 15.31;
const OFFER_DAYS = 3;
const OFFER_MIN_USD = 5;

class OfferBlocked extends Error {}

const isOfferTask = (task) => String(task?.type || "").startsWith("GOAT_OFFER_");
const pause = (from, to) => sleep(from + Math.random() * (to - from));

// GOAT's own pages send this session token with every change; without it a
// change is refused with a 403.
function csrfToken() {
  const found = document.cookie.split("; ").find((row) => row.startsWith("csrf="));
  if (!found) throw new Error("No GOAT session token found, nothing was sent");
  return decodeURIComponent(found.slice("csrf=".length));
}

async function offerApi(path, { method = "GET", body } = {}) {
  const res = await fetch(path, {
    method,
    credentials: "include",
    headers: {
      Accept: "application/json",
      ...(body ? { "Content-Type": "application/json" } : {}),
      ...(method === "GET" ? {} : { "X-CSRF-TOKEN": csrfToken() })
    },
    ...(body ? { body: JSON.stringify(body) } : {})
  });

  const name = `${method} ${path.split("?")[0]}`;

  // Refused, too many requests, or a page instead of an answer: stop, do not
  // try again. The backend pauses the offers.
  if ([401, 403, 429].includes(res.status)) {
    const reply = (await res.text().catch(() => "")).replace(/\s+/g, " ").slice(0, 120);
    throw new OfferBlocked(`GOAT ${name} answered ${res.status} ${reply}`.trim());
  }
  if (!res.ok) {
    const error = new Error(`GOAT ${name} answered ${res.status}`);
    error.status = res.status;
    throw error;
  }

  const text = await res.text();
  if (!text) return null;

  try {
    return JSON.parse(text);
  } catch {
    throw new OfferBlocked(`GOAT ${name} gave a page instead of data`);
  }
}

async function activeOffers() {
  const all = [];

  for (let page = 1; page <= 10; page++) {
    const data = await offerApi(`/web-api/v1/offers/active?includeMetadata=1&page=${page}`);
    if (!Array.isArray(data?.offers)) throw new Error("GOAT's list of offers could not be read");

    all.push(...data.offers);
    if (page >= Number(data.metadata?.totalPages || 0)) break;
    await pause(400, 900);
  }

  return all.map((offer) => ({
    id: String(offer.id),
    usd: Number(offer.offerAmountCents) / 100,
    size: Number(offer.size),
    productTemplateId: Number(offer.productTemplateId)
  }));
}

async function usdToEurRate() {
  const data = await offerApi("/web-api/v1/currencies");
  const rate = Number((data?.currencies || []).find((row) => row.isoCode === "EUR")?.rate);

  if (!(rate > 0.6 && rate < 1.4)) throw new Error(`Unexpected euro rate from GOAT: ${rate}`);
  return rate;
}

async function recentOrders(rate, pages = 2) {
  const rows = [];

  for (let page = 1; page <= pages; page++) {
    const data = await offerApi(`/web-api/v1/orders?filter=buy&page=${page}`);
    if (!Array.isArray(data?.orders)) throw new Error("GOAT's list of orders could not be read");

    rows.push(...data.orders);
    if (data.orders.length < 5) break;
    await pause(400, 900);
  }

  return rows.map((order) => {
    const paid = order.localizedFinalPriceCents;
    const eur =
      paid?.currency === "EUR" ? Number(paid.amount) / 100 : (Number(order.finalPriceCents) / 100) * rate;

    return {
      number: String(order.number),
      status: order.status || "",
      purchasedAt: order.purchasedAt || "",
      totalEur: Math.round(eur * 100) / 100,
      size: Number(order.product?.size),
      sku: order.product?.productTemplate?.sku || ""
    };
  });
}

// What a new pair costs right now, in dollars without shipping.
async function askInUsd(productId, size) {
  const rows = await offerApi(
    `/web-api/v1/product_variants/buy_bar_data?productTemplateId=${encodeURIComponent(productId)}&countryCode=NL`
  );

  const ask = (Array.isArray(rows) ? rows : []).find(
    (row) =>
      Number(row?.sizeOption?.value) === size &&
      row.shoeCondition === "new_no_defects" &&
      row.boxCondition === "good_condition"
  );

  const cents = Number(ask?.lowestPriceCents?.amountUsdCents);
  return cents > 0 ? cents / 100 : null;
}

function offerFromTotal(maxTotalEur, rate) {
  return Math.floor(Number(maxTotalEur) / rate - GOAT_SHIPPING_USD);
}

async function reportOffer(status, extra = {}) {
  const payload = { recordId: currentTask.recordId, type: currentTask.type, status, ...extra };
  console.log("Reporting GOAT offer result:", payload);

  return chrome.runtime.sendMessage({
    type: status === "OFFER_CREATED" ? "TASK_PROGRESS" : "TASK_COMPLETED",
    payload
  });
}

async function removeOffer(id) {
  try {
    await offerApi(`/web-api/v1/wants/${encodeURIComponent(id)}`, { method: "DELETE" });
  } catch (error) {
    if (error.status !== 404) throw error;
  }
}

async function runOfferFlow() {
  try {
    const path = window.location.pathname;

    if (currentTask.type === "GOAT_OFFER_PLACE" && /\/checkout\/\d+\/success/.test(path)) return await offerPlaced();
    if (currentTask.type === "GOAT_OFFER_PLACE" && path.includes("/checkout")) return await offerCheckout();

    if (path.includes("/login")) {
      return await reportOffer("OFFER_BLOCKED", { errorMessage: "Not logged in on goat.com" });
    }

    if (currentTask.type === "GOAT_OFFER_SWEEP") return await sweepOffers();
    if (currentTask.type === "GOAT_OFFER_REMOVE") return await takeDownOffer();
    return await setOffer();
  } catch (error) {
    console.error("GOAT offer flow failed:", error);

    const offerRemoved = await cleanUpUnplaced();
    await reportOffer(error instanceof OfferBlocked ? "OFFER_BLOCKED" : "OFFER_FAILED", {
      errorMessage: error.message,
      offerRemoved
    });
  }
}

// An offer made for this task that never got past the checkout must not stay.
async function cleanUpUnplaced() {
  const { goatOfferContext } = await chrome.storage.local.get("goatOfferContext");
  if (!goatOfferContext || goatOfferContext.recordId !== currentTask.recordId) return false;
  if (goatOfferContext.submitted) return false;

  try {
    await removeOffer(goatOfferContext.offerId);
    await chrome.storage.local.remove("goatOfferContext");
    return true;
  } catch {
    return false;
  }
}

async function sweepOffers() {
  const active = await activeOffers();
  await pause(500, 1200);
  const orders = await recentOrders(await usdToEurRate(), Math.min(Number(currentTask.orderPages) || 2, 10));

  await reportOffer("OFFER_SWEEP", { active, orders });
}

async function takeDownOffer() {
  const listed = (await activeOffers()).some((offer) => offer.id === currentTask.offerId);
  if (!listed) return reportOffer("OFFER_REMOVE_MISSING");

  if (currentTask.dryRun === true) return reportOffer("OFFER_DRY_RUN");

  await removeOffer(currentTask.offerId);
  await sleep(1000);

  if ((await activeOffers()).some((offer) => offer.id === currentTask.offerId)) {
    throw new Error("GOAT still lists the offer after removing it");
  }

  await reportOffer("OFFER_REMOVED");
}

async function setOffer() {
  const updating = currentTask.type === "GOAT_OFFER_UPDATE";
  const product = await findGoatProduct(currentTask.sku, null);
  if (!product) throw new Error(`No GOAT product for SKU ${currentTask.sku}`);

  const size = resolveSizeForGender(product.gender, currentTask.sizeMap);
  if (!size) throw new Error(`No ${product.gender} size for EU ${currentTask.sizeMap?.euSize}`);

  await pause(500, 1200);
  const rate = await usdToEurRate();
  const offerUsd = offerFromTotal(currentTask.maxTotal, rate);
  if (offerUsd < OFFER_MIN_USD) throw new Error(`Offer of $${offerUsd} is under GOAT's minimum`);

  const askUsd = await askInUsd(product.id, size);

  // A pair is for sale within what we would offer anyway: buy that one.
  if (askUsd !== null && askUsd <= offerUsd) {
    if (currentTask.mayBuyNow) return reportOffer("OFFER_BUY_NOW", { askUsd, offerUsd });
    throw new Error(`For sale at $${askUsd}, buying it was tried already`);
  }

  const active = await activeOffers();
  const ours = active.find((offer) => offer.id === currentTask.offerId);

  if (currentTask.dryRun === true) {
    return reportOffer("OFFER_DRY_RUN", { offerUsd, size, askUsd, rate });
  }

  if (updating) {
    // Not listed any more: it may have been accepted. The sweep finds out.
    if (!ours) return reportOffer("OFFER_REMOVE_MISSING");

    if (ours.usd !== offerUsd) {
      await offerApi(`/web-api/v1/wants/${encodeURIComponent(ours.id)}`, {
        method: "PUT",
        body: { want: { offerAmountCents: offerUsd * 100, offerDuration: 24 * OFFER_DAYS, resetOfferStartTime: 1 } }
      });
      await sleep(1000);

      const now = (await activeOffers()).find((offer) => offer.id === ours.id);
      if (now && now.usd !== offerUsd) throw new Error(`GOAT shows $${now.usd} after changing it to $${offerUsd}`);
    }

    return reportOffer("OFFER_UPDATED", { offerUsd, maxTotal: currentTask.maxTotal });
  }

  if (active.some((offer) => offer.productTemplateId === Number(product.id) && offer.size === size)) {
    throw new Error("There is already an offer on this pair and size that is not from this order");
  }

  const me = await offerApi("/web-api/v1/users/me");
  const userId = me?.user?.id ?? me?.id;
  if (!userId) throw new OfferBlocked("Not logged in on goat.com");

  const want = await offerApi("/web-api/v1/wants", {
    method: "POST",
    body: {
      want: {
        offerAmountCents: offerUsd * 100,
        offerDuration: 24 * OFFER_DAYS,
        productTemplateId: product.id,
        size,
        userId
      }
    }
  });

  const offerId = want?.id ?? want?.want?.id;
  if (!offerId) throw new Error("GOAT gave no offer number");

  await chrome.storage.local.set({
    goatOfferContext: {
      recordId: currentTask.recordId,
      offerId: String(offerId),
      offerUsd,
      size,
      rate,
      maxTotal: currentTask.maxTotal,
      submitted: false
    }
  });

  const noted = await reportOffer("OFFER_CREATED", { offerId: String(offerId), size });
  if (!noted?.ok) throw new Error(`Offer could not be written down: ${noted?.error || "no answer"}`);

  window.location.href = `/checkout?wantId=${encodeURIComponent(offerId)}`;
}

// Dollars under a heading on the checkout; null when it is not shown in dollars.
function checkoutUsd(label) {
  const lines = (document.body.innerText || "").split("\n").map((line) => line.trim()).filter(Boolean);
  const at = lines.findIndex((line) => line.toLowerCase() === label.toLowerCase());
  const match = at >= 0 && String(lines[at + 1] || "").match(/^(?:US)?\$\s*([\d.,]+)$/);

  return match ? Number(match[1].replace(/,/g, "")) : null;
}

function checkoutShowsSize(size) {
  const exact = String(size).replace(".", "\\.");
  return new RegExp(`size:\\s*(?:us|eu)[^\\d\\n]*${exact}(?![\\d.])`, "i").test(document.body.innerText || "");
}

async function offerCheckout() {
  const { goatOfferContext: context } = await chrome.storage.local.get("goatOfferContext");
  if (!context || context.recordId !== currentTask.recordId) throw new Error("Checkout without an offer of this order");
  if (context.submitted) throw new Error("Back on the checkout after placing; waiting for the next check");

  let button = null;
  for (let i = 0; i < 30 && !button; i++) {
    button = getVisibleElements("button").find((el) => normalizeText(el.innerText) === "place offer") || null;
    if (!button) await sleep(1000);
  }
  if (!button) throw new Error("Place Offer button not found");
  await sleep(1500);

  if (!checkoutShowsSize(context.size)) throw new Error(`Checkout does not show US size ${context.size}`);
  if (!verifyAddress(currentTask.merchant?.goatAddress)) {
    throw new Error(`Address on the checkout is not ${currentTask.merchant?.goatAddress || "set"}`);
  }
  if (!selectAndVerifyPayment(currentTask.merchant?.paymentMethod, currentTask.merchant?.creditcardLast4)) {
    throw new Error(`Card ${currentTask.merchant?.creditcardLast4 || "?"} not found on the checkout`);
  }
  await sleep(2500);

  const subtotal = checkoutUsd("Item Subtotal");
  const total = checkoutUsd("Total");

  if (subtotal !== context.offerUsd) throw new Error(`Checkout shows an offer of $${subtotal}, expected $${context.offerUsd}`);
  if (!(total > 0) || total * context.rate > Number(context.maxTotal) + 0.5) {
    throw new Error(`Checkout total $${total} is over the limit of €${context.maxTotal}`);
  }
  if (await stopIfNeeded("offer checkout")) throw new Error("Runner was stopped");

  const orderNumber = new URLSearchParams(window.location.search).get("orderNumber") || "";
  await chrome.storage.local.set({ goatOfferContext: { ...context, submitted: true, orderNumber } });

  button = getVisibleElements("button").find((el) => normalizeText(el.innerText) === "place offer") || button;
  clickElement(button);

  for (let i = 0; i < 40; i++) {
    await sleep(1000);
    if (/\/success/.test(window.location.pathname)) return offerPlaced();
    if (detectGoatPaymentFailurePopup()) {
      await chrome.storage.local.set({ goatOfferContext: { ...context, submitted: false } });
      throw new Error("GOAT could not use the card for this offer");
    }
  }

  throw new Error("No confirmation after Place Offer; the next check shows whether it is live");
}

let offerReported = false;

async function offerPlaced() {
  if (offerReported) return;
  offerReported = true;

  const { goatOfferContext: context } = await chrome.storage.local.get("goatOfferContext");
  if (!context) throw new Error("Offer placed, but its details are gone");

  const number = (window.location.pathname.match(/\/checkout\/(\d+)\/success/) || [])[1] || context.orderNumber || "";

  await reportOffer("OFFER_PLACED", {
    offerUsd: context.offerUsd,
    maxTotal: context.maxTotal,
    goatOrderNumber: number
  });
  await chrome.storage.local.remove("goatOfferContext");
}
