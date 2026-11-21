import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { type ProxyConfig, PROXY_HOST, assertWireproxy, installWireproxy, newCredentials, parseMetrics, renderProxyConfig } from "../src/tunnel-proxy.ts";
import { generateWgKeyPair } from "../src/wireguard.ts";

const dir = mkdtempSync(join(tmpdir(), "payguard-proxy-unit-"));
after(() => rmSync(dir, { recursive: true, force: true }));

const base: ProxyConfig = {
  privateKey: generateWgKeyPair().privateKey,
  address: "10.8.0.2",
  serverPublicKey: "b7uGf7n6BXnDl1A8we6/Q7xPjl7hpnr82owCVTD+aCk=",
  endpoint: "188.240.81.16:51820",
  dns: "1.1.1.1",
  socksPort: 1080,
  httpPort: 1081,
  username: "pg",
  password: "0123456789abcdef0123456789abcdef",
};

test("the proxies listen on 127.0.0.1 only, behind a login", () => {
  const conf = renderProxyConfig(base);
  const binds = [...conf.matchAll(/^BindAddress = (.+)$/gm)].map((m) => m[1]);
  assert.deepEqual(binds, ["127.0.0.1:1080", "127.0.0.1:1081"]);
  assert.equal(PROXY_HOST, "127.0.0.1");
  assert.equal([...conf.matchAll(/^Username = pg$/gm)].length, 2);
  assert.equal([...conf.matchAll(/^Password = 0123456789abcdef0123456789abcdef$/gm)].length, 2);
  assert.doesNotMatch(conf, /^\[(TCPServerTunnel|TCPClientTunnel|STDIOTunnel|sni)\]/im, "nothing but the two proxies");
});

test("per-session credentials are random and config-safe", () => {
  const a = newCredentials();
  const b = newCredentials();
  assert.notEqual(a.password, b.password);
  assert.match(a.password, /^[0-9a-f]{32}$/);
});

test("values that could add lines or sections, or bad ports, are refused", () => {
  const bad: Array<Partial<ProxyConfig>> = [
    { address: "10.8.0.2\n[TCPServerTunnel]" },
    { endpoint: "188.240.81.16:51820\nListenPort = 1" },
    { endpoint: "node.example:51820" },
    { dns: "1.1.1.1\n[Socks5]" },
    { password: "abc def" },
    { password: "abc\nBindAddress = 0.0.0.0:1080" },
    { username: "" },
    { socksPort: 80 },
    { httpPort: 70000 },
    { httpPort: 1080 },
    { serverPublicKey: "nope" },
  ];
  for (const b of bad) assert.throws(() => renderProxyConfig({ ...base, ...b }), JSON.stringify(b));
});

test("parseMetrics reads the encrypted byte counters from wireproxy's UAPI dump", () => {
  const dump = [
    "private_key=REDACTED",
    "listen_port=0",
    "public_key=6fd6b1fdb5e8ce5c0c86f4a62a5c6d1b0a0f2a2c9e9b3e1b6b0f2b6a3e4f5a6b",
    "endpoint=188.240.81.16:51820",
    "last_handshake_time_sec=1795250000",
    "last_handshake_time_nsec=1234",
    "tx_bytes=5052",
    "rx_bytes=2916",
    "persistent_keepalive_interval=25",
    "allowed_ip=0.0.0.0/0",
    "protocol_version=1",
    "",
  ].join("\n");
  assert.deepEqual(parseMetrics(dump), { rx: 2916n, tx: 5052n, lastHandshakeSec: 1795250000 });
  assert.throws(() => parseMetrics("listen_port=0\n"), /no peer/);
});

test("setup installs only a download whose sha256 matches the pin", async () => {
  // A stand-in "release": a tarball with a wireproxy that prints the pinned version.
  const src = join(dir, "src");
  execFileSync("mkdir", ["-p", src]);
  writeFileSync(join(src, "wireproxy"), "#!/bin/sh\necho 'wireproxy, version 1.1.3'\n", { mode: 0o755 });
  execFileSync("tar", ["-czf", join(dir, "release.tar.gz"), "-C", src, "wireproxy"]);
  const archive = readFileSync(join(dir, "release.tar.gz"));
  const good = createHash("sha256").update(archive).digest("hex");
  const server = createServer((_req, res) => res.end(archive)).listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/wireproxy.tar.gz`;
  try {
    const refused = join(dir, "bin-refused", "wireproxy");
    await assert.rejects(installWireproxy(refused, { url, sha256: "00".repeat(32) }), /refusing the download/);
    assert.equal(existsSync(refused), false, "nothing installed after a hash mismatch");

    const ok = join(dir, "bin-ok", "wireproxy");
    await installWireproxy(ok, { url, sha256: good });
    await assertWireproxy(ok);
  } finally {
    server.close();
  }
});
