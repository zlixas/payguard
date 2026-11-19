import assert from "node:assert/strict";
import { test } from "node:test";
import { WgCli, parseTransfer } from "../src/wg.ts";

const A = "HIgo9xNzJMWLKASShiTqIybxZ0U3wGLiUeJ1PKf8ykw=";
const B = "xTIBA5rboUvnH4htodjb6e697QjLERt1NAB4mZqp8Dg=";

function recorder(stdout = "") {
  const calls: Array<readonly string[]> = [];
  const run = async (file: string, args: readonly string[]) => {
    calls.push([file, ...args]);
    return stdout;
  };
  return { calls, run };
}

test("parseTransfer reads one line per peer", () => {
  const m = parseTransfer(`${A}\t1024\t2048\n${B}\t0\t0\n`);
  assert.deepEqual(m.get(A), { rx: 1024n, tx: 2048n });
  assert.deepEqual(m.get(B), { rx: 0n, tx: 0n });
  assert.equal(parseTransfer("").size, 0);
});

test("parseTransfer refuses anything unexpected instead of billing garbage", () => {
  for (const bad of [`${A}\t-1\t0`, `${A}\t1`, `nokey\t1\t2`, `${A}\t1\t2\t3`, `${A}\t1.5\t2`]) {
    assert.throws(() => parseTransfer(bad), /unexpected/, bad);
  }
});

test("addPeer and removePeer run exactly the expected wg commands", async () => {
  const { calls, run } = recorder();
  const wg = new WgCli("wg0", run);
  await wg.addPeer(A, "10.8.0.2");
  await wg.removePeer(A);
  assert.deepEqual(calls, [
    ["wg", "set", "wg0", "peer", A, "allowed-ips", "10.8.0.2/32"],
    ["wg", "set", "wg0", "peer", A, "remove"],
  ]);
});

test("nothing that is not a key or a tunnel address reaches the command line", async () => {
  const { calls, run } = recorder();
  const wg = new WgCli("wg0", run);
  const badKeys = ["--help", `${A} remove`, "", A.replace("=", "")];
  for (const key of badKeys) {
    await assert.rejects(wg.addPeer(key, "10.8.0.2"));
    await assert.rejects(wg.removePeer(key));
  }
  for (const ip of ["10.8.0.2/0", "0.0.0.0", "10.8.0.256", "10.8.0.2 ", "192.168.1.1", "10.8.0.2,0.0.0.0/0"]) {
    await assert.rejects(wg.addPeer(A, ip), /invalid tunnel address/, ip);
  }
  assert.throws(() => new WgCli("wg0; reboot", run));
  assert.deepEqual(calls, []);
});

test("peers and publicKey parse wg show output", async () => {
  assert.deepEqual(await new WgCli("wg0", recorder(`${A}\n${B}\n`).run).peers(), new Set([A, B]));
  assert.equal(await new WgCli("wg0", recorder(`${A}\n`).run).publicKey(), A);
  await assert.rejects(new WgCli("wg0", recorder("garbage\n").run).publicKey());
});
