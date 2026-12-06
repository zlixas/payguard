// One agent container: AGENT_ID picks its row in demo/agents.json.
//   honest  → the real `payguard run` CLI with the research agent as its budgeted child process
//   forged / nopay / twokeys → the attacks in attacks.ts
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { Reporter } from "@payguard/client/report.ts";
import { forged, nopay, twokeys } from "./attacks.ts";
import { type DemoDeployment, NODE_URL, PANEL_REPORT_URL, exitUrl, files, loadRoster, readJson, topicUrl, waitForFile } from "./common.ts";

const id = process.env.AGENT_ID ?? "";
const spec = loadRoster().agents.find((a) => a.id === id);
if (!spec) {
  console.error(`unknown AGENT_ID ${JSON.stringify(id)}`);
  process.exit(2);
}

async function nodeReady(): Promise<void> {
  for (let i = 0; i < 240; i++) {
    try {
      if ((await fetch(`${NODE_URL}/v1/info`, { signal: AbortSignal.timeout(2000) })).ok) return;
    } catch {
      // not up yet
    }
    await sleep(500);
  }
  throw new Error("the node did not come up");
}

async function main() {
  await waitForFile(files.deployment);
  await waitForFile(files.node);
  await nodeReady();
  const d = readJson<DemoDeployment>(files.deployment);
  const keystore = process.env.AGENT_KEYSTORE ?? `${files.keys}/${spec!.id}.json`;
  const passwordFile = process.env.AGENT_PASSWORD_FILE ?? `${files.keys}/password`;
  const token = readFileSync(`${files.keys}/report-token`, "utf8").trim();
  process.env.PAYGUARD_REPORT_TOKEN = token;
  const exit = exitUrl(d.mode);
  if (exit) process.env.PAYGUARD_EXIT_URL = exit;
  // Attackers have no CLI output of their own: their reports double as their log.
  const echo = (e: Record<string, unknown>) => {
    const { type, ...rest } = e;
    console.log(`[${spec!.name}] ${String(type)} ${JSON.stringify(rest, (_k, v) => (typeof v === "bigint" ? v.toString() : v))}`);
  };
  const reporter = new Reporter(PANEL_REPORT_URL, spec!.id, token, spec!.role === "honest" ? undefined : echo);
  reporter.send({ type: "hello", name: spec!.name, role: spec!.role, budget: spec!.budget });

  // Stagger the starts a little, so ten open() transactions do not land in the same instant.
  await sleep(Number(spec!.id.split("-")[1]) * 700);

  if (spec!.role !== "honest") {
    const attack = { forged, nopay, twokeys }[spec!.role];
    await attack(spec!, d.mode, keystore, passwordFile, reporter);
    await reporter.flush();
    return;
  }

  const args = [
    "/app/packages/client/src/cli.ts", "run",
    "--node", NODE_URL,
    "--pin-file", files.node,
    "--deployment-file", files.deployment,
    "--keystore", keystore,
    "--password-file", passwordFile,
    "--yes",
    "--budget", spec!.budget,
    "--hours", "1",
    "--max-price", "0.01",
    "--report-url", PANEL_REPORT_URL,
    "--report-id", spec!.id,
    "--",
    "node", "/app/packages/client/examples/research-agent.ts",
  ];
  const child = spawn(process.execPath, args, {
    stdio: "inherit",
    env: {
      ...process.env,
      AGENT_NAME: `${spec!.name}`,
      AGENT_URLS: spec!.topics.map((t) => topicUrl(d.mode, t)).join(","),
      AGENT_PACE_MS: String(spec!.paceMs),
      ...(exit ? { AGENT_EXIT_URL: exit } : {}),
    },
  });
  // The panel's STOP button: payguard run treats SIGINT like Ctrl+C (goodbye, close, refund).
  const controlUrl = PANEL_REPORT_URL.replace(/\/report$/, `/control/${spec!.id}`);
  const poll = setInterval(async () => {
    try {
      const res = await fetch(controlUrl, { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(1500) });
      if (res.ok && ((await res.json()) as { stop?: boolean }).stop) {
        clearInterval(poll);
        console.log(`[${spec!.name}] STOP from the panel: asking payguard to leave now`);
        reporter.send({ type: "stop_requested" });
        child.kill("SIGINT");
      }
    } catch {
      // the panel being away never stops the agent
    }
  }, 1000);
  const code = await new Promise<number>((resolve) => child.once("exit", (c) => resolve(c ?? 1)));
  clearInterval(poll);
  await reporter.flush();
  if (code !== 0) reporter.send({ type: "error", message: `payguard run exited with ${code}` });
  process.exitCode = code;
}

main().catch((err) => {
  console.error(`[${id}] ${err instanceof Error ? err.message : String(err)}`);
  new Reporter(PANEL_REPORT_URL, id, process.env.PAYGUARD_REPORT_TOKEN).send({ type: "error", message: err instanceof Error ? err.message : String(err) });
  setTimeout(() => process.exit(1), 500);
});
