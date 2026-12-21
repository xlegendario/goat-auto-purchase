console.log("GOAT Auto Purchase content script loaded");

let currentTask = null;
let flowStarted = false;

/*
 * Content scripts are injected at document_idle, which can be after the load
 * event has already fired. A plain load listener then never runs and the
 * task is never handled, so run straight away when the page is complete.
 */
if (document.readyState === "complete") {
  onPageReady();
} else {
  window.addEventListener("load", onPageReady, { once: true });
}

// Any goat.com tab used to pick up the running task, so a second tab could buy
// the same pair again. Only the tab the runner opened may work.
async function isRunnerTab() {
  for (let attempt = 0; attempt < 4; attempt++) {
    const answer = await chrome.runtime.sendMessage({ type: "IS_RUNNER_TAB" }).catch(() => null);
    if (answer?.isRunnerTab) return true;
    await sleep(500);
  }
  return false;
}

async function onPageReady() {
  if (!(await isRunnerTab())) return;

  const stored = await chrome.storage.local.get("currentTask");
  currentTask = stored.currentTask || null;

  if (!currentTask) {
    const data = await chrome.storage.local.get([
      "goatSuccessContext",
      "goatPendingCheckout"
    ]);
  
    const recovery = data.goatSuccessContext || data.goatPendingCheckout;
  
    if (
      window.location.pathname.includes("/checkout/") &&
      window.location.pathname.includes("/success") &&
      recovery?.recordId
    ) {
      currentTask = {
        recordId: recovery.recordId,
        sku: recovery.sku || "",
        maxBuyingPrice: recovery.maxBuyingPrice || "",
        dryRun: recovery.dryRun === true
      };
  
      console.log("Recovered GOAT currentTask on success page:", currentTask);
    } else {
      console.log("No GOAT currentTask found");
      return;
    }
  }

  if (flowStarted) return;
  flowStarted = true;

  if (switchToNetherlands()) return;

  setTimeout(() => {
    runGoatFlow().catch((err) => {
      console.error("GOAT flow failed:", err);
      if (isOfferTask(currentTask)) return;

      reportTaskResult("PURCHASE_FAILED", {
        errorMessage: err.message
      });
    });
  }, 2000);
}

/*
 * All limits are in euro with Dutch taxes, and the page is read for that
 * price. On 20-12-2026 GOAT fell back to the United States in dollars and no
 * pair could be bought any more. Region and currency are cookies of GOAT's;
 * without localeOverride every address without /en-nl/ sets them back to the
 * United States. Set all three, as GOAT's own Location Preferences does, and
 * load the page again: at most once in ten minutes, never in a checkout.
 */
const SHOP_COOKIES = { country: "NL", currency: "EUR", localeOverride: "true" };

function switchToNetherlands() {
  if (window.location.pathname.includes("/checkout")) return false;

  const set = document.cookie.split("; ");
  const missing = Object.entries(SHOP_COOKIES).some(([name, value]) => !set.includes(`${name}=${value}`));
  if (!missing || Date.now() - Number(sessionStorage.getItem("lojiqRegionAt")) < 10 * 60 * 1000) return false;

  sessionStorage.setItem("lojiqRegionAt", String(Date.now()));
  for (const [name, value] of Object.entries(SHOP_COOKIES)) {
    document.cookie = `${name}=${value}; path=/; max-age=31536000`;
  }
  window.location.reload();
  return true;
}

async function shouldForceStopRunner() {
  const data = await chrome.storage.local.get(["forceStop"]);
  return data.forceStop === true;
}

async function stopIfNeeded(context = "") {
  const mustStop = await shouldForceStopRunner();

  if (mustStop) {
    console.log(`Force stop triggered${context ? ` during ${context}` : ""}`);
    return true;
  }

  return false;
}

async function runGoatFlow() {
  if (!currentTask) return;

  if (await stopIfNeeded("start")) return;

  if (isOfferTask(currentTask)) {
    await runOfferFlow();
    return;
  }

  console.log("Starting GOAT purchase flow:", currentTask);

  if (currentTask.type === "GOAT_ORDER_SYNC") {
    await handleGoatOrderSyncPage();
    return;
  }

  if (window.location.pathname.includes("/checkout/") && window.location.pathname.includes("/success")) {
    await handleGoatSuccessPage();
    return;
  }

  if (window.location.pathname.includes("/checkout")) {
    await handleCheckoutPage();
    return;
  }

  if (window.location.pathname.includes("/account/preferences")) {
    await handlePreferencesPage();
    return;
  }

  if (window.location.pathname.includes("/product/")) {
    await handleRebuiltProductPage();
    return;
  }

  if (!window.location.pathname.includes("/sneakers/")) {
    await searchGoatProductBySku(currentTask.sku);
    return;
  }

  await handleProductPage();
}

/*
 * GOAT rebuilt goat.com in November 2026. The search overlay, the
 * preferences page and the size slider the old flow clicked through are
 * gone. Finding the product now goes through GOAT's own web API from this
 * tab (search by SKU, then product_templates/{slug}, which carries the sku,
 * so the match is exact); buying goes through the new buy panel, whose
 * parts carry stable data-qa names: buy_bar_item_desktop per size,
 * product_variant_select per price row.
 */
async function searchGoatProductBySku(sku) {
  const storedSlug = slugFromGoatUrl(currentTask.goatUrl);
  let product = null;
  let section = "sneakers";

  try {
    product = await findProductRebuilt(sku, storedSlug);
    section = "product";
  } catch (error) {
    if (!error.siteMissing) {
      await reportTaskResult("PRODUCT_NOT_FOUND", { errorMessage: error.message, boughtSize: "" });
      return;
    }

    product = await findGoatProduct(sku, storedSlug);
  }

  if (!product) {
    await reportTaskResult("PRODUCT_NOT_FOUND", {
      errorMessage: `No exact GOAT product for SKU ${sku}`,
      boughtSize: ""
    });
    return;
  }

  currentTask.goatUrl = `https://www.goat.com/en-nl/${section}/${product.slug}`;
  currentTask.useGoatSearchFallback = false;

  await chrome.storage.local.set({ currentTask });

  window.location.href = currentTask.goatUrl;
}

/*
 * The rebuilt goat.com (/product/ pages). GOAT serves it next to the older
 * site; the runner's browser gets this one. Its buy panel lists every size
 * at once as real buttons (data-qa size-variant-row-container), and in the
 * Buy New tab a click on a size goes straight to checkout - that click is
 * this flow's "Select". So everything is checked before it: the page is
 * this SKU, the price is within the maximum, and the button shows GOAT's
 * ask for exactly this size.
 */
