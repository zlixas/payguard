import assert from "node:assert/strict";
import { test } from "node:test";
import { isWgKey } from "@payguard/protocol";
import { type TunnelConfig, generateWgKeyPair, renderConfig, wgPublicKeyOf } from "../src/wireguard.ts";

const hex2b64 = (h: string) => Buffer.from(h, "hex").toString("base64");

test("X25519 public keys match RFC 7748 §6.1", () => {
  const alicePriv = hex2b64("77076d0a7318a57d3c16c17251b26645df4c2f87ebc0992ab177fba51db92c2a");
  const alicePub = hex2b64("8520f0098930a754748b7ddcb43ef75a0dbf3a0d26381af4eba4a98eaa9b4e6a");
  assert.equal(wgPublicKeyOf(alicePriv), alicePub);
});

test("generated key pairs are canonical WireGuard keys that belong together", () => {
  for (let i = 0; i < 20; i++) {
    const k = generateWgKeyPair();
    assert.ok(isWgKey(k.publicKey) && isWgKey(k.privateKey));
    assert.equal(wgPublicKeyOf(k.privateKey), k.publicKey);
  }
});

const base: TunnelConfig = {
  channelId: 3n,
  privateKey: generateWgKeyPair().privateKey,
  address: "10.8.0.2",
  serverPublicKey: "b7uGf7n6BXnDl1A8we6/Q7xPjl7hpnr82owCVTD+aCk=",
  endpoint: "188.240.81.16:51820",
  dns: ["1.1.1.1", "1.0.0.1"],
};

test("the config sends IPv4 and IPv6 into the tunnel and runs no commands", () => {
  const conf = renderConfig(base);
  assert.match(conf, /^AllowedIPs = 0\.0\.0\.0\/0, ::\/0$/m);
  assert.match(conf, /^Address = 10\.8\.0\.2\/32, fd70:6775:6172:64::0:2\/128$/m);
  assert.match(conf, /^PublicKey = b7uGf7n6BXnDl1A8we6\/Q7xPjl7hpnr82owCVTD\+aCk=$/m);
  assert.match(conf, /^DNS = 1\.1\.1\.1, 1\.0\.0\.1$/m);
  assert.doesNotMatch(conf, /^(PreUp|PostUp|PreDown|PostDown|SaveConfig)/m);
});

test("values that could smuggle extra config lines are refused", () => {
  const bad: Array<Partial<TunnelConfig>> = [
    { address: "10.8.0.2\nPostUp = touch /tmp/pwned" },
    { address: "192.168.1.2" },
    { address: "10.8.0.256" },
    { endpoint: "188.240.81.16:51820\nPostUp = id" },
    { endpoint: "evil.example:51820" },
    { endpoint: "188.240.81.16:99999" },
    { dns: ["1.1.1.1\nPostUp = id"] },
    { dns: [] },
    { serverPublicKey: "not-a-key" },
  ];
  for (const b of bad) assert.throws(() => renderConfig({ ...base, ...b }), JSON.stringify(b));
});
