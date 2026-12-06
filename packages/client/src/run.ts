// payguard run: one budgeted child process (an agent, curl, a crawler) whose traffic goes through the
// node. The proxy settings and a status URL are given to that process only, never to the shell.
import { type ChildProcess, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { type Server, createServer } from "node:http";
import { type AddressInfo } from "node:net";
import { type LiveStatus } from "./payloop.ts";

/**
 * Serves the live numbers to the child at http://127.0.0.1:<port>/<token>/status. The random token
 * in the path keeps other local processes and web pages from reading them.
 */
export class StatusServer {
  readonly url: string;
  private readonly server: Server;
  private latest: LiveStatus | undefined;

  private constructor(server: Server, url: string) {
    this.server = server;
    this.url = url;
  }

  static async start(): Promise<StatusServer> {
    const token = randomBytes(16).toString("hex");
    let self: StatusServer | undefined;
    const server = createServer((req, res) => {
      if (req.method !== "GET" || req.url !== `/${token}/status`) {
        res.writeHead(404).end();
        return;
      }
      const s = self?.latest;
      res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
      res.end(
        JSON.stringify(
          // null until the first metering tick (JSON.stringify(undefined) would send an empty body)
          s === undefined
            ? null
            : {
                receipts: s.receipts,
                usedBytes: s.usedBytes.toString(),
                nodeBilledBytes: s.nodeBilledBytes.toString(),
                paid: s.paid.toString(),
                budget: s.budget.toString(),
                budgetLeft: (s.budget - s.paid).toString(),
                pricePerMB: s.pricePerMB.toString(),
                elapsedSec: s.elapsedSec,
              },
        ),
      );
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    self = new StatusServer(server, `http://127.0.0.1:${(server.address() as AddressInfo).port}/${token}/status`);
    return self;
  }

  update(s: LiveStatus): void {
    this.latest = s;
  }

  close(): Promise<void> {
    return new Promise((resolve) => this.server.close(() => resolve()));
  }
}

/** Starts the child with the extra environment; its output goes straight to this terminal. */
export function startChild(argv: readonly string[], env: Record<string, string>): ChildProcess {
  const [cmd, ...args] = argv;
  if (!cmd) throw new Error("payguard run needs a command after --");
  return spawn(cmd, args, { stdio: "inherit", env: { ...process.env, ...env } });
}

/** SIGTERM, then SIGKILL after `graceMs`. Resolves with how the child ended. */
export function stopChild(child: ChildProcess, graceMs = 5000): Promise<string> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve(describeExit(child));
  return new Promise((resolve) => {
    const timer = setTimeout(() => child.kill("SIGKILL"), graceMs);
    child.once("exit", () => {
      clearTimeout(timer);
      resolve(describeExit(child));
    });
    child.kill("SIGTERM");
  });
}

export function describeExit(child: ChildProcess): string {
  return child.signalCode ? `killed by ${child.signalCode}` : `exit code ${child.exitCode}`;
}
