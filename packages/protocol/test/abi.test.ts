import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { channelVaultAbi } from "../src/abi.ts";

const artifact = new URL("../../../contracts/out/ChannelVault.sol/ChannelVault.json", import.meta.url);

test("src/abi.ts matches the Foundry build of ChannelVault", { skip: !existsSync(artifact) && "run forge build first" }, () => {
  const { abi } = JSON.parse(readFileSync(artifact, "utf8"));
  assert.deepEqual(channelVaultAbi, abi, "run `pnpm --filter @payguard/protocol gen:abi`");
});
