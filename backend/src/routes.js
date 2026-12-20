import express from "express";
import { getNextTask, recordMatchesRunner } from "./tasks.js";
import { offerStatus, purchasesOf, submitOfferResult } from "./offers.js";
import { submitTaskResult } from "./results.js";
import { recordHeartbeat, getRunnerHealth } from "./runnerHealth.js";

const router = express.Router();

router.post("/tasks/next", async (req, res) => {
  try {
    console.log("POST /tasks/next body:", req.body);

    const runnerName = req.body.runnerName;
    const accountGroupKey = req.body.accountGroupKey || null;

    const task = await getNextTask({
      runnerName,
      accountGroupKey,
      // 1.3.0 sent changes without GOAT's session token; GOAT refuses those.
      offers: req.body.offers === true && req.body.extensionVersion !== "1.3.0"
    });

    res.json({
      ok: true,
      task
    });
  } catch (err) {
    console.error("❌ /tasks/next failed:", err);

    res.status(500).json({
      ok: false,
      error: err.message
    });
  }
});

router.post("/tasks/:recordId/result", async (req, res) => {
  try {
    console.log("POST /tasks/:recordId/result", {
      recordId: req.params.recordId,
      body: req.body
    });

    const isOffer = String(req.body?.status || "").startsWith("OFFER_");
    const runner = req.body?.runner || {};
    const result = isOffer
      ? await submitOfferResult(req.params.recordId, {
          ...req.body,
          matches: (fields) => recordMatchesRunner(fields, runner.runnerName, runner.accountGroupKey)
        })
      : await submitTaskResult(req.params.recordId, req.body);

    res.json({
      ok: true,
      result
    });
  } catch (err) {
    console.error("❌ /tasks/:recordId/result failed:", err);

    res.status(500).json({
      ok: false,
      error: err.message
    });
  }
});

router.post("/runner/heartbeat", (req, res) => {
  try {
    recordHeartbeat(req.body);
    res.json({ ok: true });
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message });
  }
});

router.get("/offers/bought", (req, res) => {
  const { runner, sku } = req.query;
  if (!runner || !sku) return res.status(400).json({ ok: false, error: "runner and sku are required" });

  res.json({ ok: true, result: purchasesOf(String(runner), String(sku)) });
});

router.get("/offers/status", (req, res) => {
  res.json({ ok: true, ...offerStatus() });
});

router.get("/runner/health", (req, res) => {
  res.json({ ok: true, runners: getRunnerHealth() });
});

export default router;
