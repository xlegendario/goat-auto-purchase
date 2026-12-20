import { fetchSizeRow } from "./airtable.js";
import { buildSizeMap } from "./sizeNormalization.js";

/*
 * The US sizes for an order. Size Normalization covers the big brands; for the
 * rest (Salomon, Converse, Crocs, a kids' size) the Outsource Engine knows the
 * answer from StockX.
 */
const ENGINE_URL = (process.env.OUTSOURCE_ENGINE_URL || "https://outsource-engine.onrender.com").replace(/\/+$/, "");
const TIMEOUT_MS = 20 * 1000;

const known = new Map();     // recordId|brand|size -> sizeMap from the engine
const wantsAll = new Set();  // recordIds whose table row misses the scale GOAT uses

async function askEngine(recordId, full) {
  const res = await fetch(`${ENGINE_URL}/goat/size-map/${encodeURIComponent(recordId)}${full ? "?full=1" : ""}`, {
    signal: AbortSignal.timeout(TIMEOUT_MS)
  });
  const data = await res.json().catch(() => null);

  if (!res.ok || !data) throw new Error(`Sizes from the engine failed: ${data?.error || res.status}`);
  return data;
}

// { sizeMap } or { error }
export async function sizeMapFor({ recordId, brand, euSize }, { fetchRow = fetchSizeRow, ask = askEngine } = {}) {
  const key = [recordId, brand, euSize].join("|");
  if (known.has(key)) return { sizeMap: known.get(key) };

  const full = wantsAll.has(recordId);
  const row = full || !brand ? null : await fetchRow(brand, euSize);
  if (row) return { sizeMap: buildSizeMap(row) };

  try {
    const { sizeMap, error } = await ask(recordId, full);
    if (!sizeMap) return { error: error || "Size normalization not found" };

    const complete = { euSize: String(euSize), ...sizeMap };
    known.set(key, complete);
    if (known.size > 1000) known.delete(known.keys().next().value);
    return { sizeMap: complete };
  } catch (error) {
    return { error: error.message, temporary: true };
  }
}

// GOAT sells the shoe in a scale the table has no size for. True when asking
// for all scales is still worth a try.
export function tryAllScales(recordId) {
  if (wantsAll.has(recordId)) return false;
  wantsAll.add(recordId);
  return true;
}
