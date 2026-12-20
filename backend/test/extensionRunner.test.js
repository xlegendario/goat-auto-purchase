import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";

const read = (name) => fs.readFileSync(new URL(`../../extension/${name}`, import.meta.url), "utf8");
const source =
  read("config.js").replace(/^export /gm, "") +
  read("service-worker.js").replace(/^import .*$/m, "");

// The service worker with Chrome and the backend played back.
async function worker(initial = {}) {
  const store = { ...initial };
  const sent = [];
  const alarms = new Map();
  let listener;

  const sandbox = {
    console: { log() {}, warn() {}, error() {} },
    setTimeout,
    clearTimeout,
    AbortController,
    chrome: {
      runtime: {
        onMessage: { addListener: (fn) => { listener = fn; } },
        getManifest: () => ({ version: "9.9.9" })
      },
      alarms: {
        onAlarm: { addListener() {} },
        get: async (name) => alarms.get(name),
        create: async (name, info) => { alarms.set(name, info); },
        clear: async (name) => alarms.delete(name)
      },
      storage: {
        local: {
          get: async (keys) => Object.fromEntries([].concat(keys).map((key) => [key, store[key]])),
          set: async (values) => Object.assign(store, values)
        }
      },
      tabs: {}
    },
    fetch: async (url, { body }) => {
      sent.push({ path: new URL(url).pathname, body: JSON.parse(body) });
      return { ok: true, json: async () => ({ ok: true, task: null }) };
    }
  };

  vm.createContext(sandbox);
  vm.runInContext(source, sandbox);
  const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
  await settle();

  const send = async (message) => {
    const answer = await new Promise((resolve) => listener(message, {}, resolve));
    await settle();
    return answer;
  };

  return { send, sent, store, alarms };
}

test("does not start or ask for work before a runner is chosen", async () => {
  const w = await worker();
  for (const type of ["START_RUNNER", "FETCH_NEXT_TASK"]) {
    assert.equal((await w.send({ type })).ok, false);
  }
  assert.equal((await w.send({ type: "SET_RUNNER_PROFILE", key: "toString" })).ok, false);
  assert.deepEqual([w.sent.length, w.store.runnerEnabled], [0, undefined]);
});

test("a runner left on by an older version stops until one is chosen", async () => {
  const w = await worker({ runnerEnabled: true });
  assert.deepEqual([w.sent.length, w.store.runnerEnabled, w.alarms.size], [0, false, 0]);
  assert.match(w.store.lastError, /No runner chosen/);
});

test("works and reports as the chosen runner, and cannot switch while on", async () => {
  for (const [key, name] of [
    ["main-account", "snrkickz-resell-runner"],
    ["sneakerask-runner", "sneakerask-runner"]
  ]) {
    const w = await worker();
    assert.equal((await w.send({ type: "SET_RUNNER_PROFILE", key })).ok, true);
    assert.equal((await w.send({ type: "START_RUNNER" })).ok, true);
    await w.send({ type: "TASK_PROGRESS", payload: { recordId: "rec1", status: "X" } });

    assert.deepEqual(w.sent.map((call) => call.path), ["/runner/heartbeat", "/tasks/next", "/tasks/rec1/result"]);
    for (const { body } of w.sent) {
      const who = body.runner || body;
      assert.deepEqual([who.runnerName, who.accountGroupKey], [name, key]);
    }

    const other = key === "main-account" ? "sneakerask-runner" : "main-account";
    assert.equal((await w.send({ type: "SET_RUNNER_PROFILE", key: other })).ok, false);
    assert.equal(w.store.runnerProfileKey, key);
  }
});
