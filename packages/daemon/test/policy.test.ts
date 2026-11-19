import assert from "node:assert/strict";
import { test } from "node:test";
import { type Hex } from "viem";
import { type Binding, type Timing, allocateTunnelIp, canAdmit, closeDue, decideBinding, isFresh } from "../src/policy.ts";

const timing: Timing = { closeMarginSec: 900, minSessionSec: 900, clockToleranceSec: 60 };
const KEY_A: Hex = `0x${"aa".repeat(32)}`;
const KEY_B: Hex = `0x${"bb".repeat(32)}`;

test("session signatures must be issued within ±60 s of the server clock", () => {
  assert.equal(isFresh(1000, 1060, timing), true);
  assert.equal(isFresh(1000, 940, timing), true);
  assert.equal(isFresh(1000, 1061, timing), false);
  assert.equal(isFresh(1000, 939, timing), false);
});

test("a channel is admitted only with 15 min margin + 15 min of service left", () => {
  assert.equal(canAdmit(10_000, 10_000 - 1800, timing), true);
  assert.equal(canAdmit(10_000, 10_000 - 1799, timing), false);
});

test("close is due from 15 minutes before expiry", () => {
  assert.equal(closeDue(10_000, 9_099, timing), false);
  assert.equal(closeDue(10_000, 9_100, timing), true);
  assert.equal(closeDue(10_000, 10_000, timing), true);
});

test("binding: first key binds, the same key reconnects, any other key is refused", () => {
  const bound: Binding = { channelId: 1n, wgKey: KEY_A, state: "active" };
  assert.deepEqual(decideBinding(1n, KEY_A, undefined, undefined), { kind: "new" });
  assert.deepEqual(decideBinding(1n, KEY_A, bound, bound), { kind: "reconnect", wasCutOff: false });
  assert.deepEqual(decideBinding(1n, KEY_A.toUpperCase().replace("0X", "0x") as Hex, bound, bound), {
    kind: "reconnect",
    wasCutOff: false,
  });
  assert.deepEqual(decideBinding(1n, KEY_B, bound, undefined), { kind: "reject", error: "channel_bound_to_other_key" });
});

test("binding: a key live on another channel is refused; a cut-off session reconnects as such", () => {
  const elsewhere: Binding = { channelId: 2n, wgKey: KEY_A, state: "cut_off" };
  assert.deepEqual(decideBinding(1n, KEY_A, undefined, elsewhere), { kind: "reject", error: "key_bound_elsewhere" });
  const cut: Binding = { channelId: 1n, wgKey: KEY_A, state: "cut_off" };
  assert.deepEqual(decideBinding(1n, KEY_A, cut, cut), { kind: "reconnect", wasCutOff: true });
});

test("binding: an ended session cannot be revived", () => {
  const ended: Binding = { channelId: 1n, wgKey: KEY_A, state: "ended" };
  assert.deepEqual(decideBinding(1n, KEY_A, ended, undefined), { kind: "reject", error: "channel_closing" });
});

test("tunnel addresses: lowest free from 10.8.0.2, never the server or broadcast", () => {
  assert.equal(allocateTunnelIp(new Set()), "10.8.0.2");
  assert.equal(allocateTunnelIp(new Set(["10.8.0.2", "10.8.0.3"])), "10.8.0.4");
  const used = new Set<string>();
  for (let n = 2; n < 256; n++) used.add(`10.8.0.${n}`);
  assert.equal(allocateTunnelIp(used), "10.8.1.0");

  const all = new Set<string>();
  for (let n = 2; n <= 65534; n++) all.add(`10.8.${n >> 8}.${n & 0xff}`);
  assert.equal(allocateTunnelIp(all), null);
  assert.equal(all.has("10.8.0.1") || all.has("10.8.255.255"), false);
});
