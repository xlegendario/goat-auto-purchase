import {
  fetchGoatPurchaseCandidates,
  fetchGoatOrderSyncCandidates,
  updateOrder
} from "./airtable.js";
import { resolveGoatUrlBySku } from "./goatSlug.js";
import { skuFor } from "./skuChoice.js";
import { sizeMapFor } from "./sizeLookup.js";
import { STATUS } from "./constants.js";
import { nextOfferTask } from "./offers.js";
import { mainPurchaseLimit } from "./offerRules.js";

function normalizeLookup(value) {
  if (Array.isArray(value)) return value[0];
  return value;
}

function normalizeKey(value) {
  const raw = normalizeLookup(value);

  if (raw === undefined || raw === null || raw === "") return null;

  return String(raw).trim().toLowerCase();
}

function isEnabled(value) {
  const raw = normalizeLookup(value);

  return (
    raw === true ||
    raw === 1 ||
    raw === "1" ||
    String(raw).trim().toLowerCase() === "true"
  );
}

function parseMoney(value) {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value === "number") return value;

  const raw = value;
  // Same reader as the extension: "2,353" is 2353, "1.234,56" is 1234.56.
  const parsed = (() => {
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
  })();

  return Number.isFinite(parsed) ? parsed : null;
}

function getSku(fields) {
  return normalizeLookup(fields["SKU"]);
}

function getBrand(fields) {
  return normalizeLookup(fields["Brand"]);
}

function getGoatAccountMode(fields) {
  return String(
    normalizeLookup(fields["Merchant GOAT Account Mode"]) || ""
  )
    .trim()
    .toUpperCase();
}

function getGoatRunnerName(fields) {
  return normalizeKey(fields["Merchant GOAT Runner Name"]);
}

function getGoatAccountGroupKey(fields) {
  const value = normalizeKey(fields["Merchant GOAT Account Group Key"]);

  if (value) return value;

  return getGoatRunnerName(fields);
}

export function recordMatchesRunner(fields, runnerName, accountGroupKey) {
  if (!isEnabled(fields["Merchant GOAT Auto Purchase Enabled"])) {
    return false;
  }

  const accountMode = getGoatAccountMode(fields);
  const recordRunner = getGoatRunnerName(fields);
  const recordAccountGroup = getGoatAccountGroupKey(fields);

  if (accountMode === "MAIN_ACCOUNT") {
    return !!accountGroupKey && recordAccountGroup === accountGroupKey;
  }

  if (accountMode === "DEDICATED_ACCOUNT") {
    return !!runnerName && recordRunner === runnerName;
  }

  return false;
}

function sortOldestFirst(records) {
  return records.sort((a, b) => {
    return new Date(a.createdTime) - new Date(b.createdTime);
  });
}

async function failRecord(recordId, status, errorMessage) {
  await updateOrder(recordId, {
    "GOAT LastAction": status,
    "GOAT ErrorMessage": errorMessage || status
  });
}

function getGoatOrderNumber(fields) {
  return normalizeLookup(fields["GOAT Order Number"]);
}

