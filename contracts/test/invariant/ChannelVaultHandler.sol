// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {CommonBase} from "forge-std/Base.sol";
import {StdCheats} from "forge-std/StdCheats.sol";
import {StdUtils} from "forge-std/StdUtils.sol";
import {ChannelVault} from "../../src/ChannelVault.sol";
import {MockTUSD8} from "../mocks/MockTUSD8.sol";

/// @notice Drives ChannelVault with random actors. The fuzzer calls these functions in random order
///         with random arguments; the invariant test checks global properties after every call.
/// @dev Ghost variables are the handler's own record of what *should* be true. They are kept
///      independently of the vault's storage, so a bug in the vault cannot hide itself.
contract ChannelVaultHandler is CommonBase, StdCheats, StdUtils {
    bytes32 constant PERMIT_TYPEHASH =
        keccak256("Permit(address owner,address spender,uint256 value,uint256 nonce,uint256 deadline)");
    uint256 constant MAX_CHANNELS = 30;
    uint256 public constant INITIAL_BALANCE = 1_000e6;

    enum ReceiptKind {
        Latest, // the honest signer's newest receipt
        Old, // the receipt before the newest
        Forged, // signed by the attacker's key
        Tampered, // newest signature, random amount
        OtherChannel // a valid receipt from a different channel
    }

    struct GhostChannel {
        address user;
        address provider;
        uint64 expiry;
        uint256 signerKey;
        uint256 deposit;
        bool open;
        uint256 latestAmount; // highest cumulative amount the honest signer has signed
        bytes latestSig;
        uint256 oldAmount;
        bytes oldSig;
    }

    ChannelVault public immutable vault;
    MockTUSD8 public immutable token;

    address[] public users;
    mapping(address => uint256) userKeys;
    address[] public providers; // [0] honest, [1] malicious; either may submit any receipt
    address public attacker;
    uint256 attackerKey;
    address public donor; // sends tokens straight to the vault, bypassing open()

    uint256[] public channelIds;
    mapping(uint256 => GhostChannel) ghost;

    uint256 public ghostOpenDeposits; // sum of deposits of channels the handler believes are open
    uint256 public ghostDonated; // tokens transferred to the vault directly; owned by no channel
    mapping(address => uint256) public ghostLocked; // per user: deposits in open channels
    mapping(address => uint256) public ghostAuthorizedPaid; // per user: newest signed amount of each closed channel
    uint256 public unexpectedSuccesses; // calls that should have reverted but succeeded
    uint256 public wronglyRejected; // legitimate calls that reverted

    mapping(bytes32 => uint256) public calls;

    constructor(ChannelVault vault_, MockTUSD8 token_) {
        vault = vault_;
        token = token_;
        for (uint256 i; i < 3; i++) {
            (address u, uint256 k) = makeAddrAndKey(string.concat("user", vm.toString(i)));
            users.push(u);
            userKeys[u] = k;
            token.mint(u, INITIAL_BALANCE);
        }
        providers.push(makeAddr("honestProvider"));
        providers.push(makeAddr("maliciousProvider"));
        (attacker, attackerKey) = makeAddrAndKey("attacker");
        donor = makeAddr("donor");
        token.mint(donor, INITIAL_BALANCE);
    }

    function userCount() external view returns (uint256) {
        return users.length;
    }

    // ---------------------------------------------------------------- actions

    function open(uint256 userSeed, uint256 providerSeed, uint256 amount, uint256 duration) external {
        if (channelIds.length >= MAX_CHANNELS) return;
        address user = users[userSeed % users.length];
        uint256 balance = token.balanceOf(user);
        if (balance == 0) return;
        amount = bound(amount, 1, balance < 100e6 ? balance : 100e6);
        uint64 expiry = uint64(block.timestamp + bound(duration, 1 hours, 2 days));
        address provider = providers[providerSeed % providers.length];
        uint256 signerKey = uint256(keccak256(abi.encode("signer", channelIds.length))) % (SECP256K1_ORDER - 1) + 1;

        uint256 deadline = block.timestamp + 1 hours;
        (uint8 v, bytes32 r, bytes32 s) = _signPermit(user, amount, deadline);
        vm.prank(user);
        uint256 id = vault.open(provider, vm.addr(signerKey), amount, expiry, deadline, v, r, s);

        channelIds.push(id);
        GhostChannel storage g = ghost[id];
        g.user = user;
        g.provider = provider;
        g.expiry = expiry;
        g.signerKey = signerKey;
        g.deposit = amount;
        g.open = true;
        ghostOpenDeposits += amount;
        ghostLocked[user] += amount;
        calls["open"]++;
    }

    /// The user's VPN client signs a new, higher cumulative receipt (off-chain in real life).
    function signReceipt(uint256 channelSeed, uint256 increment) external {
        if (channelIds.length == 0) return;
        uint256 id = channelIds[channelSeed % channelIds.length];
        GhostChannel storage g = ghost[id];
        if (!g.open || g.latestAmount == g.deposit) return;

        uint256 next = g.latestAmount + bound(increment, 1, g.deposit - g.latestAmount);
        g.oldAmount = g.latestAmount;
        g.oldSig = g.latestSig;
        g.latestAmount = next;
        g.latestSig = _signReceipt(g.signerKey, id, next);
        calls["signReceipt"]++;
    }

    function close(uint256 channelSeed, uint256 callerSeed, uint256 kindSeed, uint256 amountSeed) external {
        if (channelIds.length == 0) return;
        uint256 index = channelSeed % channelIds.length;
        uint256 id = channelIds[index];
        GhostChannel storage g = ghost[id];

        // Usually the channel's own provider; otherwise the other provider or the attacker.
        uint256 c = callerSeed % 4;
        address caller = c < 2 ? g.provider : c == 2 ? _otherProvider(g.provider) : attacker;

        ReceiptKind kind = ReceiptKind(kindSeed % 5);
        uint256 amount;
        bytes memory sig;
        bool sigValid;
        if (kind == ReceiptKind.Latest) {
            (amount, sig, sigValid) = (g.latestAmount, g.latestSig, g.latestSig.length > 0);
        } else if (kind == ReceiptKind.Old) {
            (amount, sig, sigValid) = (g.oldAmount, g.oldSig, g.oldSig.length > 0);
        } else if (kind == ReceiptKind.Forged) {
            amount = bound(amountSeed, 0, g.deposit);
            sig = _signReceipt(attackerKey, id, amount);
        } else if (kind == ReceiptKind.Tampered) {
            amount = bound(amountSeed, 0, g.deposit);
            sig = g.latestSig;
            sigValid = sig.length > 0 && amount == g.latestAmount;
        } else {
            uint256 otherId = channelIds[(index + 1) % channelIds.length];
            if (otherId == id) return; // only one channel exists: there is no "other" receipt to replay
            (amount, sig) = (ghost[otherId].latestAmount, ghost[otherId].latestSig);
        }

        bool authorized = g.open && caller == g.provider && block.timestamp < g.expiry && sigValid;

        vm.prank(caller);
        try vault.close(id, amount, sig) {
            if (!authorized) {
                unexpectedSuccesses++;
                return;
            }
            g.open = false;
            ghostOpenDeposits -= g.deposit;
            ghostLocked[g.user] -= g.deposit;
            ghostAuthorizedPaid[g.user] += g.latestAmount;
            calls["close.ok"]++;
        } catch {
            if (authorized) wronglyRejected++;
            calls["close.reverted"]++;
        }
    }

    function refund(uint256 channelSeed, uint256 callerSeed) external {
        if (channelIds.length == 0) return;
        uint256 id = channelIds[channelSeed % channelIds.length];
        GhostChannel storage g = ghost[id];

        uint256 c = callerSeed % 4;
        address caller = c < 2 ? g.user : c == 2 ? g.provider : attacker;
        bool authorized = g.open && caller == g.user && block.timestamp >= g.expiry;

        vm.prank(caller);
        try vault.refund(id) {
            if (!authorized) {
                unexpectedSuccesses++;
                return;
            }
            g.open = false;
            ghostOpenDeposits -= g.deposit;
            ghostLocked[g.user] -= g.deposit;
            calls["refund.ok"]++;
        } catch {
            if (authorized) wronglyRejected++;
            calls["refund.reverted"]++;
        }
    }

    /// A plain transfer to the vault. The vault must ignore it: no channel gains or loses anything.
    function donate(uint256 amount) external {
        uint256 balance = token.balanceOf(donor);
        if (balance == 0) return;
        amount = bound(amount, 1, balance < 10e6 ? balance : 10e6);
        vm.prank(donor);
        token.transfer(address(vault), amount);
        ghostDonated += amount;
        calls["donate"]++;
    }

    function warp(uint256 secs) external {
        vm.warp(block.timestamp + bound(secs, 1 minutes, 12 hours));
        calls["warp"]++;
    }

    // ---------------------------------------------------------------- helpers

    function _otherProvider(address p) internal view returns (address) {
        return p == providers[0] ? providers[1] : providers[0];
    }

    function _signPermit(address owner, uint256 value, uint256 deadline)
        internal
        view
        returns (uint8 v, bytes32 r, bytes32 s)
    {
        bytes32 structHash =
            keccak256(abi.encode(PERMIT_TYPEHASH, owner, address(vault), value, token.nonces(owner), deadline));
        return vm.sign(userKeys[owner], keccak256(abi.encodePacked("\x19\x01", token.DOMAIN_SEPARATOR(), structHash)));
    }

    function _signReceipt(uint256 key, uint256 channelId, uint256 amount) internal view returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(key, vault.hashReceipt(channelId, amount));
        return abi.encodePacked(r, s, v);
    }
}
