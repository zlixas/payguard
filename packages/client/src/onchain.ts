// The user's side of ChannelVault: open with a permit (one transaction, no approve), refund after
// expiry, and watch for the close. Transactions are legacy (type 0), as everywhere on Aevum.
import {
  type Address,
  type Chain,
  type Hash,
  type LocalAccount,
  type PublicClient,
  type WalletClient,
  createPublicClient,
  createWalletClient,
  erc20Abi,
  http,
  isAddressEqual,
  parseEventLogs,
  zeroAddress,
} from "viem";
import { type Deployment, channelVaultAbi, permitTypedData, permitVrs } from "@payguard/protocol";

const noncesAbi = [
  { type: "function", name: "nonces", stateMutability: "view", inputs: [{ name: "owner", type: "address" }], outputs: [{ type: "uint256" }] },
] as const;

export type OnchainChannel = { user: Address; expiry: number; provider: Address; signer: Address; deposit: bigint };

export class UserVault {
  readonly account: LocalAccount;
  private readonly d: Deployment;
  private readonly pub: PublicClient;
  private readonly wallet: WalletClient;

  constructor(d: Deployment, chain: Chain, account: LocalAccount, rpcUrl = chain.rpcUrls.default.http[0]!) {
    this.d = d;
    this.account = account;
    this.pub = createPublicClient({ chain, transport: http(rpcUrl, { retryCount: 3, timeout: 15_000 }) });
    this.wallet = createWalletClient({ chain, account, transport: http(rpcUrl, { retryCount: 3, timeout: 15_000 }) });
  }

  async balances(): Promise<{ token: bigint; native: bigint }> {
    const [token, native] = await Promise.all([
      this.pub.readContract({ address: this.d.token, abi: erc20Abi, functionName: "balanceOf", args: [this.account.address] }),
      this.pub.getBalance({ address: this.account.address }),
    ]);
    return { token, native };
  }

  async blockTime(): Promise<number> {
    return Number((await this.pub.getBlock()).timestamp);
  }

  /** Gas the open() would cost at today's gas price (an estimate, for the confirmation prompt). */
  async openGasCost(): Promise<bigint> {
    return 260_000n * (await this.pub.getGasPrice());
  }

  /** Signs a permit for `amount` and opens the channel with it. Returns the new channel id. */
  async open(p: { provider: Address; signer: Address; amount: bigint; expiry: number }): Promise<{ channelId: bigint; txHash: Hash; block: bigint }> {
    const owner = this.account.address;
    const nonce = await this.pub.readContract({ address: this.d.token, abi: noncesAbi, functionName: "nonces", args: [owner] });
    const deadline = BigInt((await this.blockTime()) + 3600);
    const signature = await this.account.signTypedData(
      permitTypedData(
        { address: this.d.token, chainId: this.d.chainId, ...this.d.permit },
        { owner, spender: this.d.vault, value: p.amount, nonce, deadline },
      ),
    );
    const { v, r, s } = permitVrs(signature);
    const args = [p.provider, p.signer, p.amount, BigInt(p.expiry), deadline, v, r, s] as const;
    // Dry run first: a revert costs nothing here.
    await this.pub.simulateContract({ account: this.account, address: this.d.vault, abi: channelVaultAbi, functionName: "open", args });
    const txHash = await this.wallet.writeContract({
      account: this.account,
      chain: this.wallet.chain,
      address: this.d.vault,
      abi: channelVaultAbi,
      functionName: "open",
      args,
      type: "legacy",
    });
    const receipt = await this.pub.waitForTransactionReceipt({ hash: txHash, timeout: 120_000 });
    if (receipt.status !== "success") throw new Error(`open() reverted: ${txHash}`);
    const [opened] = parseEventLogs({ abi: channelVaultAbi, logs: receipt.logs, eventName: "ChannelOpened" });
    if (!opened || !isAddressEqual(opened.args.user, owner) || !isAddressEqual(opened.args.signer, p.signer) || opened.args.deposit !== p.amount) {
      throw new Error(`open() succeeded but its ChannelOpened event is not ours: ${txHash}`);
    }
    return { channelId: opened.args.channelId, txHash, block: receipt.blockNumber };
  }

  async readChannel(id: bigint): Promise<OnchainChannel | undefined> {
    const [user, expiry, provider, signer, deposit] = await this.pub.readContract({
      address: this.d.vault,
      abi: channelVaultAbi,
      functionName: "channels",
      args: [id],
    });
    return isAddressEqual(user, zeroAddress) ? undefined : { user, expiry: Number(expiry), provider, signer, deposit };
  }

  async refund(id: bigint): Promise<Hash> {
    const txHash = await this.wallet.writeContract({
      account: this.account,
      chain: this.wallet.chain,
      address: this.d.vault,
      abi: channelVaultAbi,
      functionName: "refund",
      args: [id],
      type: "legacy",
    });
    const receipt = await this.pub.waitForTransactionReceipt({ hash: txHash, timeout: 120_000 });
    if (receipt.status !== "success") throw new Error(`refund() reverted: ${txHash}`);
    return txHash;
  }

  /** Waits until the channel is settled; returns how it ended, or undefined on timeout. */
  async waitSettled(id: bigint, timeoutMs: number, pollMs = 3000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (!(await this.readChannel(id))) {
        const latest = await this.pub.getBlockNumber();
        const logs = await this.pub.getLogs({ address: this.d.vault, fromBlock: latest > 999n ? latest - 999n : 0n, toBlock: latest });
        for (const e of parseEventLogs({ abi: channelVaultAbi, logs })) {
          if (e.eventName === "ChannelClosed" && e.args.channelId === id) {
            return { kind: "closed" as const, paidToProvider: e.args.paidToProvider, refundedToUser: e.args.refundedToUser, txHash: e.transactionHash };
          }
          if (e.eventName === "ChannelRefunded" && e.args.channelId === id) {
            return { kind: "refunded" as const, refundedToUser: e.args.refundedToUser, txHash: e.transactionHash };
          }
        }
        return { kind: "gone" as const };
      }
      await new Promise((r) => setTimeout(r, pollMs));
    }
    return undefined;
  }
}
