// Entry point: node src/main.ts [config path]   (default /etc/payguard/daemon.json)
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { privateKeyToAccount } from "viem/accounts";
import { Chain } from "./chain.ts";
import { loadConfig } from "./config.ts";
import { publicServer, receiptServer } from "./http.ts";
import { decryptKeystore, readPasswordFile } from "@payguard/protocol";
import { jsonLogger } from "./log.ts";
import { Service } from "./service.ts";
import { Store } from "./store.ts";
import { WgCli } from "./wg.ts";

const log = jsonLogger();

async function main(): Promise<void> {
  const config = loadConfig(process.argv[2] ?? process.env.PAYGUARD_CONFIG ?? "/etc/payguard/daemon.json");

  // systemd LoadCredentialEncrypted= puts the decrypted password here, readable only by this service.
  const credentials = process.env.CREDENTIALS_DIRECTORY;
  const passwordFile = credentials ? join(credentials, "node-keystore-password") : config.keystorePasswordFile;
  if (!passwordFile) throw new Error("no keystore password: set up the systemd credential or keystorePasswordFile");
  const account = privateKeyToAccount(decryptKeystore(readFileSync(config.keystorePath, "utf8"), readPasswordFile(passwordFile)));

  const ctx = { chainId: config.chainId, vault: config.vault };
  mkdirSync(config.dataDir, { recursive: true, mode: 0o700 });
  const store = Store.open(join(config.dataDir, "daemon.db"), ctx, join(config.dataDir, "receipts"));
  const chain = new Chain({ rpcUrl: config.rpcUrl, chainId: config.chainId, vault: config.vault, token: config.token, account });
  const service = new Service({
    config: {
      token: config.token,
      deployBlock: config.deployBlock,
      confirmations: config.confirmations,
      logChunkBlocks: config.logChunkBlocks,
      pricePerMB: config.pricePerMB,
      creditBytes: config.creditBytes,
      meterIntervalSec: config.meterIntervalSec,
      peerRateBytesPerSec: config.peerRateBytesPerSec,
      timing: {
        closeMarginSec: config.closeMarginSec,
        minSessionSec: config.minSessionSec,
        clockToleranceSec: config.clockToleranceSec,
      },
      alarmBeforeExpirySec: config.alarmBeforeExpirySec,
      replaceAfterSec: config.replaceAfterSec,
      maxPeers: config.maxPeers,
      wgEndpoint: config.wgEndpoint,
      receiptUrl: config.receiptUrl,
      sweepTo: config.sweepTo,
      sweepThreshold: config.sweepThreshold,
      lowGasWarnWei: config.lowGasWarnWei,
    },
    ctx,
    store,
    wg: new WgCli(config.wgInterface),
    chain,
    log,
  });

  await service.start();

  const stops = [
    loop("meter", config.meterIntervalSec * 1000, () => service.meterTick()),
    loop("events", config.pollIntervalSec * 1000, () => service.syncEvents()),
    loop("settle", config.pollIntervalSec * 1000, () => service.settle()),
  ];
  const limits = { sessionRatePerMin: config.sessionRatePerMin, receiptRatePerSec: config.receiptRatePerSec };
  const servers = [
    publicServer(service, limits, log).listen(config.publicListen.port, config.publicListen.host),
    receiptServer(service, limits, log).listen(config.receiptListen.port, config.receiptListen.host),
  ];
  log.info("listening", { public: config.publicListen, receipts: config.receiptListen });

  const shutdown = (signal: string) => {
    log.info("shutting down", { signal });
    for (const stop of stops) stop();
    for (const server of servers) server.close();
    // Peers stay in wg0: a restart must not cut users off. Their state is all in the database.
    setTimeout(() => {
      store.close();
      process.exit(0);
    }, 1000).unref();
  };
  process.once("SIGTERM", () => shutdown("SIGTERM"));
  process.once("SIGINT", () => shutdown("SIGINT"));
}

/** Runs `fn` every `intervalMs`, never overlapping itself; errors are logged and the loop goes on. */
function loop(name: string, intervalMs: number, fn: () => Promise<void>): () => void {
  let timer: NodeJS.Timeout | undefined;
  let stopped = false;
  const tick = async () => {
    try {
      await fn();
    } catch (err) {
      log.error(`${name} loop failed`, { err: String(err) });
    }
    if (!stopped) timer = setTimeout(tick, intervalMs);
  };
  timer = setTimeout(tick, 0);
  return () => {
    stopped = true;
    clearTimeout(timer);
  };
}

main().catch((err) => {
  log.error("fatal", { err: err instanceof Error ? err.message : String(err) });
  process.exit(1);
});
