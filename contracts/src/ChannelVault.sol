// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC20Permit} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Permit.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";

/// @title ChannelVault
/// @notice Unidirectional tUSD8 payment channels. A user locks a deposit for a provider,
///         the channel's signer key signs cumulative EIP-712 receipts off-chain, and the provider
///         settles once with the latest receipt. If the provider never settles, the user refunds after expiry.
contract ChannelVault is EIP712 {
    using SafeERC20 for IERC20;

    struct Channel {
        address user; // payer; funds the deposit and receives refunds
        uint64 expiry; // unix seconds; packs into the same storage slot as `user`
        address provider; // payee; the only one allowed to close
        address signer; // per-channel session key; the only key whose receipts are accepted
        uint256 deposit; // locked tUSD8 (6 decimals)
    }

    /// @dev EIP-712 type of an off-chain receipt: "channel `channelId` owes `cumulativeAmount` in total".
    bytes32 public constant RECEIPT_TYPEHASH = keccak256("Receipt(uint256 channelId,uint256 cumulativeAmount)");

    IERC20 public immutable token;

    /// @notice Id of the most recently opened channel. Ids start at 1 and are never reused.
    uint256 public lastChannelId;

    mapping(uint256 channelId => Channel) public channels;

    event ChannelOpened(
        uint256 indexed channelId,
        address indexed user,
        address indexed provider,
        address signer,
        uint256 deposit,
        uint64 expiry
    );
    event ChannelClosed(uint256 indexed channelId, uint256 paidToProvider, uint256 refundedToUser);
    event ChannelRefunded(uint256 indexed channelId, uint256 refundedToUser);

    error InvalidProvider();
    error InvalidSigner();
    error ZeroAmount();
    error InvalidExpiry();
    error ChannelNotOpen();
    error NotProvider();
    error NotUser();
    error ChannelExpired();
    error ChannelNotExpired();
    error AmountExceedsDeposit();
    error InvalidSignature();

    constructor(IERC20 token_) EIP712("PayGuard ChannelVault", "1") {
        token = token_;
    }

    /// @notice Lock `amount` tUSD8 for `provider` until `expiry`, approving via EIP-2612 permit.
    ///         `signer` is the session key that will sign this channel's receipts.
    /// @dev The permit call is wrapped in try/catch: anyone can copy a permit signature from the
    ///      mempool and submit it first, which would make our call revert. If that happened, the
    ///      allowance is already in place and safeTransferFrom still succeeds.
    function open(
        address provider,
        address signer,
        uint256 amount,
        uint64 expiry,
        uint256 permitDeadline,
        uint8 v,
        bytes32 r,
        bytes32 s
    ) external returns (uint256 channelId) {
        if (provider == address(0) || provider == msg.sender) revert InvalidProvider();
        // A provider-controlled signer would let the provider write its own receipts.
        if (signer == address(0) || signer == provider) revert InvalidSigner();
        if (amount == 0) revert ZeroAmount();
        if (expiry <= block.timestamp) revert InvalidExpiry();

        try IERC20Permit(address(token)).permit(msg.sender, address(this), amount, permitDeadline, v, r, s) {} catch {}

        channelId = ++lastChannelId;
        channels[channelId] =
            Channel({user: msg.sender, expiry: expiry, provider: provider, signer: signer, deposit: amount});
        emit ChannelOpened(channelId, msg.sender, provider, signer, amount, expiry);

        token.safeTransferFrom(msg.sender, address(this), amount);
    }

    /// @notice Settle a channel with the signer's latest receipt. Only the provider, only before expiry.
    function close(uint256 channelId, uint256 cumulativeAmount, bytes calldata signature) external {
        Channel memory ch = channels[channelId];
        if (ch.user == address(0)) revert ChannelNotOpen();
        if (msg.sender != ch.provider) revert NotProvider();
        if (block.timestamp >= ch.expiry) revert ChannelExpired();
        if (cumulativeAmount > ch.deposit) revert AmountExceedsDeposit();

        if (ECDSA.recover(hashReceipt(channelId, cumulativeAmount), signature) != ch.signer) {
            revert InvalidSignature();
        }

        delete channels[channelId];
        uint256 refundAmount = ch.deposit - cumulativeAmount;
        emit ChannelClosed(channelId, cumulativeAmount, refundAmount);

        if (cumulativeAmount > 0) token.safeTransfer(ch.provider, cumulativeAmount);
        if (refundAmount > 0) token.safeTransfer(ch.user, refundAmount);
    }

    /// @notice Reclaim the full deposit once the channel has expired without being closed.
    function refund(uint256 channelId) external {
        Channel memory ch = channels[channelId];
        if (ch.user == address(0)) revert ChannelNotOpen();
        if (msg.sender != ch.user) revert NotUser();
        if (block.timestamp < ch.expiry) revert ChannelNotExpired();

        delete channels[channelId];
        emit ChannelRefunded(channelId, ch.deposit);

        token.safeTransfer(ch.user, ch.deposit);
    }

    /// @notice EIP-712 digest the channel signer signs for a receipt. Exposed so off-chain code can cross-check its hashing.
    function hashReceipt(uint256 channelId, uint256 cumulativeAmount) public view returns (bytes32) {
        return _hashTypedDataV4(keccak256(abi.encode(RECEIPT_TYPEHASH, channelId, cumulativeAmount)));
    }
}
