import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { parseUnits } from "viem";
import { loadRoster, topicUrl } from "../src/common.ts";
import { page } from "../src/library.ts";
import { applyReport, newRow } from "../src/panel/state.ts";

const rosterPath = fileURLToPath(new URL("../../../demo/agents.json", import.meta.url));

test("the roster: seven honest agents, one of each attacker, testnet total under 1 tUSD8", () => {
  const r = loadRoster(rosterPath);
  assert.equal(r.agents.length, 10);
  assert.equal(r.agents.filter((a) => a.role === "honest").length, 7);
  for (const role of ["forged", "nopay", "twokeys"] as const) assert.equal(r.agents.filter((a) => a.role === role).length, 1, role);
  const total = r.agents.reduce((s, a) => s + parseUnits(a.budget, 6), 0n);
  assert.ok(total < 1_000_000n, `total budget ${total} must stay under 1 tUSD8`);
  // At 0.01 tUSD8/MB and 0.5 MB paid ahead, a budget under ~0.01 would end before it starts.
  for (const a of r.agents) assert.ok(parseUnits(a.budget, 6) >= 20_000n, `${a.id} budget too small to show anything`);
});

test("corpus pages are deterministic, 60-400 KB, and topic URLs follow the mode", () => {
  const a = page("Payment_channel");
  assert.equal(page("Payment_channel"), a);
  assert.notEqual(page("WireGuard").length, a.length);
  for (const t of ["Payment_channel", "WireGuard", "Kyber", "Token_bucket"]) {
    const n = Buffer.byteLength(page(t));
    assert.ok(n >= 60_000 && n <= 401_000, `${t}: ${n}`);
  }
  assert.equal(topicUrl("offline", "Kyber"), "http://198.18.0.20/wiki/Kyber");
  assert.equal(topicUrl("testnet", "Kyber"), "https://en.wikipedia.org/wiki/Kyber");
});

test("panel rows: an attacker's cut-off is not undone by late status ticks", () => {
  const row = newRow({ id: "agent-9", name: "Trudy", role: "nopay", budget: "0.03", paceMs: 200, topics: ["X"] });
  applyReport(row, { type: "opening", user: "0xabc" });
  applyReport(row, { type: "opened", channelId: "4", openTx: "0x01" });
  applyReport(row, { type: "status", usedBytes: "1000", paid: "10" });
  assert.equal(row.status, "active");
  applyReport(row, { type: "stopped_paying", signed: "20" });
  applyReport(row, { type: "cut_off", usedBytes: "3000000", paid: "20" });
  applyReport(row, { type: "status", usedBytes: "3100000" });
  applyReport(row, { type: "refused", code: "debt_unpaid", attempt: "reconnect without paying the debt" });
  assert.equal(row.status, "CUT OFF");
  assert.equal(row.channelId, "4");
  assert.deepEqual(row.refused, [{ code: "debt_unpaid", attempt: "reconnect without paying the debt" }]);
  applyReport(row, { type: "settled", closeTx: "0x02", paidToProvider: "20", refundedToUser: "29980" });
  assert.equal(row.status, "CUT OFF", "a cut-off attacker stays marked even after the channel settles");
  assert.equal(row.closeTx, "0x02");
});

test("panel rows: an honest agent goes active, budget used, settled", () => {
  const row = newRow({ id: "agent-1", name: "Ada", role: "honest", budget: "0.08", paceMs: 250, topics: ["X"] });
  for (const e of [{ type: "opening" }, { type: "opened", channelId: "1" }, { type: "ready" }, { type: "budget_used", signed: "79000" }, { type: "stopped", signed: "79000" }]) applyReport(row, e);
  assert.equal(row.status, "budget used");
  applyReport(row, { type: "settled", paidToProvider: "75000", refundedToUser: "5000" });
  assert.equal(row.status, "settled");
});
