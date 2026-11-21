// Operator helpers, used by deploy/install.sh.
//   node src/cli.ts keystore-address <keystore>   password on stdin; prints the address it unlocks
//   node src/cli.ts check-config <config.json>     exits non-zero with the problems if it is invalid
//   node src/cli.ts migrate-config <config.json>   upgrades a config from an older installer, in place
import { readFileSync, writeFileSync } from "node:fs";
import { privateKeyToAccount } from "viem/accounts";
import { loadConfig, migrateConfig } from "./config.ts";
import { decryptKeystore } from "@payguard/protocol";

const [command, path] = process.argv.slice(2);

try {
  if (command === "keystore-address" && path) {
    // stdin, not argv: arguments are visible to every user in `ps`.
    const password = readFileSync(0, "utf8").replace(/\r?\n$/, "");
    console.log(privateKeyToAccount(decryptKeystore(readFileSync(path, "utf8"), password)).address);
  } else if (command === "migrate-config" && path) {
    const { config, changes } = migrateConfig(JSON.parse(readFileSync(path, "utf8")));
    if (changes.length) writeFileSync(path, `${JSON.stringify(config, null, 2)}\n`);
    console.log(changes.length ? `${path}: ${changes.join("; ")}` : `${path}: up to date`);
  } else if (command === "check-config" && path) {
    loadConfig(path);
    console.log(`${path}: ok`);
  } else {
    console.error("usage: cli.ts keystore-address <keystore>  (password on stdin)\n       cli.ts check-config <config.json>");
    process.exit(2);
  }
} catch (err) {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
}
