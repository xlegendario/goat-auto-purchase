import { test } from "node:test";
import assert from "node:assert/strict";
import { blockPauseMs, recentBlocks } from "../src/offerRules.js";
import { offerStatus, submitOfferResult } from "../src/offers.js";

const MINUTE = 60 * 1000;

test("the pause grows with every refusal within a day", () => {
  let blocks = [];
  const pauses = [0, 60, 180, 600].map((minute) => {
    blocks = recentBlocks(blocks, minute * MINUTE);
    return blockPauseMs(blocks.length) / MINUTE;
  });
  assert.deepEqual(pauses, [15, 60, 360, 360]);
  assert.equal(blockPauseMs(recentBlocks(blocks, 3000 * MINUTE).length) / MINUTE, 15);
});

test("a refusal pauses the runner for 15 minutes, a second one meanwhile does not count", async () => {
  const runner = { runnerName: "test-runner", accountGroupKey: "test" };
  const refuse = () => submitOfferResult("sweep", { status: "OFFER_BLOCKED", errorMessage: "403", runner });
  await refuse();
  await refuse();
  const until = Date.parse(offerStatus().runners["test-runner|test"].pausedUntil);
  assert.ok(Math.abs(until - Date.now() - 15 * MINUTE) < 5000);
});