export async function getNextTask({ runnerName, accountGroupKey, offers = false }) {
  const normalizedRunnerName = normalizeKey(runnerName);
  const normalizedAccountGroupKey = normalizeKey(accountGroupKey);

  if (!normalizedRunnerName) {
    throw new Error("runnerName is required");
  }

  /*
   * 0. Taking offers down and checking which were accepted. Only for an
   * extension that can do offers; an older one gets purchases alone.
   */
  const runner = {
    runnerName: normalizedRunnerName,
    accountGroupKey: normalizedAccountGroupKey
  };
  const matches = (fields) =>
    recordMatchesRunner(fields, normalizedRunnerName, normalizedAccountGroupKey);

  let buyNow = null;

  if (offers) {
    const urgent = await nextOfferTask({ runner, matches, step: "urgent" });
    if (urgent?.purchase) buyNow = urgent;
    else if (urgent) return urgent;
  }

  /*
   * 1. EERST NIEUWE GOAT PURCHASES
   */
  const records = await fetchGoatPurchaseCandidates();

  // On the main account only up to the price that leaves our margin, and only
  // for stores that really buy; the others have GOAT on to see prices.
  const purchaseLimit = (fields) =>
    getGoatAccountMode(fields) === "MAIN_ACCOUNT"
      ? mainPurchaseLimit(fields)
      : parseMoney(fields["Maximum Buying Price"]);

  const eligible = buyNow
    ? [buyNow.purchase]
    : sortOldestFirst(
        records.filter(
          (record) => matches(record.fields) && Number.isFinite(purchaseLimit(record.fields))
        )
      );

  if (eligible.length) {
    const record = eligible[0];
    const f = record.fields;

    const sku = getSku(f) && skuFor(record.id, getSku(f));
    const brand = getBrand(f);
    const euSize = normalizeLookup(f["Size"]);
    const maxBuyingPrice = buyNow ? buyNow.limit : purchaseLimit(f);

    if (!sku || !brand || !euSize || !Number.isFinite(maxBuyingPrice)) {
      await failRecord(
        record.id,
        STATUS.FAILED,
        "Missing required fields: SKU, Brand, Size or Maximum Buying Price"
      );

      return null;
    }

    let resolved;
    let useGoatSearchFallback = false;

    try {
      resolved = await resolveGoatUrlBySku(sku);
    } catch (err) {
      console.warn(
        "Retailed GOAT lookup failed, using GOAT search fallback:",
        err.message
      );

      resolved = {
        goatUrl: "https://www.goat.com",
        slug: null,
        matchedSku: null,
        raw: null
      };

      useGoatSearchFallback = true;
    }

    const { sizeMap, error: sizeError } = await sizeMapFor({ recordId: record.id, brand, euSize });

    if (!sizeMap) {
      await failRecord(
        record.id,
        STATUS.SIZE_NOT_FOUND,
        sizeError
      );

      return null;
    }

    await updateOrder(record.id, {
      "GOAT LastAction": STATUS.IN_PROGRESS,
      "GOAT ErrorMessage": ""
    });

    return {
      type: "GOAT_PURCHASE",
      recordId: record.id,

      sku,
      brand,
      euSize,
      maxBuyingPrice,

      goatUrl: resolved.goatUrl,
      useGoatSearchFallback,

      sizeMap,

      merchant: {
        goatAddress: normalizeLookup(f["GOAT Address"]) || "",
        paymentMethod: normalizeLookup(f["GOAT Payment Method"]) || "",
        creditcardLast4: normalizeLookup(f["GOAT Creditcard"]) || ""
      },

      runner: {
        runnerName: normalizedRunnerName,
        accountGroupKey: normalizedAccountGroupKey,
        accountMode: getGoatAccountMode(f)
      }
    };
  }

  if (offers) {
    const offer = await nextOfferTask({ runner, matches, step: "normal" });
    if (offer) return offer;
  }

  /*
   * 2. PAS ALS ER GEEN PURCHASES ZIJN:
   * GOAT ORDER SYNC
   */
  const orderSyncRecords = await fetchGoatOrderSyncCandidates();

  const eligibleOrderSync = sortOldestFirst(
    orderSyncRecords.filter((record) => {
      return recordMatchesRunner(
        record.fields,
        normalizedRunnerName,
        normalizedAccountGroupKey
      );
    })
  );

  if (eligibleOrderSync.length) {
    const record = eligibleOrderSync[0];
    const f = record.fields;
    const goatOrderNumber = getGoatOrderNumber(f);

    return {
      type: "GOAT_ORDER_SYNC",
      recordId: record.id,
      goatOrderNumber,
      goatOrderUrl: `https://www.goat.com/account/orders/${goatOrderNumber}`,

      runner: {
        runnerName: normalizedRunnerName,
        accountGroupKey: normalizedAccountGroupKey,
        accountMode: getGoatAccountMode(f)
      }
    };
  }

  /*
   * 3. GEEN PURCHASE + GEEN SYNC
   */
  return null;
}