async function handleRebuiltProductPage() {
  await waitForPageReady();

  if (await stopIfNeeded("product page")) return;

  const parts = document.title.split("|").map((part) => part.trim());

  if (parts.length < 3 || !skusMatchLoosely(currentTask.sku, parts[1])) {
    console.warn("GOAT page is not this SKU, searching instead:", document.title);
    await searchGoatProductBySku(currentTask.sku);
    return;
  }

  const slug = window.location.pathname.split("/product/")[1]?.split(/[/?#]/)[0] || "";
  const gender = genderFromTitle(parts[2], parts[0]);
  const targetSize = resolveSizeForGender(gender, currentTask.sizeMap);

  if (targetSize === null) {
    await reportTaskResult("SIZE_NOT_FOUND", {
      errorMessage: `No US size for GOAT gender "${gender}" in the size map`,
      boughtSize: ""
    });
    return;
  }

  const apiAsk = await rebuiltAskForSize(slug, targetSize);

  if (!Number.isFinite(apiAsk)) {
    await reportTaskResult("NO_VALID_PRICE", {
      errorMessage: `No new GOAT ask for US ${targetSize} (${slug})`,
      boughtSize: String(targetSize)
    });
    return;
  }

  const estimatedTotal = apiAsk + 15;

  if (estimatedTotal > Number(currentTask.maxBuyingPrice)) {
    await reportTaskResult("NO_VALID_PRICE", {
      errorMessage: `Best Price ${apiAsk} + shipping 15 = ${estimatedTotal} exceeds max ${currentTask.maxBuyingPrice}`,
      finalPrice: estimatedTotal,
      boughtSize: String(targetSize)
    });
    return;
  }

  const cell = await openRebuiltSizeCell(targetSize);

  if (!cell) {
    await reportTaskResult("SIZE_NOT_FOUND", {
      errorMessage: `US ${targetSize} not found in the GOAT buy panel (${slug})`,
      boughtSize: String(targetSize)
    });
    return;
  }

  // The button shows the price in whole euros; it must be this size's ask.
  const shown = extractFirstEuroPrice(cell.innerText);

  if (!Number.isFinite(shown) || Math.abs(shown - apiAsk) >= 1) {
    await reportTaskResult("SIZE_NOT_FOUND", {
      errorMessage: `US ${targetSize} shows ${shown}, GOAT ask is ${apiAsk}; not buying`,
      boughtSize: String(targetSize)
    });
    return;
  }

  if (await stopIfNeeded("before select")) return;

  await chrome.storage.local.set({
    goatPendingCheckout: {
      recordId: currentTask.recordId,
      sku: currentTask.sku,
      productName: parts[0].replace(/^Buy\s+/i, ""),
      boughtSize: String(targetSize),
      maxBuyingPrice: currentTask.maxBuyingPrice,
      dryRun: currentTask.dryRun === true
    }
  });

  cell.click();

  await sleep(4000);
}

/*
 * Opens the size panel from the buy bar and makes sure the Buy New tab is
 * active, then returns the button for exactly this size, or null.
 */
async function openRebuiltSizeCell(targetSize) {
  for (let i = 0; i < 10; i++) {
    const cells = Array.from(document.querySelectorAll("[data-qa='size-variant-row-container']")).filter(isVisible);

    if (cells.length) {
      const newTab = document.querySelector("[data-qa='buy-bar-tab-new']");

      if (newTab && newTab.getAttribute("aria-pressed") !== "true") {
        newTab.click();
        await sleep(800);
        continue;
      }

      return (
        cells.find((cell) => {
          const match = String(cell.innerText || "").trim().match(/^(\d+(?:\.\d+)?)/);
          return match && Number(match[1]) === targetSize;
        }) || null
      );
    }

    const opener = document.querySelector(
      "[data-qa='buy-bar-lowest-prices-size'], [data-testid='buy-bar-lowest-prices-size']"
    );
    const button = opener?.closest("button") || opener?.querySelector("button") || opener;

    if (button) button.click();

    await sleep(1000);
  }

  return null;
}

async function rebuiltAskForSize(slug, targetSize) {
  const buyBar = await goatApi(
    `/api-web/buy-bar/v2?productTemplateId=${encodeURIComponent(slug)}&countryCode=NL&currency=EUR`
  ).catch(() => null);

  const row = (buyBar?.sizeOptions || []).find(
    (option) =>
      Number(option?.sizeOption?.value) === targetSize &&
      option.shoeCondition === "new_no_defects" &&
      option.boxCondition === "good_condition"
  );

  const prices = (row?.shippingOptions?.shipToVerify || [])
    .map((option) => Number(option?.amount))
    .filter((amount) => Number.isFinite(amount) && amount > 0);

  return prices.length ? Math.min(...prices) / 100 : NaN;
}

/*
 * Search, then confirm each candidate on its own page: the rebuilt site's
 * title reads "Buy <name> | DD1503-101 | Women's | GOAT". An unknown SKU
 * still returns a page of other shoes, so search alone is not enough.
 */
async function findProductRebuilt(sku, storedSlug) {
  const candidates = storedSlug ? [storedSlug] : [];

  const res = await fetch("/api/v2/consumer-search/search-suggestions", {
    method: "POST",
    credentials: "include",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({
      salesChannel: 1,
      queryString: sku,
      pageLimit: 10,
      productLimit: 10,
      recordTypes: [1, 4],
      queries: []
    })
  });

  if (!res.ok) {
    const error = new Error(`GOAT search answered ${res.status}`);
    error.siteMissing = [400, 404, 405, 410, 415].includes(res.status);
    throw error;
  }

  const search = await res.json();
  const wanted = compactSku(sku);

  (search?.productItems || [])
    .map((item) => item.slug)
    .filter(Boolean)
    .sort((a, b) => Number(compactSku(b).includes(wanted)) - Number(compactSku(a).includes(wanted)))
    .forEach((slug) => {
      if (!candidates.includes(slug)) candidates.push(slug);
    });

  const checked = [];

  for (const slug of candidates.slice(0, 5)) {
    const page = await fetch(`/en-nl/product/${encodeURIComponent(slug)}`, { credentials: "include" });

    if (!page.ok) {
      checked.push(`${slug}: page ${page.status}`);
      continue;
    }

    const title = decodeEntities(((await page.text()).match(/<title>([^<]*)<\/title>/) || [])[1] || "");
    const parts = title.split("|").map((part) => part.trim());

    if (parts.length < 3 || !skusMatchLoosely(sku, parts[1])) {
      checked.push(`${slug}: ${parts[1] || "no sku in title"}`);
      continue;
    }

    return { slug, title: parts[0], gender: genderFromTitle(parts[2], parts[0]) };
  }

  const error = new Error(`No exact GOAT product for SKU ${sku} (${checked.slice(0, 3).join("; ")})`);

  // The older site answers the search but has no /product/ pages at all.
  if (checked.length && checked.every((line) => line.endsWith("page 404"))) error.siteMissing = true;

  throw error;
}

function genderFromTitle(category, name) {
  const cat = String(category || "").toLowerCase();
  const title = String(name || "").toLowerCase();

  if (cat.startsWith("women")) return "women";
  if (cat.startsWith("men")) return "men";

  if (cat.includes("kid") || cat.includes("youth") || cat.includes("infant") || cat.includes("toddler")) {
    if (/\b(td|infant|toddler|crib)\b/.test(title)) return "toddler";
    if (/\b(ps|preschool|little kids?)\b/.test(title)) return "preschool";
    return "youth";
  }

  return "men";
}

function decodeEntities(text) {
  const area = document.createElement("textarea");
  area.innerHTML = text;
  return area.value;
}

async function handleProductPage() {
  await waitForPageReady();

  if (await stopIfNeeded("product page")) return;

  // The slug may come from SKU Master or an old Retailed lookup; check that
  // the page is really this SKU before anything is bought.
  const pageSlug = slugFromGoatUrl(window.location.pathname);
  const product = await findGoatProduct(currentTask.sku, pageSlug, { onlyStored: true });

  if (!product) {
    console.warn("GOAT page is not this SKU, searching instead:", pageSlug);
    await searchGoatProductBySku(currentTask.sku);
    return;
  }

  const targetSize = resolveSizeForGender(product.gender, currentTask.sizeMap);

  if (targetSize === null) {
    await reportTaskResult("SIZE_NOT_FOUND", {
      errorMessage: `No US size for GOAT gender "${product.gender}" in the size map`,
      boughtSize: ""
    });
    return;
  }

  const panel = await openBuyPanel();

  if (!panel) {
    await reportTaskResult("SIZE_NOT_FOUND", {
      errorMessage: "GOAT buy panel not found",
      boughtSize: String(targetSize)
    });
    return;
  }

  // The panel shows no selected state that can be read, so the size is
  // confirmed by price: the Best Price row must carry GOAT's ask for exactly
  // this size. A click that landed on a neighbouring size shows that size's
  // price; then try again, and never buy on a mismatch.
  const apiAsk = await askForSize(product.id, targetSize);

  if (!Number.isFinite(apiAsk)) {
    await reportTaskResult("NO_VALID_PRICE", {
      errorMessage: `No new GOAT ask for US ${targetSize} (${product.slug})`,
      boughtSize: String(targetSize)
    });
    return;
  }

  let bestPrice = null;
  let lastSeen = null;

  for (let attempt = 0; attempt < 3 && !bestPrice; attempt++) {
    const selected = await selectSizeInBuyPanel(panel, targetSize);
    if (!selected) continue;

    const row = await waitForBestPriceRow();
    lastSeen = row?.price ?? null;

    if (row && Math.abs(row.price - apiAsk) <= 0.01) bestPrice = row;
  }

  if (!bestPrice) {
    await reportTaskResult("SIZE_NOT_FOUND", {
      errorMessage: `Could not select US ${targetSize}: page shows ${lastSeen}, GOAT ask is ${apiAsk}`,
      boughtSize: String(targetSize)
    });
    return;
  }

  const estimatedTotal = bestPrice.price + 15;

  if (estimatedTotal > Number(currentTask.maxBuyingPrice)) {
    await reportTaskResult("NO_VALID_PRICE", {
      errorMessage: `Best Price ${bestPrice.price} + shipping 15 = ${estimatedTotal} exceeds max ${currentTask.maxBuyingPrice}`,
      finalPrice: estimatedTotal,
      boughtSize: String(targetSize)
    });
    return;
  }

  if (await stopIfNeeded("before select")) return;

  await chrome.storage.local.set({
    goatPendingCheckout: {
      recordId: currentTask.recordId,
      sku: currentTask.sku,
      productName: product.title || "",
      boughtSize: String(targetSize),
      maxBuyingPrice: currentTask.maxBuyingPrice,
      dryRun: currentTask.dryRun === true
    }
  });

  bestPrice.selectButton.scrollIntoView({ block: "center" });
  await sleep(400);
  clickOnce(bestPrice.selectButton);

  await sleep(4000);
}

async function findGoatProduct(sku, storedSlug, { onlyStored = false } = {}) {
  const candidates = [];

  if (storedSlug) candidates.push(storedSlug);

  if (!onlyStored) {
    const search = await goatApi(
      `/web-api/consumer-search/get-product-search-results?salesChannelId=1&queryString=${encodeURIComponent(sku)}&sortType=1&pageLimit=12&pageNumber=1`
    ).catch(() => null);

    const wanted = compactSku(sku);

    (search?.data?.productsList || [])
      .map((hit) => hit.slug)
      .filter(Boolean)
      .sort((a, b) => Number(compactSku(b).includes(wanted)) - Number(compactSku(a).includes(wanted)))
      .forEach((slug) => {
        if (!candidates.includes(slug)) candidates.push(slug);
      });
  }

  for (const slug of candidates.slice(0, 6)) {
    const template = await goatApi(`/web-api/v1/product_templates/${encodeURIComponent(slug)}`).catch(() => null);

    if (!template?.id || !skusMatchLoosely(sku, template.sku)) continue;

    return {
      id: template.id,
      slug: template.slug || slug,
      title: template.name || "",
      gender: String(template.singleGender || (template.gender || [])[0] || "men").toLowerCase()
    };
  }

  return null;
}

function resolveSizeForGender(gender, sizeMap) {
  if (!sizeMap) return null;

  let raw;

  if (gender.includes("women")) raw = sizeMap.usWomensSize;
  else if (gender.includes("youth")) raw = sizeMap.usGsSize;
  else if (gender.includes("infant") || gender.includes("toddler")) raw = sizeMap.usTdSize || sizeMap.usPsSize;
  else if (gender.includes("pre") || gender.includes("child")) raw = sizeMap.usPsSize || sizeMap.usTdSize;
  else raw = sizeMap.usSize;

  const match = String(raw ?? "").replace(",", ".").match(/\d+(\.\d+)?/);

  return match ? Number(match[0]) : null;
}

async function openBuyPanel() {
  for (let i = 0; i < 10; i++) {
    const panel = document.querySelector("[data-qa='buy_bar_desktop']");

    if (panel && panel.querySelector("[data-qa='buy_bar_item_desktop']")) return panel;

    // A facts or fit window can cover the panel.
    const closeWindow = document.querySelector("[data-qa='window_close_button']");
    if (closeWindow && isVisible(closeWindow)) clickElementAtCenter(closeWindow);

    const opener = document.querySelector("[data-qa='open_size_preferences']");
    if (opener && isVisible(opener)) clickElementAtCenter(opener);

    await sleep(800);
  }

  return null;
}

/*
 * The size row is a looping Swiper carousel: each size exists twice and
 * most of them sit outside the panel, moved by a CSS transform, so
 * scrollIntoView does nothing. Step with the panel's own right arrow until
 * the size is inside the panel, then click it there. A plain
 * element.click() is ignored by the new site; a pointer sequence is not.
 */
async function selectSizeInBuyPanel(panel, targetSize) {
  const label = String(targetSize);
  const inPanel = (el) => {
    const r = el.getBoundingClientRect();
    const p = panel.getBoundingClientRect();
    return r.width > 0 && r.left >= p.left && r.right <= p.right;
  };

  for (let i = 0; i < 15; i++) {
    const items = Array.from(panel.querySelectorAll(`[data-qa="buy_bar_size_${label}"]`))
      .map((el) => el.closest("[data-qa='buy_bar_item_desktop']"))
      .filter(Boolean);

    if (!items.length) return false;

    const item = items.find(inPanel);

    if (item && (await settled(item))) {
      clickOnce(item);
      await sleep(1500);
      return true;
    }

    if (item) continue;

    const next = Array.from(panel.querySelectorAll("[data-qa='arrow_button']")).find((button) =>
      /right/i.test(button.getAttribute("aria-label") || "")
    );

    if (!next) return false;

    clickOnce(next);
    // Swiper picks the size from the slide under the click; while it is
    // still sliding that is the neighbour. Let the transition finish.
    await sleep(1200);
  }

  return false;
}

async function settled(el) {
  for (let i = 0; i < 3; i++) {
    const before = el.getBoundingClientRect().left;
    await sleep(500);
    if (Math.abs(el.getBoundingClientRect().left - before) >= 1) return false;
  }

  return true;
}

async function waitForBestPriceRow() {
  for (let i = 0; i < 10; i++) {
    for (const button of document.querySelectorAll("[data-qa='product_variant_select']")) {
      if (!isVisible(button)) continue;

      let row = button;
      for (let j = 0; j < 5 && row && !/€\s*\d/.test(row.innerText || ""); j++) row = row.parentElement;

      const text = normalizeText(row?.innerText || "");

      // "Under Retail" replaces "Best Price" when the ask is below retail.
      if (!text.includes("best price") && !text.includes("under retail")) continue;

      const price = extractFirstEuroPrice(row.innerText);

      if (Number.isFinite(price)) return { price, row, selectButton: button };
    }

    await sleep(500);
  }

  return null;
}

/*
 * One pointer sequence on the element itself, and nothing more. Not
 * elementFromPoint: in a carousel that is still sliding, the point already
 * belongs to the neighbouring size. And not clickAtPoint, which also calls
 * el.click() afterwards - on Select that would be a second click.
 */
function clickOnce(el) {
  const rect = el.getBoundingClientRect();
  const x = rect.left + rect.width / 2;
  const y = rect.top + rect.height / 2;
  const target = el.firstElementChild || el;

  for (const type of ["pointerdown", "mousedown", "pointerup", "mouseup", "click"]) {
    const EventClass = type.startsWith("pointer") ? PointerEvent : MouseEvent;

    target.dispatchEvent(new EventClass(type, {
      bubbles: true,
      cancelable: true,
      composed: true,
      clientX: x,
      clientY: y,
      pointerId: 1,
      pointerType: "mouse",
      isPrimary: true,
      view: window
    }));
  }
}

async function askForSize(productId, targetSize) {
  const asks = await goatApi(
    `/web-api/v1/product_variants/buy_bar_data?productTemplateId=${encodeURIComponent(productId)}&countryCode=NL`
  ).catch(() => []);

  const ask = (Array.isArray(asks) ? asks : []).find(
    (row) =>
      Number(row?.sizeOption?.value) === targetSize &&
      row.shoeCondition === "new_no_defects" &&
      row.boxCondition === "good_condition"
  );

  const cents = Number(ask?.lowestPriceCents?.amount);
  return Number.isFinite(cents) ? cents / 100 : NaN;
}

async function goatApi(path) {
  const res = await fetch(path, { credentials: "include", headers: { Accept: "application/json" } });

  if (!res.ok) throw new Error(`GOAT ${path.split("?")[0]} answered ${res.status}`);

  return res.json();
}

function slugFromGoatUrl(url) {
  const match = String(url || "").match(/\/(?:sneakers|product)\/([^/?#]+)/);
  return match ? match[1] : null;
}

function compactSku(value) {
  return String(value || "").toUpperCase().replace(/[\s\-._]/g, "");
}

function skusMatchLoosely(a, b) {
  const parts = (value) =>
    String(value || "")
      .split("/")
      .map(compactSku)
      .filter(Boolean);

  const right = new Set(parts(b));
  return parts(a).some((part) => right.has(part));
}

async function handlePreferencesPage() {
  await waitForPageReady();

  if (await stopIfNeeded("preferences page")) return;

  const prefData = await chrome.storage.local.get(["goatResolvedPreference"]);
  const resolved = prefData.goatResolvedPreference;

  if (!resolved?.category || !resolved?.targetSize) {
    window.location.href = currentTask.goatUrl;
    return;
  }

  console.log("Setting GOAT account preferences:", resolved);

  const categoryOk = clickPreferencePageOption(
    resolved.category,
    "what category do you shop for most often"
  );

  await sleep(700);

  const usOk = clickPreferencePageOption(
    "US",
    "what size chart do you prefer"
  );

  await sleep(700);

  const sizeOk = clickPreferencePageOption(
    resolved.targetSize,
    "which size fits you best"
  );

  await sleep(700);

  if (!categoryOk || !usOk || !sizeOk) {
    await reportTaskResult("SIZE_NOT_FOUND", {
      errorMessage: `Could not set preferences. category=${categoryOk}, US=${usOk}, size=${sizeOk}`,
      boughtSize: resolved.targetSize
    });
    return;
  }

  const saveButton = findPreferenceSaveButton();

  if (!saveButton) {
    await reportTaskResult("PURCHASE_FAILED", {
      errorMessage: "SAVE button not found on GOAT preferences page",
      boughtSize: resolved.targetSize
    });
    return;
  }

  clickElement(saveButton);

  await chrome.storage.local.set({
    goatBuyReady: true,
    goatResolvedPreference: {
      sizeType: resolved.sizeType,
      category: resolved.category,
      targetSize: resolved.targetSize
    }
  });

  await sleep(2500);

  window.location.href = currentTask.goatUrl;
}

function findPreferenceSaveButton() {
  const candidates = getVisibleElements("button, [role='button'], div, span")
    .filter((el) => normalizeText(el.innerText) === "save")
    .sort((a, b) => {
      const ar = a.getBoundingClientRect();
      const br = b.getBoundingClientRect();
      return (ar.width * ar.height) - (br.width * br.height);
    });

  return candidates[0] || null;
}

function clickPreferencePageOption(value, headingText) {
  const section = findPreferenceSection(headingText);

  if (!section) {
    console.log("Preference section not found:", headingText);
    return false;
  }

  const targetText = normalizeText(value);
  const targetSize = normalizeSize(value);

  const candidates = Array.from(section.querySelectorAll("button, label, div, span"))
    .filter(isVisible)
    .map((el) => {
      const rect = el.getBoundingClientRect();

      return {
        el,
        text: normalizeText(el.innerText),
        size: normalizeSize(el.innerText),
        area: rect.width * rect.height
      };
    })
    .filter((item) => {
      if (targetSize) return item.size === targetSize && item.area < 5000;
      return item.text === targetText && item.area < 5000;
    })
    .sort((a, b) => a.area - b.area);

  if (!candidates.length) {
    console.log("Preference option not found:", { value, headingText });
    return false;
  }

  console.log("Clicking preference option:", {
    value,
    headingText,
    text: candidates[0].el.innerText
  });

  clickElementAtCenter(candidates[0].el);
  return true;
}

function findPreferenceSection(headingText) {
  const target = normalizeText(headingText);

  const headings = getVisibleElements("div, p, span, h1, h2, h3, h4")
    .filter((el) => normalizeText(el.innerText).includes(target))
    .sort((a, b) => {
      const ar = a.getBoundingClientRect();
      const br = b.getBoundingClientRect();
      return ar.top - br.top;
    });

  const heading = headings[0];
  if (!heading) return null;

  let el = heading;

  for (let i = 0; i < 6; i++) {
    if (!el?.parentElement) break;

    const text = normalizeText(el.parentElement.innerText);

    if (
      text.includes(target) &&
      (
        text.includes("men") ||
        text.includes("women") ||
        text.includes("us") ||
        /\b\d+(\.5)?\b/.test(text)
      )
    ) {
      return el.parentElement;
    }

    el = el.parentElement;
  }

  return heading.parentElement;
}

function sizeTypeToCategory(sizeType) {
  if (sizeType === "US Women's Size") return "Women";
  if (sizeType === "US Youth Size") return "Youth";
  if (sizeType === "US Infant Size") return "Infant";
  if (sizeType === "US Men's Size") return "Men";
  return null;
}

async function waitForGoatSuccessOrderNumber() {
  for (let i = 0; i < 20; i++) {
    const orderNumber = extractGoatOrderNumberFromSuccessPage();

    if (orderNumber) {
      return orderNumber;
    }

    await sleep(500);
  }

  return "";
}

function extractGoatOrderNumberFromSuccessPage() {
  const pathMatch = window.location.pathname.match(/\/checkout\/(\d+)\/success/i);
  if (pathMatch?.[1]) return pathMatch[1];

  const queryOrderNumber = new URLSearchParams(window.location.search).get("orderNumber");
  if (queryOrderNumber) return queryOrderNumber;

  const referrerMatch = String(document.referrer || "").match(/[?&]orderNumber=(\d+)/i);
  if (referrerMatch?.[1]) return referrerMatch[1];

  const text = document.body.innerText || "";
  const textMatch = text.match(/Order\s*#\s*(\d{6,})/i);
  if (textMatch?.[1]) return textMatch[1];

  return "";
}

async function handleGoatSuccessPage() {
  await waitForPageReady();

  const successData = await chrome.storage.local.get([
    "goatSuccessContext",
    "goatCheckoutFinalPrice"
  ]);
  
  const successContext = successData.goatSuccessContext || {};
  
  const boughtSize = successContext.boughtSize || "";
  const finalPrice = Number(
    successContext.finalPrice || successData.goatCheckoutFinalPrice || 0
  );
  
  const orderNumber = await waitForGoatSuccessOrderNumber();

  if (!orderNumber) {
    console.warn("GOAT success page reached but order number not found", {
      url: window.location.href,
      pathname: window.location.pathname,
      search: window.location.search,
      referrer: document.referrer,
      bodyText: String(document.body.innerText || "").slice(0, 500)
    });
  
    await reportTaskResult("PURCHASE_FAILED", {
      finalPrice,
      boughtSize,
      errorMessage: "GOAT success page reached, but GOAT order number not found"
    });
    return;
  }

  await reportTaskResult("PURCHASED", {
    finalPrice,
    boughtSize,
    goatOrderNumber: orderNumber,
    purchasedAt: new Date().toISOString(),
    errorMessage: ""
  });
}

function extractGoatOrderNumber() {
  const text = document.body.innerText || "";

  const match = text.match(/Order\s*#\s*(\d+)/i);
  if (match?.[1]) return match[1];

  const urlMatch = window.location.pathname.match(/checkout\/(\d+)\/success/i);
  if (urlMatch?.[1]) return urlMatch[1];

  return null;
}

async function handleGoatOrderSyncPage() {
  await waitForPageReady();

  if (await stopIfNeeded("goat order sync")) return;

  const orderNumber = String(currentTask.goatOrderNumber || "").trim();

  if (!orderNumber) {
    await reportTaskResult("ORDER_SYNC_FAILED", {
      errorMessage: "Missing GOAT Order Number"
    });
    return;
  }

  const orderUrl = `https://www.goat.com/account/orders/${orderNumber}`;

  if (!window.location.pathname.includes(`/account/orders/${orderNumber}`)) {
    window.location.href = orderUrl;
    return;
  }

  await sleep(2000);

  const tracking = extractGoatTrackingFromOrderPage();
  const orderStatus = extractGoatOrderStatusFromOrderPage();

  console.log("GOAT tracking extracted:", tracking);
  console.log("GOAT order status extracted:", orderStatus);

  if (!tracking.trackingNumber || !tracking.trackingUrl) {
    await reportTaskResult("ORDER_NOT_READY", {
      goatOrderNumber: orderNumber,
      goatOrderStatus: orderStatus,
      errorMessage: ""
    });

    return;
  }

  await reportTaskResult("ORDER_SYNC", {
    goatOrderNumber: orderNumber,
    goatTrackingNumber: tracking.trackingNumber,
    goatTrackingUrl: tracking.trackingUrl,
    goatOrderStatus: orderStatus,
    errorMessage: ""
  });
}

function extractGoatTrackingFromOrderPage() {
  const visible = getVisibleElements("div, span, p, a");

  const trackingLabel = visible.find((el) => {
    return normalizeText(el.innerText) === "tracking";
  });

  if (!trackingLabel) {
    return { trackingNumber: "", trackingUrl: "" };
  }

  const labelRect = trackingLabel.getBoundingClientRect();

  const candidates = visible
    .map((el) => {
      const rect = el.getBoundingClientRect();
      const text = String(el.innerText || "").trim().replace(/\s+/g, "");
      const anchor = el.closest("a");
      const href = anchor?.href || "";

      return { el, rect, text, href };
    })
    .filter((item) => {
      return (
        looksLikeTrackingNumber(item.text) &&
        item.rect.top > labelRect.top - 20 &&
        item.rect.top < labelRect.top + 45 &&
        item.rect.left > labelRect.left + 50
      );
    })
    .sort((a, b) => {
      const topDiff = Math.abs(a.rect.top - labelRect.top) - Math.abs(b.rect.top - labelRect.top);
      if (topDiff !== 0) return topDiff;
      return a.rect.left - b.rect.left;
    });

  if (!candidates.length) {
    return { trackingNumber: "", trackingUrl: "" };
  }

  const best = candidates[0];

  let trackingUrl = best.href;

  if (!isValidTrackingUrl(trackingUrl)) {
    const matchingAnchor = getVisibleElements("a").find((a) => {
      const text = String(a.innerText || "").trim().replace(/\s+/g, "");
      return text === best.text && isValidTrackingUrl(a.href);
    });

    trackingUrl = matchingAnchor?.href || "";
  }

  return {
    trackingNumber: best.text,
    trackingUrl
  };
}

function extractGoatOrderStatusFromOrderPage() {
  const lines = (document.body.innerText || "")
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);

  const statusIndex = lines.findIndex((line) => {
    return normalizeText(line) === "status";
  });

  if (statusIndex === -1) return "";

  return lines[statusIndex + 1] || "";
}

function looksLikeTrackingNumber(value) {
  const text = String(value || "").trim();

  return (
    /^[A-Z0-9]{8,40}$/i.test(text) ||
    /^\d{10,40}$/.test(text) ||
    /^1Z[A-Z0-9]{10,30}$/i.test(text)
  );
}

function isValidTrackingUrl(url) {
  const value = String(url || "").trim();

  if (!value.startsWith("http")) return false;

  const lower = value.toLowerCase();

  if (lower.includes("goat.com/editorial")) return false;
  if (lower.includes("goat.com/account")) return false;
  if (lower.includes("goat.com/sneakers")) return false;
  if (lower.includes("goat.com/wants")) return false;
  if (lower.includes("goat.com/offers")) return false;
  if (lower === "https://www.goat.com/" || lower === "https://goat.com/") return false;

  return true;
}

function detectGoatPaymentFailurePopup() {
  const text = normalizeText(document.body.innerText || "");

  return (
    text.includes("insufficient funds") ||
    text.includes("payment could not be processed") ||
    text.includes("there was a problem processing your payment") ||
    text.includes("please try again")
  );
}

async function handleCheckoutPage() {
  await waitForPageReady();

  if (await stopIfNeeded("checkout page")) return;

  const pending = await getPendingCheckout();

  const boughtSize = pending?.boughtSize || "";
  const maxBuyingPrice = Number(currentTask.maxBuyingPrice);

  const pageText = document.body.innerText || "";
  const normalizedPageText = normalizeText(pageText);

  const productOk = verifyCheckoutProduct(normalizedPageText);
  if (!productOk) {
    await reportTaskResult("PURCHASE_FAILED", {
      errorMessage: `Product mismatch on checkout. Expected SKU/product: ${currentTask.sku}`,
      boughtSize
    });
    return;
  }

  const sizeOk = verifyCheckoutSize(pageText, boughtSize);
  if (!sizeOk) {
    await reportTaskResult("SIZE_NOT_FOUND", {
      errorMessage: `Checkout size mismatch. Expected bought size ${boughtSize}`,
      boughtSize
    });
    return;
  }

  const addressOk = verifyAddress(currentTask.merchant?.goatAddress);
  if (!addressOk) {
    await reportTaskResult("ADDRESS_MISMATCH", {
      errorMessage: `GOAT address mismatch. Expected: ${currentTask.merchant?.goatAddress || ""}`,
      boughtSize
    });
    return;
  }

  const paymentOk = selectAndVerifyPayment(
    currentTask.merchant?.paymentMethod,
    currentTask.merchant?.creditcardLast4
  );

  if (!paymentOk) {
    await reportTaskResult("PAYMENT_MISMATCH", {
      errorMessage: `GOAT payment mismatch. Expected ${currentTask.merchant?.paymentMethod || ""} ${currentTask.merchant?.creditcardLast4 || ""}`,
      boughtSize
    });
    return;
  }

  await waitAfterPaymentClick(currentTask.merchant?.creditcardLast4);

  const finalPrice = extractCheckoutTotal();

  if (!Number.isFinite(finalPrice) || finalPrice < MIN_PLAUSIBLE_PRICE) {
    await reportTaskResult("PURCHASE_FAILED", {
      errorMessage: Number.isFinite(finalPrice)
        ? `GOAT checkout total read as ${finalPrice}, which cannot be right; not buying`
        : "Could not extract GOAT checkout total",
      boughtSize
    });
    return;
  }

  if (finalPrice > maxBuyingPrice) {
    await reportTaskResult("NO_VALID_PRICE", {
      errorMessage: `Checkout total ${finalPrice} exceeds max ${maxBuyingPrice}`,
      finalPrice,
      boughtSize
    });
    return;
  }

  const placeOrderButton = findButtonByText("securely place order");

  if (!placeOrderButton) {
    await reportTaskResult("PURCHASE_FAILED", {
      errorMessage: "Securely Place Order button not found",
      finalPrice,
      boughtSize
    });
    return;
  }

  if (currentTask.dryRun === true) {
    console.log("DRY_RUN enabled. Not clicking Securely Place Order.");

    await reportTaskResult("DRY_RUN", {
      finalPrice,
      boughtSize,
      errorMessage: "DRY_RUN: checkout validated, order not actually placed"
    });

    return;
  }

  await chrome.storage.local.set({
    goatCheckoutFinalPrice: finalPrice,
    goatSuccessContext: {
      recordId: currentTask.recordId,
      sku: currentTask.sku,
      boughtSize,
      finalPrice,
      maxBuyingPrice: currentTask.maxBuyingPrice,
      dryRun: currentTask.dryRun === true
    }
  });
  
  await chrome.storage.local.set({
    goatCheckoutFinalPrice: finalPrice,
    goatSuccessContext: {
      recordId: currentTask.recordId,
      sku: currentTask.sku,
      boughtSize,
      finalPrice,
      maxBuyingPrice: currentTask.maxBuyingPrice,
      dryRun: currentTask.dryRun === true
    }
  });
  
  clickElement(placeOrderButton);
  
  for (let i = 0; i < 20; i++) {
    await sleep(1000);
  
    if (detectGoatPaymentFailurePopup()) {
      await reportTaskResult("PAYMENT_MISMATCH", {
        finalPrice,
        boughtSize,
        errorMessage: "GOAT payment failed: insufficient funds / payment could not be processed"
      });
      return;
    }
  
    if (window.location.pathname.includes("/success")) {
      return;
    }
  }
  
  await reportTaskResult("PURCHASE_FAILED", {
    finalPrice,
    boughtSize,
    errorMessage: "Clicked Securely Place Order but did not reach GOAT success page"
  });
  return;
}

async function getPendingCheckout() {
  const data = await chrome.storage.local.get(["goatPendingCheckout"]);
  return data.goatPendingCheckout || null;
}

async function waitForPageReady(attempt = 0) {
  if (attempt > 30) return;

  if (document.body && document.body.innerText.length > 100) {
    return;
  }

  await sleep(1000);
  return waitForPageReady(attempt + 1);
}

async function verifyProductOrFail() {
  const expectedSku = normalizeText(currentTask.sku);
  const bodyText = normalizeText(document.body.innerText || "");

  if (bodyText.includes(expectedSku)) {
    return true;
  }

  console.warn("SKU not visible on GOAT page. Continuing with slug/product title validation only.");
  return true;
}

function getProductName() {
  const candidates = Array.from(document.querySelectorAll("h1, h2, div, span"))
    .map((el) => String(el.innerText || "").trim())
    .filter((text) => text.length > 5 && text.length < 120);

  return candidates[0] || "";
}

async function detectGoatSizeType() {
  console.log("Detecting GOAT size type...");

  const opened = await openSizePanel();

  if (!opened) {
    throw new Error("Could not open GOAT size panel");
  }

  const label = findSizePreferenceLabel();

  if (!label) {
    throw new Error("Could not find GOAT size preference label");
  }

  const fullText = normalizeText(label.innerText || label.textContent);

  const primaryText = fullText.includes("/")
    ? fullText.split("/")[0].trim()
    : fullText;

  console.log("Detected GOAT size label:", {
    fullText,
    primaryText
  });

  if (primaryText.includes("women")) return "US Women's Size";
  if (primaryText.includes("youth")) return "US Youth Size";
  if (primaryText.includes("infant")) return "US Infant Size";
  if (primaryText.includes("men")) return "US Men's Size";

  throw new Error(`Could not detect GOAT size type from label: ${label.innerText}`);
}

function resolveTargetSize(sizeType, sizeMap) {
  if (!sizeMap) return null;

  if (sizeType === "US Women's Size") {
    return cleanSize(sizeMap.usWomensSize);
  }

  if (sizeType === "US Youth Size") {
    return cleanSize(sizeMap.usGsSize);
  }

  if (sizeType === "US Infant Size") {
    return cleanSize(sizeMap.usPsSize || sizeMap.usTdSize);
  }

  return cleanSize(sizeMap.usSize);
}

function clickAtPoint(x, y) {
  const el = document.elementFromPoint(x, y) || document.body;

  console.log("ClickAtPoint target:", {
    tag: el.tagName,
    text: String(el.innerText || "").slice(0, 80),
    x,
    y
  });

  for (const type of ["pointerdown", "mousedown", "pointerup", "mouseup", "click"]) {
    const EventClass = type.startsWith("pointer") ? PointerEvent : MouseEvent;

    el.dispatchEvent(new EventClass(type, {
      bubbles: true,
      cancelable: true,
      composed: true,
      clientX: x,
      clientY: y,
      pointerId: 1,
      pointerType: "mouse",
      isPrimary: true,
      view: window
    }));
  }

  if (typeof el.click === "function") {
    el.click();
  }
}

function isVisible(el) {
  const rect = el.getBoundingClientRect();
  const style = window.getComputedStyle(el);

  return (
    style.visibility !== "hidden" &&
    style.display !== "none" &&
    rect.width > 0 &&
    rect.height > 0
  );
}

function findSizePreferenceLabel() {
  const matches = getVisibleElements("button, div, span")
    .map((el) => {
      const text = normalizeText(el.innerText || el.textContent);
      const rect = el.getBoundingClientRect();

      return {
        el,
        text,
        area: rect.width * rect.height
      };
    })
    .filter((item) => {
      return (
        (
          item.text.includes("us men's size") ||
          item.text.includes("us mens size") ||
          item.text.includes("us men's sizes") ||
          item.text.includes("us mens sizes") ||
          item.text.includes("us women's size") ||
          item.text.includes("us womens size") ||
          item.text.includes("us women's sizes") ||
          item.text.includes("us womens sizes") ||
          item.text.includes("us youth size") ||
          item.text.includes("us youth sizes") ||
          item.text.includes("us infant size") ||
          item.text.includes("us infant sizes")
        ) &&
        item.area < 50000
      );
    })
    .sort((a, b) => a.area - b.area);

  console.log("GOAT size preference label candidates:", matches.map((m) => m.text));

  return matches[0]?.el || null;
}

async function openSizePanel() {
  console.log("Opening GOAT size panel...", {
    viewportWidth: window.innerWidth,
    viewportHeight: window.innerHeight
  });

  window.scrollTo({
    top: document.documentElement.scrollHeight,
    behavior: "instant"
  });

  await sleep(500);

  // This purchase flow navigates product -> preferences -> product.
  // Store the successful hover point in chrome.storage so it survives navigation.
  const stored = await chrome.storage.local.get("goatWorkingHoverPoint");
  const cachedPoint = stored.goatWorkingHoverPoint || null;

  if (cachedPoint?.xRatio && cachedPoint?.bottomOffset) {
    const x = window.innerWidth * cachedPoint.xRatio;
    const y = window.innerHeight - cachedPoint.bottomOffset;

    console.log("Trying cached GOAT hover point:", {
      x,
      y,
      ...cachedPoint
    });

    moveMouseAt(x, y);
    await sleep(250);

    if (findSizePreferenceLabel()) {
      console.log("Cached GOAT hover point worked immediately");
      return true;
    }

    console.log("Cached GOAT hover point failed; clearing it");
    await chrome.storage.local.remove("goatWorkingHoverPoint");
  }

  const priorityPoints = [
    { xRatio: 0.50, bottomOffset: 100 },
    { xRatio: 0.60, bottomOffset: 100 },
    { xRatio: 0.70, bottomOffset: 100 },
    { xRatio: 0.50, bottomOffset: 120 },
    { xRatio: 0.60, bottomOffset: 120 },
    { xRatio: 0.70, bottomOffset: 120 },
    { xRatio: 0.50, bottomOffset: 80 },
    { xRatio: 0.60, bottomOffset: 80 },
    { xRatio: 0.70, bottomOffset: 80 }
  ];

  for (const point of priorityPoints) {
    const x = window.innerWidth * point.xRatio;
    const y = window.innerHeight - point.bottomOffset;

    console.log("Trying GOAT priority hover point:", { x, y, ...point });

    moveMouseAt(x, y);
    await sleep(180);

    if (findSizePreferenceLabel()) {
      await chrome.storage.local.set({
        goatWorkingHoverPoint: point
      });

      console.log("GOAT size panel opened at priority point:", point);
      return true;
    }
  }

  const fallbackXRatios = [0.25, 0.35, 0.45, 0.55, 0.65, 0.75, 0.85];
  const fallbackBottomOffsets = [60, 80, 100, 120, 140, 160, 180];

  for (let attempt = 1; attempt <= 3; attempt++) {
    console.log(`GOAT fallback hover attempt ${attempt}/3`);

    for (const bottomOffset of fallbackBottomOffsets) {
      const y = window.innerHeight - bottomOffset;

      for (const xRatio of fallbackXRatios) {
        const x = window.innerWidth * xRatio;

        moveMouseAt(x, y);
        await sleep(180);

        if (findSizePreferenceLabel()) {
          const workingPoint = { xRatio, bottomOffset };

          await chrome.storage.local.set({
            goatWorkingHoverPoint: workingPoint
          });

          console.log("GOAT size panel opened during fallback:", {
            attempt,
            ...workingPoint
          });

          return true;
        }
      }
    }

    window.scrollBy({
      top: attempt % 2 === 0 ? -150 : 150,
      behavior: "instant"
    });

    await sleep(400);
  }

  console.error("GOAT size panel did not open");
  return false;
}


function getSizeSliderBounds() {
  const tileCandidates = getVisibleElements("button, div, span").filter((el) => {
    const rect = el.getBoundingClientRect();
    const raw = String(el.innerText || "").trim();
    const lines = raw.split("\n").map((line) => line.trim()).filter(Boolean);

    return (
      rect.top > window.innerHeight * 0.55 &&
      rect.top < window.innerHeight * 0.9 &&
      rect.width <= 100 &&
      rect.height <= 80 &&
      lines.length >= 2 &&
      /\b\d+(\.5)?\b/.test(lines[0]) &&
      /€\s*\d+/.test(raw)
    );
  });

  if (!tileCandidates.length) return null;

  const rects = tileCandidates.map((el) => el.getBoundingClientRect());

  return {
    left: Math.min(...rects.map((r) => r.left)) - 80,
    right: Math.max(...rects.map((r) => r.right)) + 80,
    top: Math.min(...rects.map((r) => r.top)) - 50,
    bottom: Math.max(...rects.map((r) => r.bottom)) + 50
  };
}

function findBestPriceOption() {
  const buttons = getVisibleElements("button").filter((btn) => {
    return normalizeText(btn.innerText) === "select";
  });

  for (const button of buttons) {
    const row = findPriceRowForSelectButton(button);
    if (!row) continue;

    const text = normalizeText(row.innerText);

    if (!text.includes("best price") && !text.includes("under retail")) continue;
    if (text.includes("instant")) continue;

    const price = extractFirstEuroPrice(row.innerText);

    if (Number.isFinite(price)) {
      return {
        price,
        row,
        selectButton: button
      };
    }
  }

  return null;
}

function findPriceRowForSelectButton(button) {
  let el = button;

  for (let i = 0; i < 6; i++) {
    if (!el) return null;

    const text = normalizeText(el.innerText || "");
    const raw = el.innerText || "";

    if (
      /€\s*\d+/.test(raw) &&
      (text.includes("best price") || text.includes("under retail") || text.includes("instant"))
    ) {
      return el;
    }

    el = el.parentElement;
  }

  return null;
}

function verifyCheckoutProduct(normalizedPageText) {
  const sku = normalizeText(currentTask.sku);

  if (sku && normalizedPageText.includes(sku)) return true;

  const urlSlugText = normalizeText(currentTask.goatUrl.split("/").pop() || "")
    .replace(/-/g, " ");

  if (urlSlugText && normalizedPageText.includes(urlSlugText.slice(0, 20))) {
    return true;
  }

  return true;
}

function verifyCheckoutSize(rawText, boughtSize) {
  const normalized = normalizeText(rawText);
  const size = normalizeSize(boughtSize);

  if (!size) return false;

  const patterns = [
    `size: us ${size}`,
    `size us ${size}`,
    `size: ${size}`,
    `size ${size}`,
    `size: us women's ${size}`,
    `size us women's ${size}`,
    `size: us womens ${size}`,
    `size us womens ${size}`,
    `size: us men's ${size}`,
    `size us men's ${size}`,
    `size: us mens ${size}`,
    `size us mens ${size}`,
    `size: us youth ${size}`,
    `size us youth ${size}`,
    `size: us infant ${size}`,
    `size us infant ${size}`
  ];

  return patterns.some((pattern) => normalized.includes(pattern));
}

function verifyAddress(expectedAddress) {
  const expected = normalizeText(expectedAddress);

  if (!expected) return false;

  const selectedAddressBlocks = getVisibleElements("div, section").filter((el) => {
    const text = normalizeText(el.innerText);
    const rect = el.getBoundingClientRect();

    return (
      rect.left < window.innerWidth * 0.65 &&
      text.includes("shipping address") === false &&
      text.includes(expected)
    );
  });

  return selectedAddressBlocks.length > 0 || normalizeText(document.body.innerText).includes(expected);
}

function selectAndVerifyPayment(method, last4) {
  const normalizedMethod = normalizeText(method);
  const normalizedLast4 = normalizeText(last4);

  console.log("Selecting GOAT payment:", {
    method,
    last4,
    normalizedLast4
  });

  if (
    normalizedMethod.includes("creditcard") ||
    normalizedMethod.includes("credit card") ||
    normalizedMethod.includes("card")
  ) {
    if (!normalizedLast4) return false;

    const cardCandidates = getVisibleElements("button, div, span").filter((el) => {
      const text = normalizeText(el.innerText);
      return text.includes(normalizedLast4);
    });

    console.log("GOAT card candidates:", cardCandidates.map((el) => el.innerText));

    if (!cardCandidates.length) return false;

    const bestCard = cardCandidates
      .map((el) => {
        const rect = el.getBoundingClientRect();
        return {
          el,
          text: normalizeText(el.innerText),
          area: rect.width * rect.height
        };
      })
      .filter((item) => item.text.includes(normalizedLast4))
      .sort((a, b) => a.area - b.area)[0]?.el;
    
    if (!bestCard) return false;
    
    clickElementAtCenter(bestCard);
    return true;
  }

  return false;
}

function extractCheckoutTotal() {
  const raw = document.body.innerText || "";
  const lines = raw.split("\n").map((line) => line.trim()).filter(Boolean);

  for (let i = 0; i < lines.length - 1; i++) {
    if (normalizeText(lines[i]) === "total") {
      const value = extractFirstEuroPrice(lines[i + 1]);
      if (Number.isFinite(value)) return value;
    }
  }

  const fallback = raw.match(/Total[\s\S]{0,80}?€\s*([\d.,]+)/i);

  if (fallback?.[1]) {
    return parseMoney(fallback[1]);
  }

  return null;
}

function extractFirstEuroPrice(text) {
  const match = String(text || "").match(/€\s*([\d.,]+)/);
  if (!match?.[1]) return null;

  return parseMoney(match[1]);
}

/*
 * Euro amounts as GOAT shows them. The old reader turned only the first comma
 * into a point, so "€2,353" was 2.35 and passed every max-price check; on
 * StockX that bought a pair of 2353 on a max of 1692 (ORD-040317, 19-12-2026).
 */
function parseMoney(raw) {
  const cleaned = String(raw ?? "").replace(/[^\d.,-]/g, "");
  if (!cleaned) return null;

  const lastComma = cleaned.lastIndexOf(",");
  const lastDot = cleaned.lastIndexOf(".");
  let normalized;

  if (lastComma >= 0 && lastDot >= 0) {
    // Both: the last one holds the decimals ("1.234,56", "1,234.56").
    normalized = lastComma > lastDot
      ? cleaned.replace(/\./g, "").replace(",", ".")
      : cleaned.replace(/,/g, "");
  } else if (lastComma >= 0 || lastDot >= 0) {
    // One kind: three digits after it make it a thousands separator
    // ("€2,353" is 2353, not 2.35); one or two are decimals.
    const sep = lastComma >= 0 ? "," : ".";
    normalized = /^-?\d{1,3}([.,]\d{3})+$/.test(cleaned)
      ? cleaned.split(sep).join("")
      : cleaned.replace(sep, ".");
  } else {
    normalized = cleaned;
  }

  const parsed = Number(normalized);
  return Number.isFinite(parsed) ? parsed : null;
}

// No pair costs this little; a lower amount is a misread page.
const MIN_PLAUSIBLE_PRICE = 25;

async function waitAfterPaymentClick(last4) {
  console.log("Waiting after selecting GOAT payment:", last4);
  await sleep(2500);
}

function findButtonByText(targetText) {
  const target = normalizeText(targetText);

  return getVisibleElements("button, [role='button'], div")
    .filter((el) => {
      const text = normalizeText(el.innerText);
      const disabled =
        el.disabled === true ||
        el.getAttribute("aria-disabled") === "true" ||
        el.getAttribute("disabled") !== null;

      return text === target && !disabled;
    })
    .sort((a, b) => {
      const ar = a.getBoundingClientRect();
      const br = b.getBoundingClientRect();
      return ar.width * ar.height - br.width * br.height;
    })[0] || null;
}

function findElementByText(targetText) {
  const target = normalizeText(targetText);

  return getVisibleElements("button, div, span").find((el) => {
    return normalizeText(el.innerText).includes(target);
  }) || null;
}

function getVisibleElements(selector) {
  return Array.from(document.querySelectorAll(selector)).filter((el) => {
    const rect = el.getBoundingClientRect();
    const style = window.getComputedStyle(el);

    return (
      style.visibility !== "hidden" &&
      style.display !== "none" &&
      rect.width > 0 &&
      rect.height > 0
    );
  });
}

function moveMouseAt(x, y) {
  const el = document.elementFromPoint(x, y) || document.body;

  console.log("Mouse target element:", {
    tag: el.tagName,
    text: String(el.innerText || "").slice(0, 80),
    x,
    y
  });

  for (const type of [
    "pointerover",
    "pointerenter",
    "mouseover",
    "mouseenter",
    "pointermove",
    "mousemove"
  ]) {
    el.dispatchEvent(new PointerEvent(type, {
      bubbles: true,
      cancelable: true,
      composed: true,
      clientX: x,
      clientY: y,
      pointerId: 1,
      pointerType: "mouse",
      isPrimary: true,
      view: window
    }));
  }
}

function clickElement(el) {
  if (!el) return false;

  el.scrollIntoView({
    block: "center",
    inline: "center"
  });

  const rect = el.getBoundingClientRect();

  el.dispatchEvent(new MouseEvent("mousedown", {
    bubbles: true,
    clientX: rect.left + rect.width / 2,
    clientY: rect.top + rect.height / 2
  }));

  el.dispatchEvent(new MouseEvent("mouseup", {
    bubbles: true,
    clientX: rect.left + rect.width / 2,
    clientY: rect.top + rect.height / 2
  }));

  el.dispatchEvent(new MouseEvent("click", {
    bubbles: true,
    clientX: rect.left + rect.width / 2,
    clientY: rect.top + rect.height / 2
  }));

  return true;
}

function clickElementAtCenter(el) {
  if (!el) return false;

  const rect = el.getBoundingClientRect();
  const x = rect.left + rect.width / 2;
  const y = rect.top + rect.height / 2;

  clickAtPoint(x, y);
  return true;
}

async function reportTaskResult(status, extra = {}) {
  const payload = {
    recordId: currentTask.recordId,

    status,

    finalPrice: extra.finalPrice || null,
    boughtSize: extra.boughtSize || "",

    errorMessage: extra.errorMessage || "",

    goatOrderNumber: extra.goatOrderNumber || "",
    goatTrackingNumber: extra.goatTrackingNumber || "",
    goatTrackingUrl: extra.goatTrackingUrl || "",
    purchasedAt: extra.purchasedAt || "",
    goatOrderStatus: extra.goatOrderStatus || ""
  };

  console.log("Reporting GOAT task result:", payload);

  const result = await chrome.runtime.sendMessage({
    type: "TASK_COMPLETED",
    payload
  });
  
  if (!result?.ok) {
    console.error("TASK_COMPLETED failed:", result);
  }
  
  await chrome.storage.local.remove([
    "goatPendingCheckout",
    "goatCheckoutFinalPrice",
    "goatSuccessContext"
  ]);
  
  return result;
}

function normalizeText(value) {
  return String(value || "")
    .trim()
    .toLowerCase()
    .replace(",", ".")
    .replace(/\s+/g, " ");
}

function normalizeSize(value) {
  const text = String(value || "")
    .trim()
    .toLowerCase()
    .replace(",", ".");

  const match = text.match(/\b\d+(\.5)?\b/);
  return match ? match[0] : "";
}

function cleanSize(value) {
  if (value === undefined || value === null || value === "") return null;
  return String(value).trim();
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
