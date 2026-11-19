// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {ChannelVault} from "../src/ChannelVault.sol";
import {MockTUSD8} from "./mocks/MockTUSD8.sol";

contract ChannelVaultTest is Test {
    bytes32 constant PERMIT_TYPEHASH =
        keccak256("Permit(address owner,address spender,uint256 value,uint256 nonce,uint256 deadline)");

    uint256 constant ONE = 1e6; // 1 tUSD8 (6 decimals)
    uint256 constant DEPOSIT = 10 * ONE;
    // Larger than DEPOSIT on purpose: if the vault ever pays a channel twice, there is enough
    // of someone else's money in it for the bug to succeed instead of reverting by accident.
    uint256 constant BYSTANDER_DEPOSIT = 50 * ONE;
    uint64 constant DURATION = 1 days;

    MockTUSD8 token;
    ChannelVault vault;

    address user;
    uint256 userKey;
    address provider;
    address signer; // per-channel session key held by the VPN client
    uint256 signerKey;
    address attacker;
    uint256 attackerKey;

    // Another user's channel with the same provider, open in every test.
    address bystander;
    uint256 bystanderKey;
    address bystanderSigner;
    uint256 bystanderChannelId;

    function setUp() public {
        (user, userKey) = makeAddrAndKey("user");
        provider = makeAddr("provider");
        (signer, signerKey) = makeAddrAndKey("signer");
        (attacker, attackerKey) = makeAddrAndKey("attacker");
        (bystander, bystanderKey) = makeAddrAndKey("bystander");
        bystanderSigner = makeAddr("bystanderSigner");

        token = new MockTUSD8();
        vault = new ChannelVault(IERC20(address(token)));
        token.mint(user, 100 * ONE);
        token.mint(bystander, BYSTANDER_DEPOSIT);

        bystanderChannelId = _openAs(bystanderKey, bystanderSigner, BYSTANDER_DEPOSIT);
    }

    // ---------------------------------------------------------------- helpers

    function _signPermit(uint256 ownerKey, uint256 value, uint256 deadline)
        internal
        view
        returns (uint8 v, bytes32 r, bytes32 s)
    {
        address owner = vm.addr(ownerKey);
        bytes32 structHash =
            keccak256(abi.encode(PERMIT_TYPEHASH, owner, address(vault), value, token.nonces(owner), deadline));
        bytes32 digest = keccak256(abi.encodePacked("\x19\x01", token.DOMAIN_SEPARATOR(), structHash));
        return vm.sign(ownerKey, digest);
    }

    function _openAs(uint256 ownerKey, address channelSigner, uint256 amount) internal returns (uint256 channelId) {
        uint256 deadline = block.timestamp + 1 hours;
        (uint8 v, bytes32 r, bytes32 s) = _signPermit(ownerKey, amount, deadline);
        vm.prank(vm.addr(ownerKey));
        channelId = vault.open(provider, channelSigner, amount, uint64(block.timestamp + DURATION), deadline, v, r, s);
    }

    function _open(uint256 amount) internal returns (uint256) {
        return _openAs(userKey, signer, amount);
    }

    function _signReceipt(uint256 key, uint256 channelId, uint256 cumulativeAmount)
        internal
        view
        returns (bytes memory)
    {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(key, vault.hashReceipt(channelId, cumulativeAmount));
        return abi.encodePacked(r, s, v);
    }

    /// The other user's channel must be intact and fully backed after anything a test does.
    function _assertBystanderUntouched() internal view {
        (address u,,,, uint256 dep) = vault.channels(bystanderChannelId);
        assertEq(u, bystander, "bystander channel still open");
        assertEq(dep, BYSTANDER_DEPOSIT, "bystander deposit unchanged");
        assertGe(token.balanceOf(address(vault)), BYSTANDER_DEPOSIT, "bystander deposit still in vault");
    }

    // ---------------------------------------------------------------- open

    function test_Open_LocksDepositViaPermit() public {
        uint256 id = _open(DEPOSIT);

        (address u, uint64 expiry, address p, address sg, uint256 dep) = vault.channels(id);
        assertEq(id, bystanderChannelId + 1);
        assertEq(u, user);
        assertEq(p, provider);
        assertEq(sg, signer);
        assertEq(dep, DEPOSIT);
        assertEq(expiry, block.timestamp + DURATION);
        assertEq(token.balanceOf(address(vault)), BYSTANDER_DEPOSIT + DEPOSIT);
        assertEq(token.balanceOf(user), 90 * ONE);
        _assertBystanderUntouched();
    }

    function test_Open_RevertsOnZeroSigner() public {
        vm.prank(user);
        vm.expectRevert(ChannelVault.InvalidSigner.selector);
        vault.open(provider, address(0), DEPOSIT, uint64(block.timestamp + DURATION), 0, 0, 0, 0);
    }

    /// If the provider held the signer key, it could sign itself a receipt for the full deposit.
    function test_Open_RevertsWhenSignerIsProvider() public {
        vm.prank(user);
        vm.expectRevert(ChannelVault.InvalidSigner.selector);
        vault.open(provider, provider, DEPOSIT, uint64(block.timestamp + DURATION), 0, 0, 0, 0);
    }

    function test_Open_RevertsOnBadProvider() public {
        vm.startPrank(user);
        vm.expectRevert(ChannelVault.InvalidProvider.selector);
        vault.open(address(0), signer, DEPOSIT, uint64(block.timestamp + DURATION), 0, 0, 0, 0);
        vm.expectRevert(ChannelVault.InvalidProvider.selector);
        vault.open(user, signer, DEPOSIT, uint64(block.timestamp + DURATION), 0, 0, 0, 0);
        vm.stopPrank();
    }

    function test_Open_RevertsOnZeroAmountOrPastExpiry() public {
        vm.startPrank(user);
        vm.expectRevert(ChannelVault.ZeroAmount.selector);
        vault.open(provider, signer, 0, uint64(block.timestamp + DURATION), 0, 0, 0, 0);
        vm.expectRevert(ChannelVault.InvalidExpiry.selector);
        vault.open(provider, signer, DEPOSIT, uint64(block.timestamp), 0, 0, 0, 0);
        vm.stopPrank();
    }

    /// Attacker copies the permit signature from the mempool and submits it first.
    /// open() must still succeed thanks to try/catch.
    function test_Open_SurvivesPermitFrontRun() public {
        uint256 deadline = block.timestamp + 1 hours;
        (uint8 v, bytes32 r, bytes32 s) = _signPermit(userKey, DEPOSIT, deadline);

        vm.prank(attacker);
        token.permit(user, address(vault), DEPOSIT, deadline, v, r, s);

        vm.prank(user);
        uint256 id = vault.open(provider, signer, DEPOSIT, uint64(block.timestamp + DURATION), deadline, v, r, s);
        assertEq(id, bystanderChannelId + 1);
        assertEq(token.balanceOf(address(vault)), BYSTANDER_DEPOSIT + DEPOSIT);
    }

    // ---------------------------------------------------------------- close: normal flow

    function test_Close_WithLatestReceipt() public {
        uint256 id = _open(DEPOSIT);
        // Off-chain the signer issues growing cumulative receipts: 1, 2, 3 tUSD8. Provider keeps the latest.
        _signReceipt(signerKey, id, 1 * ONE);
        _signReceipt(signerKey, id, 2 * ONE);
        bytes memory latest = _signReceipt(signerKey, id, 3 * ONE);

        vm.prank(provider);
        vault.close(id, 3 * ONE, latest);

        assertEq(token.balanceOf(provider), 3 * ONE);
        assertEq(token.balanceOf(user), 90 * ONE + 7 * ONE);
        assertEq(token.balanceOf(address(vault)), BYSTANDER_DEPOSIT);
        (address u,,,,) = vault.channels(id);
        assertEq(u, address(0), "channel record deleted");
        _assertBystanderUntouched();
    }

    // ---------------------------------------------------------------- close: old receipt

    /// An old receipt is valid but pays less, so using it only hurts the provider.
    function test_Close_OldReceiptPaysLess() public {
        uint256 id = _open(DEPOSIT);
        bytes memory old = _signReceipt(signerKey, id, 1 * ONE);
        _signReceipt(signerKey, id, 3 * ONE);

        vm.prank(provider);
        vault.close(id, 1 * ONE, old);

        assertEq(token.balanceOf(provider), 1 * ONE);
        assertEq(token.balanceOf(user), 90 * ONE + 9 * ONE);
        _assertBystanderUntouched();
    }

    function test_Close_OldReceiptAfterCloseReverts() public {
        uint256 id = _open(DEPOSIT);
        bytes memory old = _signReceipt(signerKey, id, 1 * ONE);
        bytes memory latest = _signReceipt(signerKey, id, 3 * ONE);

        vm.startPrank(provider);
        vault.close(id, 3 * ONE, latest);
        vm.expectRevert(ChannelVault.ChannelNotOpen.selector);
        vault.close(id, 1 * ONE, old);
        vm.stopPrank();

        assertEq(token.balanceOf(provider), 3 * ONE);
        _assertBystanderUntouched();
    }

    // ---------------------------------------------------------------- close: forged signatures

    function test_Close_RevertsOnAttackerSignature() public {
        uint256 id = _open(DEPOSIT);
        bytes memory forged = _signReceipt(attackerKey, id, DEPOSIT);

        vm.prank(provider);
        vm.expectRevert(ChannelVault.InvalidSignature.selector);
        vault.close(id, DEPOSIT, forged);
    }

    /// Even the user's own wallet key is not accepted: only the channel's signer key counts.
    function test_Close_RevertsOnNonSignerKey() public {
        uint256 id = _open(DEPOSIT);
        bytes memory byUserWallet = _signReceipt(userKey, id, 2 * ONE);

        vm.prank(provider);
        vm.expectRevert(ChannelVault.InvalidSignature.selector);
        vault.close(id, 2 * ONE, byUserWallet);
    }

    /// The signature is valid for (id, 2), but the provider claims 5: the recovered address won't match.
    function test_Close_RevertsOnTamperedAmount() public {
        uint256 id = _open(DEPOSIT);
        bytes memory sig = _signReceipt(signerKey, id, 2 * ONE);

        vm.prank(provider);
        vm.expectRevert(ChannelVault.InvalidSignature.selector);
        vault.close(id, 5 * ONE, sig);
    }

    /// A receipt for one channel cannot settle another (channelId is inside the signed data).
    function test_Close_RevertsOnReceiptFromOtherChannel() public {
        uint256 id1 = _open(DEPOSIT);
        uint256 id2 = _open(DEPOSIT);
        bytes memory sigFor1 = _signReceipt(signerKey, id1, 2 * ONE);

        vm.prank(provider);
        vm.expectRevert(ChannelVault.InvalidSignature.selector);
        vault.close(id2, 2 * ONE, sigFor1);
    }

    // ---------------------------------------------------------------- close: access + limits

    /// The vault still holds the bystander's 50 tUSD8, so a second payout would succeed if the
    /// channel record were not deleted. Only ChannelNotOpen may stop it.
    function test_Close_TwiceReverts() public {
        uint256 id = _open(DEPOSIT);
        bytes memory sig = _signReceipt(signerKey, id, 3 * ONE);

        vm.startPrank(provider);
        vault.close(id, 3 * ONE, sig);
        vm.expectRevert(ChannelVault.ChannelNotOpen.selector);
        vault.close(id, 3 * ONE, sig);
        vm.stopPrank();

        assertEq(token.balanceOf(provider), 3 * ONE, "paid exactly once");
        assertEq(token.balanceOf(address(vault)), BYSTANDER_DEPOSIT);
        _assertBystanderUntouched();
    }

    function test_Close_OnlyProvider() public {
        uint256 id = _open(DEPOSIT);
        bytes memory sig = _signReceipt(signerKey, id, 3 * ONE);

        vm.prank(attacker);
        vm.expectRevert(ChannelVault.NotProvider.selector);
        vault.close(id, 3 * ONE, sig);
    }

    function test_Close_RevertsAfterExpiry() public {
        uint256 id = _open(DEPOSIT);
        bytes memory sig = _signReceipt(signerKey, id, 3 * ONE);

        vm.warp(block.timestamp + DURATION);
        vm.prank(provider);
        vm.expectRevert(ChannelVault.ChannelExpired.selector);
        vault.close(id, 3 * ONE, sig);
    }

    function test_Close_RevertsWhenAmountExceedsDeposit() public {
        uint256 id = _open(DEPOSIT);
        bytes memory sig = _signReceipt(signerKey, id, DEPOSIT + 1);

        vm.prank(provider);
        vm.expectRevert(ChannelVault.AmountExceedsDeposit.selector);
        vault.close(id, DEPOSIT + 1, sig);
    }

    // ---------------------------------------------------------------- refund

    function test_Refund_BeforeExpiryReverts() public {
        uint256 id = _open(DEPOSIT);

        vm.warp(block.timestamp + DURATION - 1);
        vm.prank(user);
        vm.expectRevert(ChannelVault.ChannelNotExpired.selector);
        vault.refund(id);
    }

    function test_Refund_AfterExpiryReturnsDeposit() public {
        uint256 id = _open(DEPOSIT);

        vm.warp(block.timestamp + DURATION);
        vm.prank(user);
        vault.refund(id);

        assertEq(token.balanceOf(user), 100 * ONE);
        assertEq(token.balanceOf(address(vault)), BYSTANDER_DEPOSIT);
        _assertBystanderUntouched();
    }

    function test_Refund_TwiceReverts() public {
        uint256 id = _open(DEPOSIT);

        vm.warp(block.timestamp + DURATION);
        vm.startPrank(user);
        vault.refund(id);
        vm.expectRevert(ChannelVault.ChannelNotOpen.selector);
        vault.refund(id);
        vm.stopPrank();

        assertEq(token.balanceOf(user), 100 * ONE, "refunded exactly once");
        _assertBystanderUntouched();
    }

    function test_Refund_OnlyUser() public {
        uint256 id = _open(DEPOSIT);

        vm.warp(block.timestamp + DURATION);
        vm.prank(provider);
        vm.expectRevert(ChannelVault.NotUser.selector);
        vault.refund(id);
    }

    function test_Refund_AfterCloseReverts() public {
        uint256 id = _open(DEPOSIT);
        bytes memory sig = _signReceipt(signerKey, id, 3 * ONE);
        vm.prank(provider);
        vault.close(id, 3 * ONE, sig);

        vm.warp(block.timestamp + DURATION);
        vm.prank(user);
        vm.expectRevert(ChannelVault.ChannelNotOpen.selector);
        vault.refund(id);
        _assertBystanderUntouched();
    }

    // ---------------------------------------------------------------- direct transfers

    /// Tokens sent straight to the vault belong to no channel. Every flow must work exactly as before,
    /// and the donation stays locked in the vault (there is deliberately no admin sweep).
    function test_DirectTransfer_DoesNotAffectChannels() public {
        uint256 donation = 5 * ONE;
        token.mint(attacker, donation);
        vm.prank(attacker);
        token.transfer(address(vault), donation);

        uint256 closedId = _open(DEPOSIT);
        uint256 refundedId = _open(DEPOSIT);
        bytes memory sig = _signReceipt(signerKey, closedId, 3 * ONE);

        vm.prank(provider);
        vault.close(closedId, 3 * ONE, sig);
        assertEq(token.balanceOf(provider), 3 * ONE, "provider paid exactly the receipt");

        vm.warp(block.timestamp + DURATION);
        vm.prank(user);
        vault.refund(refundedId);

        assertEq(token.balanceOf(user), 100 * ONE - 3 * ONE, "user lost exactly the receipt");
        assertEq(token.balanceOf(address(vault)), BYSTANDER_DEPOSIT + donation, "donation stays locked");
        _assertBystanderUntouched();
    }

    // ---------------------------------------------------------------- fuzz + hashing

    /// For any valid amount, no tokens are created or lost: provider + user get back exactly the deposit.
    function testFuzz_Close_ConservesFunds(uint256 amount) public {
        amount = bound(amount, 0, DEPOSIT);
        uint256 id = _open(DEPOSIT);
        bytes memory sig = _signReceipt(signerKey, id, amount);

        vm.prank(provider);
        vault.close(id, amount, sig);

        assertEq(token.balanceOf(provider), amount);
        assertEq(token.balanceOf(user), 90 * ONE + DEPOSIT - amount);
        assertEq(token.balanceOf(address(vault)), BYSTANDER_DEPOSIT);
        _assertBystanderUntouched();
    }

    /// Rebuilds the EIP-712 digest by hand. The TypeScript client must produce exactly this value.
    function test_HashReceipt_MatchesManualEIP712() public view {
        bytes32 domainSeparator = keccak256(
            abi.encode(
                keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),
                keccak256("PayGuard ChannelVault"),
                keccak256("1"),
                block.chainid,
                address(vault)
            )
        );
        bytes32 structHash = keccak256(abi.encode(vault.RECEIPT_TYPEHASH(), uint256(7), 3 * ONE));
        bytes32 expected = keccak256(abi.encodePacked("\x19\x01", domainSeparator, structHash));

        assertEq(vault.hashReceipt(7, 3 * ONE), expected);
    }
}
