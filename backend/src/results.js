import { updateOrder } from "./airtable.js";
import { STATUS } from "./constants.js";
import { tryOtherSku } from "./skuChoice.js";
import { offersInstead } from "./offerRules.js";

function moneyOrNull(value) {
  const num = Number(value);
  return Number.isFinite(num) ? num : null;
}

function textOrEmpty(value) {
  if (value === undefined || value === null) return "";
  return String(value);
}

const ALLOWED_STATUSES = new Set([
  STATUS.PURCHASED,
  STATUS.ORDER_SYNC,
  STATUS.ORDER_NOT_READY,
  STATUS.ORDER_SYNC_FAILED,
  STATUS.FAILED,
  STATUS.NO_VALID_PRICE,
  STATUS.SIZE_NOT_FOUND,
  STATUS.PRODUCT_NOT_FOUND,
  STATUS.ADDRESS_MISMATCH,
  STATUS.PAYMENT_MISMATCH
]);

export async function submitTaskResult(recordId, payload) {
  if (!recordId) {
    throw new Error("recordId is required");
  }

  const status = payload.status;

  // A dry run stops before paying. Booked as bought it would become a pair in
  // stock and an invoice.
  if (status === "DRY_RUN") {
    return await updateOrder(recordId, {
      "GOAT LastAction": STATUS.NO_VALID_PRICE,
      "GOAT ErrorMessage": textOrEmpty(payload.errorMessage)
    });
  }

  if (!ALLOWED_STATUSES.has(status)) {
    throw new Error(`Invalid GOAT result status: ${status}`);
  }

  // Nothing was bought; the shoe has another SKU to search by.
  if (status === STATUS.PRODUCT_NOT_FOUND && tryOtherSku(recordId)) {
    return await updateOrder(recordId, {
      "GOAT LastAction": "RETRY_ALLOWED",
      "GOAT ErrorMessage": textOrEmpty(payload.errorMessage)
    });
  }

  const now = new Date().toISOString();

  const fields = {
    "GOAT LastAction": status,
    "GOAT ErrorMessage": textOrEmpty(payload.errorMessage)
  };
  
  if (
    status === STATUS.PURCHASED ||
    status === STATUS.FAILED ||
    status === STATUS.NO_VALID_PRICE ||
    status === STATUS.SIZE_NOT_FOUND ||
    status === STATUS.PRODUCT_NOT_FOUND ||
    status === STATUS.ADDRESS_MISMATCH ||
    status === STATUS.PAYMENT_MISMATCH
  ) {
    fields["GOAT Final Price"] = moneyOrNull(payload.finalPrice);
    fields["GOAT Bought Size"] = textOrEmpty(payload.boughtSize);
  }

  if (status === STATUS.PURCHASED) {
    fields["GOAT Purchased At"] = payload.purchasedAt || now;
    fields["Fulfillment Status"] = "GOAT Processing";
  
    if (payload.goatOrderNumber) {
      fields["GOAT Order Number"] = textOrEmpty(payload.goatOrderNumber);
    }
  }

  if (
    status === STATUS.ORDER_SYNC ||
    status === STATUS.ORDER_NOT_READY ||
    status === STATUS.ORDER_SYNC_FAILED
  ) {
    fields["GOAT LastAction"] = STATUS.PURCHASED;
    fields["LastGoatOrderSyncAt"] = now;
  
    if (payload.goatOrderStatus) {
      fields["GOAT Order Status"] = textOrEmpty(payload.goatOrderStatus);
    }
  
    if (status === STATUS.ORDER_SYNC) {
      fields["GOAT Tracking Number"] = textOrEmpty(payload.goatTrackingNumber);
      fields["GOAT Tracking URL"] = textOrEmpty(payload.goatTrackingUrl);
      fields["GOAT ErrorMessage"] = "";
    }
  }

  const updated = await updateOrder(recordId, fields);

  if (offersInstead(status, updated?.fields)) {
    return await updateOrder(recordId, { "Most Valid Sourcing": "StockX" });
  }

  return updated;
}
