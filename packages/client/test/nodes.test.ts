import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { getAddress } from "viem";
import { isWgKey } from "@payguard/protocol";
import { loadPin } from "../src/network.ts";
import { PINNED_NODES, findPinnedNode } from "../src/nodes.ts";

const readme = readFileSync(new URL("../../../README.md", import.meta.url), "utf8");

test("every pinned value is published in README.md", () => {
  for (const n of PINNED_NODES) {
    for (const value of [n.url, n.wgPublicKey, n.provider, n.endpoint]) {
      assert.ok(readme.includes(`\`${value}\``), `README.md does not show ${value}`);
    }
  }
});

test("pins are well-formed", () => {
  for (const n of PINNED_NODES) {
    assert.ok(isWgKey(n.wgPublicKey));
    assert.equal(getAddress(n.provider), n.provider);
    assert.match(n.url, /^https:\/\//);
    assert.match(n.endpoint, /^\d+\.\d+\.\d+\.\d+:\d+$/);
  }
});

test("the shut-down first node is no longer a built-in pin", () => {
  assert.equal(findPinnedNode("https://188-240-81-16.sslip.io"), undefined);
  assert.equal(findPinnedNode("https://188-240-81-16.sslip.io/"), undefined);
});

test("a pin file matches its url with a trailing slash and nothing else", () => {
  const dir = mkdtempSync(join(tmpdir(), "pg-pin-"));
  try {
    const file = join(dir, "pin.json");
    writeFileSync(file, JSON.stringify({
      url: "https://node.example",
      provider: "0x1CDf3FEF634C1c1607d8B7Fd7C373DA8Ef1EC236",
      wgPublicKey: Buffer.alloc(32, 7).toString("base64"),
      endpoint: "203.0.113.10:51820",
    }));
    assert.ok(loadPin("https://node.example/", file));
    assert.equal(loadPin("http://node.example", file), undefined);
    assert.equal(loadPin("https://node.example.evil.example", file), undefined);
    assert.equal(loadPin("https://node.example", undefined), undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
