import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { loadConfig, migrateConfig } from "../src/config.ts";

const example = fileURLToPath(new URL("../config.example.json", import.meta.url));
const dir = mkdtempSync(join(tmpdir(), "payguard-config-"));
after(() => rmSync(dir, { recursive: true, force: true }));

test("config.example.json is a valid testnet config", () => {
  const c = loadConfig(example);
  assert.equal(c.chainId, 44005);
  assert.equal(c.pricePerMB, 1000n);
  assert.equal(c.closeMarginSec, 900);
});

test("unknown fields, missing fields and a zero price are rejected", async () => {
  const base = JSON.parse((await import("node:fs")).readFileSync(example, "utf8"));
  const write = (obj: unknown) => {
    const p = join(dir, `c${Math.random()}.json`);
    writeFileSync(p, JSON.stringify(obj));
    return p;
  };
  assert.throws(() => loadConfig(write({ ...base, pricePerMb: "1" })), /invalid config/);
  const { sweepTo: _, ...missing } = base;
  assert.throws(() => loadConfig(write(missing)), /sweepTo/);
  assert.throws(() => loadConfig(write({ ...base, pricePerMB: "0" })), /positive/);
  assert.throws(() => loadConfig(write({ ...base, logChunkBlocks: 5000 })), /logChunkBlocks/);
});

test("migrateConfig upgrades a config from the first installer, and only once", async () => {
  const current = JSON.parse((await import("node:fs")).readFileSync(example, "utf8"));
  const { peerRateBytesPerSec: _, ...old } = { ...current, meterIntervalSec: 2 };
  const first = migrateConfig(old);
  assert.equal(first.config.peerRateBytesPerSec, "6250000");
  assert.equal(first.config.meterIntervalSec, 1);
  assert.equal(first.changes.length, 2);
  const p = join(dir, "migrated.json");
  writeFileSync(p, JSON.stringify(first.config));
  assert.equal(loadConfig(p).peerRateBytesPerSec, 6_250_000n, "the result is a valid config");
  assert.deepEqual(migrateConfig(first.config).changes, [], "a second run changes nothing");

  // An operator who chose another interval keeps it.
  const custom = migrateConfig({ ...old, meterIntervalSec: 3 });
  assert.equal(custom.config.meterIntervalSec, 3);
});
