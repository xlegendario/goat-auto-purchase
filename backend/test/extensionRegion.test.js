import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";

const source = fs.readFileSync(new URL("../../extension/content-script.js", import.meta.url), "utf8");

const NL = "country=NL; currency=EUR; localeOverride=true";

function page(cookies, pathname = "/sneakers/x") {
  const jar = new Map(cookies.split("; ").map((row) => row.split("=")));
  const session = {};
  const state = { reloads: 0, jar };
  const sandbox = {
    console: { log() {}, warn() {}, error() {} },
    setTimeout,
    document: {
      readyState: "loading",
      get cookie() { return [...jar].map((row) => row.join("=")).join("; "); },
      set cookie(row) { jar.set(...row.split(";")[0].split("=")); }
    },
    window: { addEventListener() {}, location: { pathname, reload: () => state.reloads++ } },
    sessionStorage: { getItem: (key) => session[key] ?? null, setItem: (key, value) => { session[key] = value; } }
  };
  vm.createContext(sandbox);
  vm.runInContext(source, sandbox);
  return { sandbox, state };
}

test("region, currency or the override missing: all three set and loaded again, once", () => {
  for (const cookies of ["a=1; country=US; currency=USD", "country=US; currency=EUR", "country=NL; currency=EUR"]) {
    const { sandbox, state } = page(cookies);
    assert.equal(sandbox.switchToNetherlands(), true);
    for (const row of NL.split("; ")) assert.ok(sandbox.document.cookie.includes(row));

    state.jar.set("currency", "USD");
    assert.equal(sandbox.switchToNetherlands(), false);
    assert.equal(state.reloads, 1);
  }
});

test("already the Netherlands in euro, or in a checkout: nothing happens", () => {
  for (const { sandbox, state } of [page(NL), page("currency=USD", "/checkout/12")]) {
    assert.equal(sandbox.switchToNetherlands(), false);
    assert.equal(state.reloads, 0);
  }
});
