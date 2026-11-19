// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Script, console2} from "forge-std/Script.sol";
import {VmSafe} from "forge-std/Vm.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC20Permit} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Permit.sol";
import {ChannelVault} from "../src/ChannelVault.sol";

/// @notice One full channel on testnet:
///         1. the provider gives the user 1 tUSD8 (and a little tQDAY for gas),
///         2. the user opens a 1 tUSD8 channel with a permit,
///         3. a fresh session key signs a 0.5 tUSD8 receipt,
///         4. the provider closes.
///         Afterwards the provider holds 4.5 tUSD8 and the user 0.5, so the 5 tUSD8 budget is intact.
/// @dev Needs PROVIDER_ADDRESS, USER_ADDRESS and VAULT_ADDRESS in the environment.
///      Dry run:  forge script script/SmokeTest.s.sol --rpc-url $AEVUM_RPC_URL --legacy --account provider --account user
///      Send:     same command + --broadcast
contract SmokeTest is Script {
    uint256 constant AEVUM_TESTNET_CHAIN_ID = 44005;
    uint256 constant LOCAL_FORK_CHAIN_ID = 440050;
    address constant TUSD8 = 0x456569838f1d43009A91ebA4263147Afd7233483;
    bytes32 constant PERMIT_TYPEHASH =
        keccak256("Permit(address owner,address spender,uint256 value,uint256 nonce,uint256 deadline)");

    uint256 constant DEPOSIT = 1e6; // 1 tUSD8
    uint256 constant RECEIPT = 0.5e6; // 0.5 tUSD8
    uint256 constant USER_GAS = 0.01 ether; // tQDAY for the user's open() transaction

    function run() external {
        require(
            block.chainid == AEVUM_TESTNET_CHAIN_ID || block.chainid == LOCAL_FORK_CHAIN_ID,
            "SmokeTest: not QDay Aevum Testnet"
        );
        address provider = vm.envAddress("PROVIDER_ADDRESS");
        address user = vm.envAddress("USER_ADDRESS");
        ChannelVault vault = ChannelVault(vm.envAddress("VAULT_ADDRESS"));
        require(address(vault.token()) == TUSD8, "SmokeTest: VAULT_ADDRESS is not our tUSD8 vault");
        IERC20 token = IERC20(TUSD8);

        // The session key exists only in memory for this run. It is never printed or saved.
        VmSafe.Wallet memory session = vm.createWallet(vm.randomUint(), "session");

        // 1. Provider funds the user, only what is missing.
        vm.startBroadcast(provider);
        if (token.balanceOf(user) < DEPOSIT) token.transfer(user, DEPOSIT - token.balanceOf(user));
        if (user.balance < USER_GAS) payable(user).transfer(USER_GAS - user.balance);
        vm.stopBroadcast();

        // 2. User signs a permit off-chain and opens the channel in a single transaction.
        uint256 deadline = block.timestamp + 1 hours;
        bytes32 permitHash = keccak256(
            abi.encode(PERMIT_TYPEHASH, user, address(vault), DEPOSIT, IERC20Permit(TUSD8).nonces(user), deadline)
        );
        (uint8 v, bytes32 r, bytes32 s) =
            vm.sign(user, keccak256(abi.encodePacked("\x19\x01", IERC20Permit(TUSD8).DOMAIN_SEPARATOR(), permitHash)));

        vm.startBroadcast(user);
        uint256 id = vault.open(provider, session.addr, DEPOSIT, uint64(block.timestamp + 1 days), deadline, v, r, s);
        vm.stopBroadcast();

        // 3. Session key signs a cumulative receipt (off-chain; this is what the VPN client does per MB).
        (v, r, s) = vm.sign(session, vault.hashReceipt(id, RECEIPT));

        // 4. Provider settles with that receipt.
        vm.startBroadcast(provider);
        vault.close(id, RECEIPT, abi.encodePacked(r, s, v));
        vm.stopBroadcast();

        console2.log("channel id        ", id);
        console2.log("provider tUSD8    ", token.balanceOf(provider));
        console2.log("user tUSD8        ", token.balanceOf(user));
        console2.log("vault tUSD8       ", token.balanceOf(address(vault)));
    }
}
