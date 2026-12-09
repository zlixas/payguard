# Testnet run 2, 9 December 2026 (demo video)

The second real run of the Docker demo on QDay Aevum Testnet (chainId 44005), recorded for the demo
video. It was started with `PANEL_PORT=8088 ./demo/up.sh testnet --wait`: the chain connection, the node
and the panel came up first, and the agents started on Enter at **15:17:09 TR**. Every honest channel was
settled by 15:19:12. Same vault, token and demo node as [run 1](TESTNET-RUN.md):
vault `0x5fCdAB157513586c3F9eD50d47dE53D5F7096cc6`, tUSD8 `0x456569838f1d43009A91ebA4263147Afd7233483`,
demo node [`0x2Da8D0Cc0B9a44AC9Fa4c098508D59F6C704EE84`](https://explorer-test.qday.info/address/0x2Da8D0Cc0B9a44AC9Fa4c098508D59F6C704EE84).
Demo price 0.01 tUSD8/MB. Honest agents browsed Wikipedia through the node's WireGuard tunnel.

What changed since run 1: Claude had a larger budget (0.10 tUSD8) and a slower pace (4 s between pages),
so that it was still running when the other agents were done, and it was stopped with the panel's
**STOP** button on camera.

## Totals

- **143 off-chain payments (signed receipts) → 19 on-chain transactions** (10 opens, 9 closes). 18 of
  them happened during the session; the 19th is Trudy's close by the node (see below). Mallory's channel
  has nothing to close and is refunded to her after expiry.
- 43.04 MB carried. The node earned **0.425088 tUSD8** from 9 settled channels (0.404113 during the
  session, plus Trudy's 0.020975); 0.124912 tUSD8 was refunded on close.
- Gas used during the session: 2,399,274. The same 143 payments as plain token transfers would have
  cost 6,503,497 (≈2.7× more). With Trudy's close: 2,485,371 (≈2.6×).
- 7/7 honest receipts match the chain's `ChannelClosed` events; 3/3 attacks blocked.
- All 19 transactions below succeeded: each explorer page opens, and the explorer API reports
  `success` with method `open` or `close`.

## Channels

| Agent | Role | Channel | Used | Receipts | Paid (tUSD8) | Refunded | Closed because | Open tx | Close tx |
|---|---|---|---|---|---|---|---|---|---|
| Ada | honest | #14 | 7.54 MB | 29 | 0.077797 | 0.002203 | budget used | [0x2642fd3f…](https://explorer-test.qday.info/tx/0x2642fd3fbca3f2ad8a1a04b059e509fcc46849c6c2399e15733ee250b99cf3e7) | [0x6dbf23ef…](https://explorer-test.qday.info/tx/0x6dbf23ef803fcd79020fe155111f79baf784925af8db722e5eedaf4468341187) |
| Grace | honest | #15 | 6.56 MB | 23 | 0.067756 | 0.002244 | budget used | [0xd47d1a77…](https://explorer-test.qday.info/tx/0xd47d1a77f9863adb6057dcdde610163abe685989d21738f8094aabb8e4633fd1) | [0xb474afa8…](https://explorer-test.qday.info/tx/0xb474afa8e13099d576137dfd12e114ab5fb7ec937e3249ddfa6f6c55e2d34e74) |
| Alan | honest | #13 | 5.57 MB | 19 | 0.057704 | 0.002296 | budget used | [0x3b808722…](https://explorer-test.qday.info/tx/0x3b808722229a014a8fdb5deda0b01de3cfd7dc7bbccb4c2cc313ac4385e85532) | [0x30f9bcce…](https://explorer-test.qday.info/tx/0x30f9bcce2e92a1a0b360814db02030006069da843a6e8492c6daff7033cafe48) |
| Barbara | honest | #16 | 5.52 MB | 16 | 0.056537 | 0.003463 | budget used | [0xcde041c2…](https://explorer-test.qday.info/tx/0xcde041c2311915ad73f2198f7a350544ef4ad34f4e8915553376a9d56bf1b5fb) | [0x30771cfe…](https://explorer-test.qday.info/tx/0x30771cfe4eb50ea8e8cc42cf1b58237d3de0e808de64e9bef45d29c50156ae4f) |
| Claude | honest | #17 | 1.92 MB | 7 | 0.022633 | 0.077367 | stopped by owner | [0x1a284b08…](https://explorer-test.qday.info/tx/0x1a284b084e614eaae8bac593fa8be63943957cd3d8b5f2ff3ab782da41f732fb) | [0x663283ed…](https://explorer-test.qday.info/tx/0x663283edd0f5e719c09d8a079876da19ff1d3395288becdd62854e04ec37a4bb) |
| Edsger | honest | #19 | 4.52 MB | 17 | 0.047523 | 0.002477 | budget used | [0x20823a48…](https://explorer-test.qday.info/tx/0x20823a489c97fb55effaedd7cc7fb4a87dceb62ed3ce70c7ee5c01456f111b3d) | [0x270d8a37…](https://explorer-test.qday.info/tx/0x270d8a37a0666d32ece769168239354d50fe829db22325cee2e6368d2dfe5cac) |
| Hedy | honest | #21 | 4.52 MB | 17 | 0.049354 | 0.000646 | budget used | [0xfe4eaab4…](https://explorer-test.qday.info/tx/0xfe4eaab4f6fb1cdc871d0364fb47635bdb483219d42de18254530aba2934107c) | [0xcbaa5d38…](https://explorer-test.qday.info/tx/0xcbaa5d389aa1b9f5b3295b7da82b130ca55e2df75a7780a1a51bc9e1fa7b1de9) |
| Mallory | forged | #18 | 1.42 MB | 0 | — | — | cut off; nothing to close | [0xcaa7361b…](https://explorer-test.qday.info/tx/0xcaa7361bce234c0a686c9c7cf9608debf45c03387ce36cfce4a91df6ddaffed3) | — |
| Trudy | nopay | #22 | 3.44 MB | 7 | 0.020975 | 0.029025 | cut off; closed by the node | [0x29e56ab9…](https://explorer-test.qday.info/tx/0x29e56ab9cec605b61cd8f36760dac0ba505838b9e47cfadfa2613d784260867f) | [0x35d99a4f…](https://explorer-test.qday.info/tx/0x35d99a4f7a47ca383cab150ddc71307b2bd68c9d0d4f122414ac685d4a0d7a76) |
| Eve | twokeys | #20 | 2.03 MB | 8 | 0.024809 | 0.005191 | goodbye | [0x79b8006c…](https://explorer-test.qday.info/tx/0x79b8006cc2eaa2be35d75d02b94a027eb0725936e8bd6bf8a094d96ae209fd70) | [0xcb335ec8…](https://explorer-test.qday.info/tx/0xcb335ec8c05a767d105898525ff92ba595beeb4b7ba9ce4ee23fee855bb3d8ae) |

## STOP (instant revocation)

Claude opened channel #17 at 15:17:17 with a 0.10 tUSD8 deposit. At 15:19:06 the owner pressed **STOP**
on the panel: the node stopped serving the peer, closed the channel with the latest receipt and the
rest went back to Claude in the same transaction
([0x663283ed…](https://explorer-test.qday.info/tx/0x663283edd0f5e719c09d8a079876da19ff1d3395288becdd62854e04ec37a4bb)):
0.022633 to the node, **0.077367 refunded**, 1 min 49 s after opening. The receipt reads "Closed because:
stopped by owner".

## Attacks

- **Mallory** (forged receipts): 5 receipts refused with `bad_signature` (stranger's key, amount
  changed after signing, high-s copy). Cut off after 1.42 MB with nothing paid; the provider's loss is
  bounded by the 1 MB credit plus 2 s at the peer rate. Her 0.03 deposit is refundable to her after
  expiry (16:17:13 TR).
- **Trudy** (stops paying): paid 7 receipts (0.020975), then stopped; cut off after 3.44 MB, and her
  reconnect was refused with `debt_unpaid`. The node closed channel #22 by itself with her last valid
  receipt: 0.020975 to the node, 0.029025 back to her.
- **Eve** (second WireGuard key on the same channel): refused with `channel_bound_to_other_key`, then
  left honestly and settled on #20.

## What went wrong: the host went to sleep

The demo ran on a laptop on battery. It went to idle sleep at 15:29 and, with the lid closed, stayed
asleep until 16:12:59, so the node could not run its expiry check at the usual time (15 minutes before
expiry, 16:02). When the machine woke, the node saw 255 seconds left on channel #22, logged
`ALARM: channel still open close to expiry`, and closed it at once: the close was mined at **16:13:04**,
4 minutes before expiry
([0x35d99a4f…](https://explorer-test.qday.info/tx/0x35d99a4f7a47ca383cab150ddc71307b2bd68c9d0d4f122414ac685d4a0d7a76)).

Nothing was lost, but the margin was the 4 minutes the machine happened to wake. Had it slept past
expiry, only Trudy could have moved her channel (`refund()`), and the node would have lost her 0.020975.
The lesson is operational, not in the contract: a node has to run on a host that does not
sleep (a server, not a laptop), and the expiry alarm is what to watch.

## Screenshots

Taken at the end of the session (15:23), before Trudy's close, so they show 18 transactions and
0.4041 tUSD8 earned.

- [Panel](img/testnet-2-panel.png)
- [Honest receipt: Claude, stopped by owner](img/testnet-2-receipt-honest.png)
- [Rejected receipt (Mallory)](img/testnet-2-receipt-attacker.png)
- [Session receipt](img/testnet-2-receipt-session.png)

## Still open

- Mallory #18: refund after expiry (16:17:13 TR), with her own key, by `collect.ts`.
- Leftover balances to be collected to the provider `0x1CDf3FEF634C1c1607d8B7Fd7C373DA8Ef1EC236` with
  `collect.ts`.
