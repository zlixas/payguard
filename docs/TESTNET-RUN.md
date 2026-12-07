# Testnet run, 7 December 2026

Notes for the README: one real run of the Docker demo (`./demo/up.sh testnet`) on QDay Aevum Testnet
(chainId 44005), 20:49–21:03 TR. Vault `0x5fCdAB157513586c3F9eD50d47dE53D5F7096cc6`, tUSD8
`0x456569838f1d43009A91ebA4263147Afd7233483`, demo node
[`0x2Da8D0Cc0B9a44AC9Fa4c098508D59F6C704EE84`](https://explorer-test.qday.info/address/0x2Da8D0Cc0B9a44AC9Fa4c098508D59F6C704EE84).
Demo price 0.01 tUSD8/MB (a demo price; the real price is set by each provider). Honest agents browsed
Wikipedia through the node's WireGuard tunnel.

## Totals

- **153 off-chain payments (signed receipts) → 19 on-chain transactions** (10 opens, 9 closes; Mallory's
  channel is refunded after expiry).
- 45.27 MB carried; the node earned **0.451286 tUSD8** from 9 settled channels (0.432953 while the panel ran, plus Trudy's
  0.018333 when the node closed her channel); 0.048714 tUSD8 refunded on close.
- Gas used 2,570,174; the same 153 payments as plain token transfers would have cost 6,958,287 (≈2.7× more).
- 7/7 honest receipts match the chain's `ChannelClosed` events; 3/3 attacks blocked.
- Every transaction below succeeded (checked on the explorer and its API). The vault's source is verified
  on the explorer, so opens show as `open`.

## Channels

| Agent | Role | Channel | Used | Receipts | Paid (tUSD8) | Refunded | Status | Open tx | Close tx |
|---|---|---|---|---|---|---|---|---|---|
| Ada | honest | #3 | 7.53 MB | 30 | 0.079006 | 0.000994 | settled | [0x502d221a…](https://explorer-test.qday.info/tx/0x502d221a27d7c4fc459386d3e039cc2e486060872cfa255893706fde072deeaf) | [0xf7ba8b82…](https://explorer-test.qday.info/tx/0xf7ba8b8247986323a4436bfdb852454fd77b473475133b1ad9c59ff4518e15b5) |
| Grace | honest | #4 | 6.55 MB | 23 | 0.06762 | 0.00238 | settled | [0x98847161…](https://explorer-test.qday.info/tx/0x98847161362ef4b5e450d56dcb7889dd7fbdf6c03361031f81264e23bb7e0920) | [0xff2a8c12…](https://explorer-test.qday.info/tx/0xff2a8c124ca5d03ac2ed1a326ddea077e1d17d8408d1cd9e049e15d0871c93e4) |
| Alan | honest | #5 | 5.56 MB | 19 | 0.058115 | 0.001885 | settled | [0x953d1a7e…](https://explorer-test.qday.info/tx/0x953d1a7e721b1a3db0e2f742e0b452e87b035899e5903d84b488e69ba4ea5943) | [0xf0257c55…](https://explorer-test.qday.info/tx/0xf0257c55aae89d9c66dd2738392fca3982c8d0467ac9132e98393e1cbf2ec9bb) |
| Barbara | honest | #7 | 5.51 MB | 16 | 0.056419 | 0.003581 | settled | [0xbe1d2c62…](https://explorer-test.qday.info/tx/0xbe1d2c62b7f2ee7bf012665cd45528dea2107039f8da4a301b71fb1f78b2ffb7) | [0x7c632672…](https://explorer-test.qday.info/tx/0x7c632672f87eec57603b09fb0983e409e5c06afe479191d68ee160e52a1bf504) |
| Claude | honest | #8 | 4.5 MB | 17 | 0.049876 | 0.000124 | settled | [0x4c31f637…](https://explorer-test.qday.info/tx/0x4c31f6379ee3b26a99cf70a79758f7c966fb09149d56f5f578bd5274fe74bebd) | [0x513612bf…](https://explorer-test.qday.info/tx/0x513612bfaa88c009ccabe687d57d4f72d03916d7d70ab78b8f8e0710050b7c2a) |
| Edsger | honest | #6 | 4.5 MB | 17 | 0.047389 | 0.002611 | settled | [0xd8905ae6…](https://explorer-test.qday.info/tx/0xd8905ae649844ce85bf45caad39de90eeb281eae6dbbca42dd048bb662f39338) | [0xd0c11f43…](https://explorer-test.qday.info/tx/0xd0c11f437f5c0fb105edfad7f705fd3b56289ec5ab9a132d0b9dd90ad8e21b2d) |
| Hedy | honest | #10 | 4.51 MB | 17 | 0.049255 | 0.000745 | settled | [0x903267cc…](https://explorer-test.qday.info/tx/0x903267cc387593e1b82cb105c0321cb08941637d942f6ccae33218742dd8ff80) | [0x721ed089…](https://explorer-test.qday.info/tx/0x721ed0899d33707548037a5a15ab65b6d1bc315bf7f6d29fc47f8ffcb015d450) |
| Mallory | forged | #11 | 1.41 MB | 0 | — | — | CUT OFF | [0x1adfb468…](https://explorer-test.qday.info/tx/0x1adfb4681d95970c036e31a64a844d8a41a3b948ca4d4f6a7fef72b97c98bf8e) | — |
| Trudy | nopay | #12 | 3.18 MB | 6 | 0.018333 | 0.031667 | CUT OFF, closed by the node | [0xc879f4e0…](https://explorer-test.qday.info/tx/0xc879f4e0a676ddd30b49205c7ed475e16acebdb0cd1972fc06fd29d09c9d982b) | [0xcc049ae0…](https://explorer-test.qday.info/tx/0xcc049ae0e74362ddd6eb77295348a9595c0a707958018bf1cdb42aca9be643c1) |
| Eve | twokeys | #9 | 2.03 MB | 8 | 0.025273 | 0.004727 | settled | [0xc6b0b2e2…](https://explorer-test.qday.info/tx/0xc6b0b2e28ebcbf83109f075d4f23bca195f3d28259b15ffaea57af2feedfa072) | [0x4f0c9bd6…](https://explorer-test.qday.info/tx/0x4f0c9bd64ed2432f96fc7991fed3c60b1931a2cfd82f9bc50e3432ef633ec62a) |

## Attacks

- **Mallory** (forged receipts): 5 receipts refused with `bad_signature` (stranger's key, amount
  changed after signing, high-s copy). Cut off after 1.41 MB with nothing paid; the provider's loss is
  bounded by the 1 MB credit plus 2 s at the peer rate. Her 0.03 deposit is refundable to her after expiry.
- **Trudy** (stops paying): paid 6 receipts (0.018333), then stopped; cut off, and her reconnect was
  refused with `debt_unpaid`. The node closed channel #12 by itself with her last valid receipt, 15 minutes
  before expiry: 0.018333 to the node, 0.031667 back to her.
- **Eve** (second WireGuard key on the same channel): refused with `channel_bound_to_other_key`, then
  settled honestly on #9.

## Screenshots

- [Panel](img/testnet-panel.png)
- [Honest receipt (Ada)](img/testnet-receipt-honest.png)
- [Rejected receipt (Mallory)](img/testnet-receipt-attacker.png)
- [Session receipt](img/testnet-receipt-session.png)

## Still open

- Mallory #11: refund after expiry (21:49 TR).
- Leftover balances (`collect.ts`) to be collected to the provider `0x1CDf3FEF634C1c1607d8B7Fd7C373DA8Ef1EC236`.
