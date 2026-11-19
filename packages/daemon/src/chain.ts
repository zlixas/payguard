// Everything the daemon reads from or sends to the chain, over plain HTTPS (Aevum has no websockets).
// Transactions are legacy (type 0) and signed locally, so their hash is known and stored before they
// are broadcast: after a crash the daemon can always tell whether its close() made it.
import {
  type Address,
  type Chain as ViemChain,
  type Hex,
  type LocalAccount,
  type PublicClient,
  BaseError,
  ContractFunctionRevertedError,
  TransactionReceiptNotFoundError,
  createPublicClient,
  encodeFunctionData,
  erc20Abi,
  getAddress,
  http,
  isAddressEqual,
  keccak256,
  parseEventLogs,
  zeroAddress,
} from "viem";
import { channelVaultAbi } from "@payguard/protocol";

export type OnchainChannel = { user: Address; expiry: number; provider: Address; signer: Address; deposit: bigint };

export type VaultEvent =
  | {
      kind: "opened";
      channelId: bigint;
      user: Address;
      provider: Address;
      signer: Address;
      deposit: bigint;
      expiry: number;
      blockNumber: bigint;
    }
  | { kind: "closed"; channelId: bigint; paidToProvider: bigint; refundedToUser: bigint; blockNumber: bigint }
  | { kind: "refunded"; channelId: bigint; blockNumber: bigint };

export type SignedTx = { serialized: Hex; hash: Hex; nonce: number; gasPrice: bigint };

export type TxStatus = "pending" | "success" | "reverted";

/** The chain as the service sees it. `Chain` implements it over viem; tests may substitute it. */
export interface ChainPort {
  readonly account: Address;
  chainId(): Promise<number>;
  head(): Promise<{ number: bigint; timestamp: number }>;
  vaultEvents(fromBlock: bigint, toBlock: bigint): Promise<VaultEvent[]>;
  readChannel(channelId: bigint): Promise<OnchainChannel | undefined>;
  vaultToken(): Promise<Address>;
  hashReceipt(channelId: bigint, cumulativeAmount: bigint): Promise<Hex>;
  /** Dry-runs close(); returns the custom error name if it would revert. */
  simulateClose(channelId: bigint, amount: bigint, signature: Hex): Promise<{ ok: true } | { ok: false; reason: string }>;
  signClose(channelId: bigint, amount: bigint, signature: Hex, opts?: { nonce?: number; gasPrice?: bigint }): Promise<SignedTx>;
  signTokenTransfer(to: Address, amount: bigint): Promise<SignedTx>;
  broadcast(tx: SignedTx): Promise<void>;
  txStatus(hash: Hex): Promise<TxStatus>;
  tokenBalance(owner: Address): Promise<bigint>;
  nativeBalance(owner: Address): Promise<bigint>;
}

export type ChainOptions = { rpcUrl: string; chainId: number; vault: Address; token: Address; account: LocalAccount };

export class Chain implements ChainPort {
  readonly account: Address;
  private readonly signer: LocalAccount;
  private readonly client: PublicClient;
  private readonly vault: Address;
  private readonly token: Address;
  private readonly id: number;
  /** Next nonce to use, so back-to-back sends never reuse one while the RPC's pending count lags. */
  private nextNonce = 0;

  constructor(opts: ChainOptions) {
    this.signer = opts.account;
    this.account = opts.account.address;
    this.vault = opts.vault;
    this.token = opts.token;
    this.id = opts.chainId;
    const chain = {
      id: opts.chainId,
      name: `chain ${opts.chainId}`,
      nativeCurrency: { name: "QDay", symbol: "tQDAY", decimals: 18 },
      rpcUrls: { default: { http: [opts.rpcUrl] } },
    } satisfies ViemChain;
    this.client = createPublicClient({ chain, transport: http(opts.rpcUrl, { retryCount: 3, timeout: 15_000 }) });
  }

  chainId(): Promise<number> {
    return this.client.getChainId();
  }

  async head(): Promise<{ number: bigint; timestamp: number }> {
    const block = await this.client.getBlock({ blockTag: "latest" });
    return { number: block.number, timestamp: Number(block.timestamp) };
  }

