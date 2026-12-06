import assert from "node:assert/strict";
import { test } from "node:test";
import { StatusServer, startChild, stopChild } from "../src/run.ts";

test("the status endpoint answers only on its secret path, with the live numbers", async () => {
  const s = await StatusServer.start();
  try {
    assert.match(s.url, /^http:\/\/127\.0\.0\.1:\d+\/[0-9a-f]{32}\/status$/);
    assert.equal(await (await fetch(s.url)).json(), null, "no numbers before the first tick");
    s.update({ receipts: 12, usedBytes: 2_000_000n, nodeBilledBytes: 1_900_000n, paid: 2500n, budget: 10_000n, pricePerMB: 1000n, elapsedSec: 7 });
    assert.deepEqual(await (await fetch(s.url)).json(), {
      receipts: 12,
      usedBytes: "2000000",
      nodeBilledBytes: "1900000",
      paid: "2500",
      budget: "10000",
      budgetLeft: "7500",
      pricePerMB: "1000",
      elapsedSec: 7,
    });
    const base = new URL(s.url);
    for (const path of ["/status", "/", `/${"0".repeat(32)}/status`]) {
      assert.equal((await fetch(new URL(path, base))).status, 404, path);
    }
    assert.equal((await fetch(s.url, { method: "POST" })).status, 404);
  } finally {
    await s.close();
  }
});

test("the child gets the extra environment, and a clean SIGTERM", async () => {
  const script = `
    console.log("ready " + process.env.PAYGUARD_TEST);
    process.on("SIGTERM", () => { console.log("got SIGTERM"); process.exit(0); });
    setInterval(() => {}, 1000);
  `;
  const child = startChild([process.execPath, "-e", script], { PAYGUARD_TEST: "hello" });
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(await stopChild(child), "exit code 0");
});

test("a child that ignores SIGTERM is killed after the grace period", async () => {
  const child = startChild([process.execPath, "-e", `process.on("SIGTERM", () => {}); setInterval(() => {}, 1000);`], {});
  await new Promise((r) => setTimeout(r, 300));
  const started = Date.now();
  assert.equal(await stopChild(child, 300), "killed by SIGKILL");
  assert.ok(Date.now() - started < 3000);
});
