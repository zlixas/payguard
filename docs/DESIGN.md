# PayGuard design notes

## Roles and keys

| Role | Key | What it does |
|---|---|---|
| User | main wallet | Signs the permit and calls `open()`. Receives refunds. |
| Signer | per-channel session key, held by the VPN client | Signs cumulative receipts off-chain. Never holds funds. |
| Provider (node) | `node` hot wallet, held by the daemon on the VPN server | Is the channel's `provider`. Serves traffic and calls `close()` with the latest receipt. Holds gas plus earnings below the sweep threshold. |
| Provider (cold) | `provider` keystore, on the operator's machine only | Receives swept earnings. Tops up the node's gas. Never stored on the server. |

### Session key (signer) rules

- **The session key is always generated on the user's device** (VPN client), one per channel, and never leaves it.
  Neither the provider nor a web backend may generate or see it. `open()` rejects `signer == provider`,
  but the contract cannot detect a key that some third party generated "for" the user. Only this rule prevents that.
- **If a session key is stolen:**
  - The maximum loss is that channel's deposit.
  - The attacker cannot move funds to itself: only the provider can `close()`, payouts only go to the
    channel's `provider` and `user`, and `refund()` requires the user's main wallet.
  - What the attacker *can* do is sign receipts to buy bandwidth on the victim's deposit. The peer-binding
    rule below closes that hole.

## Channel lifecycle

- `open()` → before `expiry`, only the provider can `close()` → from `expiry` onward, only the user can `refund()`.
- There is no moment when both are allowed, so close and refund never race.

## Rules reviewed by a human

The invariant handler encodes "who may do what, when" in its `authorized` checks. If the handler and the
contract share the same wrong assumption, `OnlyAuthorizedCallsSucceed` and `LegitimateCallsNeverRejected`
cannot catch it: they compare the contract against our own copy of the rules. Only the rule-independent
invariants hold regardless:
- `VaultCoversOpenDeposits`: money is conserved.
- `HonestUsersNeverOverpay`: no user pays more than they signed.

So the rules themselves were reviewed by a person:

| Rule | Why |
|---|---|
| `close()` only while `block.timestamp < expiry` | Gives the provider a hard deadline. Once it passes, the provider has no claim, so the user can safely refund. |
| `refund()` only while `block.timestamp >= expiry` | Before expiry the provider may still hold an unsettled receipt. An early refund would let the user consume bandwidth and take the deposit back. |
| The two windows never overlap | There is no moment when both calls are valid, so they never race (front-running a refund with a close, or the reverse). |
| Only `provider` may `close()`; only `user` may `refund()` | Each side can trigger only the path that protects itself. Payouts go only to the channel's own `provider` and `user`. |
| Receipts must be signed by the channel's `signer` | Payment authority sits with the user's device, not the provider. `signer != provider` is enforced at `open()`. |
| Tokens sent directly to the vault stay locked; there is no admin sweep | The vault tracks `deposit` per channel and ignores `balanceOf`. A sweep function would add an admin key that could become a way to drain the vault. |

## Provider daemon rules

The full daemon design (handshake, metering, persistence, firewall) is in [DAEMON.md](DAEMON.md).

- **Stop serving and close 15 minutes before `expiry`.** After `expiry`, `close()` reverts with
  `ChannelExpired` and the provider loses everything it is owed. The margin covers RPC outages,
  stuck transactions and block-time drift.
- Keep only the latest (highest `cumulativeAmount`) receipt per channel. Older receipts are valid but pay less.
- Before serving, check every incoming receipt off-chain:
  - the signer is the channel's `signer` (read it from the `ChannelOpened` event),
  - the amount is `≥` the previous receipt,
  - the amount is `≤ deposit`.
  Use `hashReceipt()` to cross-check the hashing.
- Stop serving when the amount owed would exceed the deposit.
- **One WireGuard peer per channel.** The first peer that connects with a valid receipt binds its
  WireGuard public key to that channel. After that:
  - receipts for the channel are only accepted over that peer's tunnel,
  - no second peer can be added to the channel.
  This way a stolen session key cannot be used to carry the thief's own traffic on the victim's deposit.
