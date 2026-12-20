import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";

const source = fs.readFileSync(new URL("../../extension/content-script.js", import.meta.url), "utf8");

function page(cookie, pathname = "/sneakers/x") {
  const session = {};
  const state = { reloads: 0 };
  const sandbox = {
    console: { log() {}, warn() {}, error() {} },
    setTimeout,
    document: { readyState: "loading", cookie },
    window: { addEventListener() {}, location: { pathname, reload: () => state.reloads++ } },
    sessionStorage: { getItem: (key) => session[key] ?? null, setItem: (key, value) => { session[key] = value; } }
  };
  vm.createContext(sandbox);
  vm.runInContext(source, sandbox);
  return { sandbox, state };
}

test("dollars on the page: set to euro and loaded again, once", () => {
  const { sandbox, state } = page("a=1; currency=USD; b=2");
  assert.equal(sandbox.switchToEuro(), true);
  assert.match(sandbox.document.cookie, /^currency=EUR/);
  sandbox.document.cookie = "currency=USD";
  assert.equal(sandbox.switchToEuro(), false);
  assert.equal(state.reloads, 1);
});

test("already in euro, or in the middle of a checkout: nothing happens", () => {
  for (const { sandbox, state } of [page("currency=EUR"), page("currency=USD", "/checkout/12")]) {
    assert.equal(sandbox.switchToEuro(), false);
    assert.equal(state.reloads, 0);
  }
});
