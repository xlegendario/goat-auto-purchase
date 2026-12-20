/*
 * A shoe can carry several SKUs ("IH1118-600 / IU5424-600"). GOAT has a page
 * per SKU and finds nothing for the combination, so each order is searched by
 * one of them: the first, and the next one once GOAT turns out not to have it.
 * In memory: a restart starts again at the first.
 */
const choices = new Map(); // record ID -> { parts, index }

export function skuParts(sku) {
  const parts = String(sku ?? "").split("/").map((part) => part.trim()).filter(Boolean);
  return parts.length ? parts : [String(sku ?? "")];
}

export function skuFor(recordId, sku) {
  const parts = skuParts(sku);
  const known = choices.get(recordId);
  const same = known && known.parts.join("/") === parts.join("/");
  const index = same ? known.index : 0;

  if (!same) choices.set(recordId, { parts, index });
  return parts[index];
}

// True when there is another SKU left to try; otherwise back to the first.
export function tryOtherSku(recordId) {
  const known = choices.get(recordId);
  if (!known || known.index + 1 >= known.parts.length) {
    choices.delete(recordId);
    return false;
  }

  known.index++;
  return true;
}
