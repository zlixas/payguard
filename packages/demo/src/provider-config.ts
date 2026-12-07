// Run by the provider container's entrypoint before the daemon starts:
//   node provider-config.ts <wg public key> <keystore> <password file>
// Writes the daemon's config (/state/daemon.json) and the pin the agents check the node against
// (/shared/node.json). The demo node is the real daemon with demo settings, not a mock.
import { readFileSync, writeFileSync } from "node:fs";
import { privateKeyToAccount } from "viem/accounts";
import { decryptKeystore, isWgKey, readPasswordFile } from "@payguard/protocol";
import { type DemoDeployment, DEMO_PRICE_PER_MB, IP, NODE_URL, files, readJson } from "./common.ts";

const [wgPublicKey, keystorePath, passwordFile] = process.argv.slice(2);
if (!wgPublicKey || !isWgKey(wgPublicKey) || !keystorePath || !passwordFile) {
  console.error("usage: provider-config.ts <wg public key> <keystore> <password file>");
  process.exit(2);
}
const state = process.env.DEMO_STATE ?? "/state";
const d = readJson<DemoDeployment>(files.deployment);
const provider = privateKeyToAccount(decryptKeystore(readFileSync(keystorePath, "utf8"), readPasswordFile(passwordFile))).address;
const expected = process.env.DEMO_NODE_ADDRESS;
if (expected && expected.toLowerCase() !== provider.toLowerCase()) {
  console.error(`[provider] the keystore unlocks ${provider}, but DEMO_NODE_ADDRESS is ${expected}`);
  process.exit(1);
}

const config = {
  chainId: d.chainId,
  rpcUrl: d.rpcUrl,
  vault: d.vault,
  token: d.token,
  deployBlock: d.deployBlock,
  confirmations: d.mode === "offline" ? 0 : 2,
  logChunkBlocks: 900,
  pollIntervalSec: 2,
  keystorePath,
  keystorePasswordFile: passwordFile,
  sweepTo: d.sweepTo,
  sweepThreshold: "1000000000000", // no sweeping during the demo: the panel shows earnings on the node
  lowGasWarnWei: "1000000000000000",
  pricePerMB: DEMO_PRICE_PER_MB.toString(),
  creditBytes: "1000000",
  meterIntervalSec: 1,
  peerRateBytesPerSec: "1250000", // 10 Mbit/s: slow enough to watch, and a small credit risk
  closeMarginSec: 900,
  minSessionSec: 900,
  clockToleranceSec: 60,
  alarmBeforeExpirySec: 300,
  replaceAfterSec: 60,
  maxPeers: 50,
  wgInterface: "wg0",
  wgEndpoint: `${IP.provider}:51820`,
  publicListen: { host: "0.0.0.0", port: 7000 },
  receiptListen: { host: "10.8.0.1", port: 7001 },
  receiptUrl: "http://10.8.0.1:7001/v1/receipt",
  sessionRatePerMin: 120,
  receiptRatePerSec: 50,
  dataDir: `${state}/data`,
};
writeFileSync(`${state}/daemon.json`, `${JSON.stringify(config, null, 2)}\n`);
writeFileSync(files.node, `${JSON.stringify({ url: NODE_URL, provider, wgPublicKey, endpoint: `${IP.provider}:51820` }, null, 2)}\n`);
console.log(`[provider] ${provider}, WireGuard ${wgPublicKey}, price ${Number(DEMO_PRICE_PER_MB) / 1e6} tUSD8/MB (demo price)`);
