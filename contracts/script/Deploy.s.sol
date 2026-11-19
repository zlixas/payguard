// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Script, console2} from "forge-std/Script.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {ChannelVault} from "../src/ChannelVault.sol";

/// @notice Deploys ChannelVault for tUSD8 on QDay Aevum Testnet (or a local anvil fork of it).
/// @dev Dry run (sends nothing):  forge script script/Deploy.s.sol --rpc-url $AEVUM_RPC_URL --legacy --sender $PROVIDER_ADDRESS
///      Real deploy:              forge script script/Deploy.s.sol --rpc-url $AEVUM_RPC_URL --legacy --account provider --broadcast
///      The deployer gets no special rights: ChannelVault has no owner or admin.
contract Deploy is Script {
    uint256 constant AEVUM_TESTNET_CHAIN_ID = 44005;
    uint256 constant LOCAL_FORK_CHAIN_ID = 440050; // anvil --fork-url ... --chain-id 440050
    address constant TUSD8 = 0x456569838f1d43009A91ebA4263147Afd7233483;

    function run() external returns (ChannelVault vault) {
        require(
            block.chainid == AEVUM_TESTNET_CHAIN_ID || block.chainid == LOCAL_FORK_CHAIN_ID,
            "Deploy: not QDay Aevum Testnet"
        );
        require(TUSD8.code.length > 0, "Deploy: tUSD8 not found");

        vm.startBroadcast();
        vault = new ChannelVault(IERC20(TUSD8));
        vm.stopBroadcast();

        require(address(vault.token()) == TUSD8, "Deploy: wrong token");
        console2.log("ChannelVault deployed at", address(vault));
    }
}
