import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { getAddress } from "viem";
import { isWgKey } from "@payguard/protocol";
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

test("lookup tolerates a trailing slash and nothing else", () => {
  assert.ok(findPinnedNode("https://188-240-81-16.sslip.io/"));
  assert.equal(findPinnedNode("http://188-240-81-16.sslip.io"), undefined);
  assert.equal(findPinnedNode("https://188-240-81-16.sslip.io.evil.example"), undefined);
});
