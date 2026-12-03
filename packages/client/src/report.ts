// Optional live reports to the demo panel (payguard run --report-url). Fire-and-forget: the panel
// being slow or gone never slows down or stops payment.
import { fetch } from "undici";

export type ReportEvent = Record<string, unknown> & { type: string };

export class Reporter {
  private readonly url: string | undefined;
  private readonly id: string;
  private readonly token: string | undefined;
  private lastStatusMs = 0;
  private readonly inFlight = new Set<Promise<unknown>>();

  private readonly echo: ((event: ReportEvent) => void) | undefined;

  constructor(url: string | undefined, id: string, token = process.env.PAYGUARD_REPORT_TOKEN, echo?: (event: ReportEvent) => void) {
    this.url = url;
    this.id = id;
    this.token = token;
    this.echo = echo;
  }

  send(event: ReportEvent): void {
    if (event.type !== "status") this.echo?.(event);
    if (!this.url) return;
    const body = JSON.stringify({ id: this.id, at: Date.now(), ...event }, (_k, v) => (typeof v === "bigint" ? v.toString() : v));
    const sent = fetch(this.url, {
      method: "POST",
      headers: { "content-type": "application/json", ...(this.token ? { authorization: `Bearer ${this.token}` } : {}) },
      body,
      signal: AbortSignal.timeout(2000),
    })
      .catch(() => undefined)
      .finally(() => this.inFlight.delete(sent));
    this.inFlight.add(sent);
  }

  /** Waits for the reports still on their way (at most their 2 s timeout). */
  async flush(): Promise<void> {
    await Promise.all([...this.inFlight]);
  }

  /** At most one status report per second. */
  status(event: Omit<ReportEvent, "type">): void {
    const now = Date.now();
    if (now - this.lastStatusMs < 1000) return;
    this.lastStatusMs = now;
    this.send({ type: "status", ...event });
  }
}
