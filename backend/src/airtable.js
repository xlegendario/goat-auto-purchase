const BASE_ID = process.env.AIRTABLE_BASE_ID;
const TOKEN = process.env.AIRTABLE_TOKEN;

const ORDERS_TABLE = process.env.AIRTABLE_ORDERS_TABLE_NAME;
const SIZE_TABLE = process.env.AIRTABLE_SIZE_TABLE_NAME;

const BASE_URL = `https://api.airtable.com/v0/${BASE_ID}`;

function headers() {
  return {
    Authorization: `Bearer ${TOKEN}`,
    "Content-Type": "application/json"
  };
}

function tableUrl(tableName) {
  return `${BASE_URL}/${encodeURIComponent(tableName)}`;
}

function escapeFormulaValue(value) {
  return String(value || "").replace(/'/g, "\\'");
}

async function fetchAllRecords(url) {
  let allRecords = [];
  let offset = null;

  do {
    const nextUrl = new URL(url.toString());

    if (offset) {
      nextUrl.searchParams.set("offset", offset);
    }

    const res = await fetch(nextUrl.toString(), {
      method: "GET",
      headers: headers()
    });

    if (!res.ok) {
      const text = await res.text();
      throw new Error(`Airtable fetch failed: ${res.status} ${text}`);
    }

    const data = await res.json();
    allRecords = allRecords.concat(data.records || []);
    offset = data.offset || null;
  } while (offset);

  return allRecords;
}

export async function fetchGoatPurchaseCandidates() {
  const url = new URL(tableUrl(ORDERS_TABLE));

  url.searchParams.set(
    "filterByFormula",
    "AND({GOAT Purchase Needed}=1,{SKU}!=\"\",{Size}!=\"\",{Maximum Buying Price}!=\"\")"
  );

  return await fetchAllRecords(url);
}

// Everything the offers need, for orders that may get one or still have one.
const OFFER_FIELDS = [
  "Order ID", "Order Date", "Store Name", "SKU", "Size", "Brand", "Delivery",
  "Fulfillment Status", "Most Valid Sourcing", "Linked Inventory Unit",
  "Target Buying Price", "Maximum Buying Price", "LastSneakeraskPoll",
  "StockX Offer Start Time", "Outsource Start Time", "StockX Order Number", "LastAction",
  "GOAT Order Number", "GOAT LastAction", "GOAT Address", "GOAT Payment Method", "GOAT Creditcard",
  "Merchant GOAT Auto Purchase Enabled", "Merchant GOAT Offers Enabled", "Merchant GOAT Account Mode",
  "Merchant GOAT Runner Name", "Merchant GOAT Account Group Key",
  "GOAT Offer ID", "GOAT Offer Live?", "GOAT Offer Total", "GOAT Offer USD", "GOAT Offer Size",
  "GOAT Offer Order Number", "GOAT Offer Placed At", "GOAT Offer Updated At", "GOAT Offer Error"
];

export async function fetchOfferRecords() {
  const url = new URL(tableUrl(ORDERS_TABLE));

  url.searchParams.set(
    "filterByFormula",
    `OR(
      {GOAT Offer ID}!="",
      AND(
        {Merchant GOAT Offers Enabled}=1,
        {Fulfillment Status}="Outsource",
        {Most Valid Sourcing}="StockX",
        DATETIME_DIFF(NOW(),{Order Date},'hours')<144
      )
    )`
  );
  OFFER_FIELDS.forEach((field) => url.searchParams.append("fields[]", field));

  return await fetchAllRecords(url);
}

export async function findOrderByGoatNumber(orderNumber) {
  const url = new URL(tableUrl(ORDERS_TABLE));
  url.searchParams.set("filterByFormula", `{GOAT Order Number}&''='${escapeFormulaValue(orderNumber)}'`);
  url.searchParams.append("fields[]", "Order ID");

  return (await fetchAllRecords(url))[0] || null;
}

// For recording where bought pairs are (purchaseStatus.js).
export async function findOrdersByGoatNumbers(numbers) {
  const found = [];

  for (let i = 0; i < numbers.length; i += 30) {
    const url = new URL(tableUrl(ORDERS_TABLE));
    const same = numbers.slice(i, i + 30).map((n) => `{GOAT Order Number}&''='${escapeFormulaValue(n)}'`);
    url.searchParams.set("filterByFormula", `OR(${same.join(",")})`);
    [
      "Order ID", "GOAT Order Number", "Merchant GOAT Account Mode",
      "Purchase Marketplace", "Purchase Status", "Purchase Status Title"
    ].forEach((field) => url.searchParams.append("fields[]", field));
    found.push(...(await fetchAllRecords(url)));
  }

  return found;
}

export async function fetchGoatOrderSyncCandidates() {
  const url = new URL(tableUrl(ORDERS_TABLE));

  url.searchParams.set(
    "filterByFormula",
    "AND({GOAT Needs Order Sync}=1,{GOAT Order Number}!=\"\")"
  );

  return await fetchAllRecords(url);
}

export async function fetchSizeRow(brand, euSize) {
  const url = new URL(tableUrl(SIZE_TABLE));

  url.searchParams.set(
    "filterByFormula",
    `AND(
      {Brand} = '${escapeFormulaValue(brand)}',
      {EU Size} = '${escapeFormulaValue(euSize)}'
    )`
  );

  const records = await fetchAllRecords(url);
  return records[0] || null;
}

export async function updateOrder(recordId, fields) {
  const res = await fetch(`${tableUrl(ORDERS_TABLE)}/${recordId}`, {
    method: "PATCH",
    headers: headers(),
    body: JSON.stringify({ fields })
  });

  if (!res.ok) {
    const text = await res.text();
    throw new Error(`Airtable update failed: ${res.status} ${text}`);
  }

  return await res.json();
}
