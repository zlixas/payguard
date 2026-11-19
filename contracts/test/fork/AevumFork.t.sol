// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";
import {IERC20Permit} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Permit.sol";
import {ChannelVault} from "../../src/ChannelVault.sol";

/// @notice Runs ChannelVault against the real tUSD8 on a local fork of QDay Aevum Testnet.
///         Nothing is broadcast: the fork lives only in this test process.
/// @dev Run with: AEVUM_RPC_URL=https://rpc-test.qday.info forge test --match-path test/fork/*
///      Set AEVUM_FORK_BLOCK to pin a block for reproducible runs. Skipped when AEVUM_RPC_URL is unset.
///      With VAULT_ADDRESS set, the flows run against the deployed vault instead of a fresh one, and
///      (with VAULT_DEPLOY_BLOCK + PROVIDER_ADDRESS) the deployed bytecode is checked against this source.
contract AevumForkTest is Test {
    uint256 constant AEVUM_CHAIN_ID = 44005;
    uint256 constant LOCAL_FORK_CHAIN_ID = 440050; // anvil rehearsal of the deployment
    address constant TUSD8 = 0x456569838f1d43009A91ebA4263147Afd7233483;
    bytes32 constant PERMIT_TYPEHASH =
        keccak256("Permit(address owner,address spender,uint256 value,uint256 nonce,uint256 deadline)");

    uint256 constant ONE = 1e6;
    uint256 constant DEPOSIT = 5 * ONE; // what the Discord faucet hands out
    uint64 constant DURATION = 1 days;

    IERC20 token = IERC20(TUSD8);
    ChannelVault vault;
    string rpc;
    address deployed; // VAULT_ADDRESS, or zero when testing a fresh vault
    uint256 vaultBefore; // vault balance before each test (the deployed vault may hold other channels)

    address user;
    uint256 userKey;
    address provider;
    address signer;
    uint256 signerKey;

    function setUp() public {
        rpc = vm.envOr("AEVUM_RPC_URL", string(""));
        if (bytes(rpc).length == 0) {
            vm.skip(true);
            return;
        }
        uint256 forkBlock = vm.envOr("AEVUM_FORK_BLOCK", uint256(0));
        if (forkBlock == 0) vm.createSelectFork(rpc);
        else vm.createSelectFork(rpc, forkBlock);

        (user, userKey) = makeAddrAndKey("fork-user");
        provider = makeAddr("fork-provider");
        (signer, signerKey) = makeAddrAndKey("fork-signer");

        string memory vaultEnv = vm.envOr("VAULT_ADDRESS", string(""));
        if (bytes(vaultEnv).length > 0) deployed = vm.parseAddress(vaultEnv);
        vault = deployed == address(0) ? new ChannelVault(token) : ChannelVault(deployed);
        assertEq(address(vault.token()), TUSD8, "vault is bound to tUSD8");
        vaultBefore = token.balanceOf(address(vault));
        deal(TUSD8, user, 2 * DEPOSIT);
    }

    // ---------------------------------------------------------------- the real token

    function test_Fork_IsAevumTestnet() public view {
        assertTrue(block.chainid == AEVUM_CHAIN_ID || block.chainid == LOCAL_FORK_CHAIN_ID, "Aevum chain");
        assertGt(TUSD8.code.length, 0, "tUSD8 has code");
        assertEq(IERC20Metadata(TUSD8).decimals(), 6);
        assertEq(IERC20Metadata(TUSD8).name(), "tUSD8");
    }

    /// The TypeScript client must sign permits with exactly this domain: name "tUSD8", version "2".
    function test_Fork_PermitDomainIsTUSD8Version2() public view {
        bytes32 expected = keccak256(
            abi.encode(
                keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),
                keccak256("tUSD8"),
                keccak256("2"),
                block.chainid,
                TUSD8
            )
        );
        assertEq(IERC20Permit(TUSD8).DOMAIN_SEPARATOR(), expected);
    }

    // ---------------------------------------------------------------- full flows on real tUSD8

    function test_Fork_OpenWithRealPermitThenClose() public {
        uint256 id = _open();
        assertEq(token.balanceOf(address(vault)), vaultBefore + DEPOSIT);

        (uint8 v, bytes32 r, bytes32 s) = vm.sign(signerKey, vault.hashReceipt(id, 2 * ONE));
        vm.prank(provider);
        vault.close(id, 2 * ONE, abi.encodePacked(r, s, v));

        assertEq(token.balanceOf(provider), 2 * ONE);
        assertEq(token.balanceOf(user), 2 * DEPOSIT - 2 * ONE);
        assertEq(token.balanceOf(address(vault)), vaultBefore);
    }

    function test_Fork_RefundAfterExpiry() public {
        uint256 id = _open();

        vm.warp(block.timestamp + DURATION);
        vm.prank(user);
        vault.refund(id);

        assertEq(token.balanceOf(user), 2 * DEPOSIT);
        assertEq(token.balanceOf(address(vault)), vaultBefore);
    }

    function test_Fork_ForgedReceiptRejected() public {
        uint256 id = _open();
        (, uint256 attackerKey) = makeAddrAndKey("fork-attacker");

        (uint8 v, bytes32 r, bytes32 s) = vm.sign(attackerKey, vault.hashReceipt(id, DEPOSIT));
        vm.prank(provider);
        vm.expectRevert(ChannelVault.InvalidSignature.selector);
        vault.close(id, DEPOSIT, abi.encodePacked(r, s, v));
    }

    // ---------------------------------------------------------------- deployed bytecode == this source

    /// Explorer source verification does not work on Aevum yet, so we prove it ourselves: fork the chain
    /// one block before the deployment, deploy this source from the same deployer at the same nonce, and
    /// require the same address and byte-for-byte the same runtime code (immutables included).
    function test_Fork_DeployedVaultMatchesThisSource() public {
        if (deployed == address(0)) vm.skip(true);
        bytes memory onchain = deployed.code;
        uint256 deployBlock = vm.envUint("VAULT_DEPLOY_BLOCK");
        address deployer = vm.envAddress("PROVIDER_ADDRESS");

        vm.createSelectFork(rpc, deployBlock - 1);
        vm.prank(deployer);
        ChannelVault rebuilt = new ChannelVault(token);

        assertEq(address(rebuilt), deployed, "same deployer + nonce gives the same address");
        assertEq(address(rebuilt).code, onchain, "runtime bytecode is identical");
    }

    // ---------------------------------------------------------------- helpers

    function _open() internal returns (uint256 id) {
        uint256 deadline = block.timestamp + 1 hours;
        bytes32 structHash = keccak256(
            abi.encode(PERMIT_TYPEHASH, user, address(vault), DEPOSIT, IERC20Permit(TUSD8).nonces(user), deadline)
        );
        bytes32 digest = keccak256(abi.encodePacked("\x19\x01", IERC20Permit(TUSD8).DOMAIN_SEPARATOR(), structHash));
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(userKey, digest);

        vm.prank(user);
        id = vault.open(provider, signer, DEPOSIT, uint64(block.timestamp + DURATION), deadline, v, r, s);

        // The permit must actually have been used: if it had silently failed inside try/catch,
        // open() would have reverted on transferFrom (the user never approved the vault).
        assertEq(IERC20Permit(TUSD8).nonces(user), 1, "permit consumed exactly one nonce");
        assertEq(token.balanceOf(address(vault)), vaultBefore + DEPOSIT, "deposit arrived");
    }
}
