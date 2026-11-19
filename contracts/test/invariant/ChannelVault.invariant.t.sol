// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test, console2} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {ChannelVault} from "../../src/ChannelVault.sol";
import {MockTUSD8} from "../mocks/MockTUSD8.sol";
import {ChannelVaultHandler} from "./ChannelVaultHandler.sol";

contract ChannelVaultInvariantTest is Test {
    MockTUSD8 token;
    ChannelVault vault;
    ChannelVaultHandler handler;

    function setUp() public {
        token = new MockTUSD8();
        vault = new ChannelVault(IERC20(address(token)));
        handler = new ChannelVaultHandler(vault, token);

        bytes4[] memory selectors = new bytes4[](6);
        selectors[0] = ChannelVaultHandler.open.selector;
        selectors[1] = ChannelVaultHandler.signReceipt.selector;
        selectors[2] = ChannelVaultHandler.close.selector;
        selectors[3] = ChannelVaultHandler.refund.selector;
        selectors[4] = ChannelVaultHandler.warp.selector;
        selectors[5] = ChannelVaultHandler.donate.selector;
        targetSelector(FuzzSelector({addr: address(handler), selectors: selectors}));
        targetContract(address(handler));
    }

    /// The vault always holds at least what its open channels are owed. Anyone can transfer tokens in
    /// directly, so on a real chain the balance can only be bounded from below. The exact balance is
    /// checked against the handler's ledger, which knows about every donation it made.
    function invariant_VaultCoversOpenDeposits() public view {
        uint256 sum;
        for (uint256 id = 1; id <= vault.lastChannelId(); id++) {
            (,,,, uint256 deposit) = vault.channels(id);
            sum += deposit;
        }
        uint256 balance = token.balanceOf(address(vault));
        assertGe(balance, sum, "vault holds less than its open channels are owed");
        assertEq(sum, handler.ghostOpenDeposits(), "vault storage disagrees with the handler's ghost record");
        assertEq(
            balance, handler.ghostOpenDeposits() + handler.ghostDonated(), "vault balance != open deposits + donations"
        );
    }

    /// An honest user loses at most: deposits still locked + the newest amount they signed in each settled channel.
    function invariant_HonestUsersNeverOverpay() public view {
        for (uint256 i; i < handler.userCount(); i++) {
            address u = handler.users(i);
            uint256 balance = token.balanceOf(u);
            assertLe(balance, handler.INITIAL_BALANCE(), "user received someone else's money");
            assertLe(
                handler.INITIAL_BALANCE() - balance,
                handler.ghostLocked(u) + handler.ghostAuthorizedPaid(u),
                "user paid more than they signed"
            );
        }
    }

    /// Wrong caller, forged/tampered/foreign receipt, closed channel, wrong time: all must revert.
    function invariant_OnlyAuthorizedCallsSucceed() public view {
        assertEq(handler.unexpectedSuccesses(), 0);
    }

    /// Liveness: the right provider with a valid receipt before expiry, or the user after expiry, is never refused.
    function invariant_LegitimateCallsNeverRejected() public view {
        assertEq(handler.wronglyRejected(), 0);
    }

    /// Shows that the fuzzer actually reached successful closes and refunds, not just reverts.
    function afterInvariant() public view {
        console2.log("open            ", handler.calls("open"));
        console2.log("signReceipt     ", handler.calls("signReceipt"));
        console2.log("close.ok        ", handler.calls("close.ok"));
        console2.log("close.reverted  ", handler.calls("close.reverted"));
        console2.log("refund.ok       ", handler.calls("refund.ok"));
        console2.log("refund.reverted ", handler.calls("refund.reverted"));
        console2.log("warp            ", handler.calls("warp"));
        console2.log("donate          ", handler.calls("donate"));
    }
}
