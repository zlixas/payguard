// Terminal input and the live status line.
import { createInterface } from "node:readline/promises";
import { formatUnits } from "viem";
import { BYTES_PER_MB, TUSD8_DECIMALS } from "@payguard/protocol";

/** Reads a line without echoing it (for keystore passwords). */
export function promptHidden(question: string): Promise<string> {
  const stdin = process.stdin;
  if (!stdin.isTTY) throw new Error("a terminal is needed to type the password");
  process.stdout.write(question);
  stdin.setRawMode(true);
  stdin.resume();
  stdin.setEncoding("utf8");
  return new Promise((resolve, reject) => {
    let input = "";
    const done = (fn: () => void) => {
      stdin.setRawMode(false);
      stdin.pause();
      stdin.off("data", onData);
      process.stdout.write("\n");
      fn();
    };
    const onData = (chunk: string) => {
      for (const c of chunk) {
        if (c === "\r" || c === "\n") return done(() => resolve(input));
        if (c === "\u0003") return done(() => reject(new Error("cancelled")));
        if (c === "\u007f" || c === "\b") input = input.slice(0, -1);
        else input += c;
      }
    };
    stdin.on("data", onData);
  });
}

export async function confirm(question: string): Promise<boolean> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return /^(y|yes|e|evet)$/i.test((await rl.question(`${question} [y/N] `)).trim());
  } finally {
    rl.close();
  }
}

export const tusd8 = (amount: bigint) => `${formatUnits(amount, TUSD8_DECIMALS)} tUSD8`;

export const mb = (bytes: bigint) => `${(Number(bytes) / Number(BYTES_PER_MB)).toFixed(2)} MB`;

export type Status = {
  usedBytes: bigint;
  nodeBilledBytes: bigint;
  paid: bigint;
  budget: bigint;
  elapsedSec: number;
  note?: string;
};

/** One line, redrawn in place. */
export function statusLine(s: Status): string {
  const t = `${String(Math.floor(s.elapsedSec / 60)).padStart(2, "0")}:${String(s.elapsedSec % 60).padStart(2, "0")}`;
  const parts = [
    `${t}`,
    `used ≤ ${mb(s.usedBytes)}`,
    `node billed ${mb(s.nodeBilledBytes)}`,
    `paid ${tusd8(s.paid)}`,
    `budget left ${tusd8(s.budget - s.paid)}`,
  ];
  if (s.note) parts.push(s.note);
  return parts.join("  │  ");
}

export function redraw(line: string): void {
  if (process.stdout.isTTY) process.stdout.write(`\r\x1b[2K${line}`);
  else process.stdout.write(`${line}\n`);
}