  async vaultEvents(fromBlock: bigint, toBlock: bigint): Promise<VaultEvent[]> {
    const logs = await this.client.getLogs({ address: this.vault, fromBlock, toBlock });
    const events: VaultEvent[] = [];
    for (const log of parseEventLogs({ abi: channelVaultAbi, logs })) {
      const blockNumber = log.blockNumber;
      if (log.eventName === "ChannelOpened") {
        const a = log.args;
        events.push({
          kind: "opened",
          channelId: a.channelId,
          user: a.user,
          provider: a.provider,
          signer: a.signer,
          deposit: a.deposit,
          expiry: Number(a.expiry),
          blockNumber,
        });
      } else if (log.eventName === "ChannelClosed") {
        const a = log.args;
        events.push({ kind: "closed", channelId: a.channelId, paidToProvider: a.paidToProvider, refundedToUser: a.refundedToUser, blockNumber });
      } else if (log.eventName === "ChannelRefunded") {
        events.push({ kind: "refunded", channelId: log.args.channelId, blockNumber });
      }
    }
    return events;
  }

  async readChannel(channelId: bigint): Promise<OnchainChannel | undefined> {
    const [user, expiry, provider, signer, deposit] = await this.client.readContract({
      address: this.vault,
      abi: channelVaultAbi,
      functionName: "channels",
      args: [channelId],
    });
    if (isAddressEqual(user, zeroAddress)) return undefined;
    return { user, expiry: Number(expiry), provider, signer, deposit };
  }

  vaultToken(): Promise<Address> {
    return this.client.readContract({ address: this.vault, abi: channelVaultAbi, functionName: "token" });
  }

  hashReceipt(channelId: bigint, cumulativeAmount: bigint): Promise<Hex> {
    return this.client.readContract({
      address: this.vault,
      abi: channelVaultAbi,
      functionName: "hashReceipt",
      args: [channelId, cumulativeAmount],
    });
  }

  async simulateClose(channelId: bigint, amount: bigint, signature: Hex): Promise<{ ok: true } | { ok: false; reason: string }> {
    try {
      await this.client.simulateContract({
        account: this.account,
        address: this.vault,
        abi: channelVaultAbi,
        functionName: "close",
        args: [channelId, amount, signature],
      });
      return { ok: true };
    } catch (err) {
      const reverted = err instanceof BaseError ? err.walk((e) => e instanceof ContractFunctionRevertedError) : null;
      if (reverted instanceof ContractFunctionRevertedError) {
        return { ok: false, reason: reverted.data?.errorName ?? reverted.shortMessage };
      }
      throw err; // RPC trouble, not a revert: let the caller retry later
    }
  }

  signClose(channelId: bigint, amount: bigint, signature: Hex, opts: { nonce?: number; gasPrice?: bigint } = {}): Promise<SignedTx> {
    const data = encodeFunctionData({ abi: channelVaultAbi, functionName: "close", args: [channelId, amount, signature] });
    return this.sign(this.vault, data, opts);
  }

  signTokenTransfer(to: Address, amount: bigint): Promise<SignedTx> {
    const data = encodeFunctionData({ abi: erc20Abi, functionName: "transfer", args: [getAddress(to), amount] });
    return this.sign(this.token, data, {});
  }

  private async sign(to: Address, data: Hex, opts: { nonce?: number; gasPrice?: bigint }): Promise<SignedTx> {
    const [estimate, gasPrice, pending] = await Promise.all([
      this.client.estimateGas({ account: this.account, to, data }),
      opts.gasPrice ?? this.client.getGasPrice(),
      this.client.getTransactionCount({ address: this.account, blockTag: "pending" }),
    ]);
    const nonce = opts.nonce ?? Math.max(pending, this.nextNonce);
    const serialized = await this.signer.signTransaction({
      type: "legacy",
      chainId: this.id,
      to,
      data,
      value: 0n,
      gas: (estimate * 13n) / 10n,
      gasPrice,
      nonce,
    });
    return { serialized, hash: keccak256(serialized), nonce, gasPrice };
  }

  async broadcast(tx: SignedTx): Promise<void> {
    try {
      await this.client.sendRawTransaction({ serializedTransaction: tx.serialized });
    } catch (err) {
      // The node already has it (a retry after a timeout): that is success.
      if (!(err instanceof BaseError && /already known|known transaction/i.test(err.message))) throw err;
    }
    this.nextNonce = Math.max(this.nextNonce, tx.nonce + 1);
  }

  async txStatus(hash: Hex): Promise<TxStatus> {
    try {
      const receipt = await this.client.getTransactionReceipt({ hash });
      return receipt.status;
    } catch (err) {
      if (err instanceof TransactionReceiptNotFoundError) return "pending";
      throw err;
    }
  }

  tokenBalance(owner: Address): Promise<bigint> {
    return this.client.readContract({ address: this.token, abi: erc20Abi, functionName: "balanceOf", args: [owner] });
  }

  nativeBalance(owner: Address): Promise<bigint> {
    return this.client.getBalance({ address: owner });
  }
}
