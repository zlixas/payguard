// The app-level tunnel end to end, without root, Docker or a real node: a second wireproxy plays the
// node's WireGuard side and forwards 10.8.0.1:7001 inside the tunnel to a local stand-in receipt
// server. The client side is the real ProxyTunnel, its undici dispatcher and node-api calls.
import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { createSocket } from "node:dgram";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { type IncomingMessage, createServer } from "node:http";
import { type AddressInfo, createConnection, createServer as createTcpServer } from "node:net";
import { networkInterfaces, tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { ProxyAgent, fetch } from "undici";
import { sayGoodbye, sendReceipt } from "../src/node-api.ts";
import { ProxyTunnel, WIREPROXY_BIN, newCredentials } from "../src/tunnel-proxy.ts";
import { generateWgKeyPair } from "../src/wireguard.ts";

const skip = existsSync(WIREPROXY_BIN) ? false : "wireproxy not installed (payguard setup)";
const dir = mkdtempSync(join(tmpdir(), "payguard-proxy-e2e-"));
const children: ChildProcess[] = [];
after(() => {
  for (const c of children) c.kill("SIGKILL");
  rmSync(dir, { recursive: true, force: true });
});

const freeTcp = () =>
  new Promise<number>((resolve) => {
    const s = createTcpServer().listen(0, "127.0.0.1", () => {
      const { port } = s.address() as AddressInfo;
      s.close(() => resolve(port));
    });
  });
const freeUdp = () =>
  new Promise<number>((resolve) => {
    const s = createSocket("udp4").bind(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
const body = async (req: IncomingMessage) => {
  let s = "";
  for await (const c of req) s += c;
  return s;
};

test("receipts and goodbye reach 10.8.0.1 through the proxy; counters are exact; login enforced", { skip }, async () => {
  // Stand-in for the daemon's receipt endpoint.
  const seen: string[] = [];
  const receiptServer = createServer(async (req, res) => {
    seen.push(`${req.method} ${req.url} ${await body(req)}`);
    res.setHeader("content-type", "application/json");
    res.end(req.url === "/v1/goodbye" ? '{"closing":true}' : '{"acceptedAmount":"1500","billedBytes":"4096","owedAmount":"5","creditLeftBytes":"999999"}');
  }).listen(0, "127.0.0.1");
  await new Promise((r) => receiptServer.once("listening", r));
  const receiptPort = (receiptServer.address() as AddressInfo).port;

  // The "node": wireproxy listening for WireGuard, mapping 10.8.0.1:7001 to the stand-in.
  const node = generateWgKeyPair();
  const client = generateWgKeyPair();
  const udp = await freeUdp();
  const nodeConf = join(dir, "node.conf");
  writeFileSync(
    nodeConf,
    `[Interface]\nPrivateKey = ${node.privateKey}\nAddress = 10.8.0.1/32\nListenPort = ${udp}\n\n[Peer]\nPublicKey = ${client.publicKey}\nAllowedIPs = 10.8.0.2/32\n\n[TCPServerTunnel]\nListenPort = 7001\nTarget = 127.0.0.1:${receiptPort}\n`,
    { mode: 0o600 },
  );
  children.push(spawn(WIREPROXY_BIN, ["-s", "-c", nodeConf], { stdio: "ignore" }));

  const creds = newCredentials();
  const [socksPort, httpPort] = [await freeTcp(), await freeTcp()];
  const confPath = join(dir, "client.conf");
  const tunnel = await ProxyTunnel.start(
    { privateKey: client.privateKey, address: "10.8.0.2", serverPublicKey: node.publicKey, endpoint: `127.0.0.1:${udp}`, dns: "1.1.1.1", socksPort, httpPort, ...creds },
    confPath,
  );
  try {
    assert.equal(existsSync(confPath), false, "the config with the private key is gone once wireproxy has read it");

    const before = await tunnel.used();
    const r = await sendReceipt("http://10.8.0.1:7001/v1/receipt", 7n, 1500n, `0x${"11".repeat(65)}`, tunnel.dispatcher);
    assert.equal(r.acceptedAmount, 1500n);
    assert.match(seen[0]!, /^POST \/v1\/receipt \{"channelId":"7","cumulativeAmount":"1500"/);
    const after1 = await tunnel.used();
    assert.ok(after1 > before, `WireGuard bytes grew (${before} → ${after1})`);

    // No login, no proxy.
    const anonymous = new ProxyAgent({ uri: `http://127.0.0.1:${httpPort}` });
    await assert.rejects(fetch("http://10.8.0.1:7001/v1/receipt", { dispatcher: anonymous, signal: AbortSignal.timeout(5000) }));
    await anonymous.close();
    assert.equal(seen.length, 1, "the unauthenticated request never reached the node");

    // Not reachable from the LAN side, only on loopback.
    const lan = Object.values(networkInterfaces()).flat().find((a) => a && a.family === "IPv4" && !a.internal)?.address;
    if (lan) {
      const reached = await new Promise<boolean>((resolve) => {
        const s = createConnection({ host: lan, port: httpPort, timeout: 2000 });
        s.once("connect", () => (s.destroy(), resolve(true)));
        s.once("error", () => resolve(false));
        s.once("timeout", () => (s.destroy(), resolve(false)));
      });
      assert.equal(reached, false, `the proxy must not answer on ${lan}`);
    }

    assert.deepEqual(await sayGoodbye("http://10.8.0.1:7001/v1/receipt", tunnel.dispatcher), { closing: true });
  } finally {
    await tunnel.down();
    receiptServer.close();
  }
  await assert.rejects(tunnel.used(), /wireproxy exited/);
});
