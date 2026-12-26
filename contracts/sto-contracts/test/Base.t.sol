// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.24;

import {Test} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IdentityRegistry} from "../src/IdentityRegistry.sol";
import {EquityToken} from "../src/EquityToken.sol";
import {NavOracle} from "../src/NavOracle.sol";
import {ShareMarket} from "../src/ShareMarket.sol";
import {MockVoucher} from "./mocks/Mocks.sol";

abstract contract Base is Test {
    uint256 internal constant SUPPLY = 1_000_000;
    uint256 internal constant TICK = 0.01e6;
    uint256 internal constant NAV = 10e6; // 每股 10 元
    bytes32 internal constant WHY = keccak256("reason");

    address internal gov = makeAddr("governance");
    address internal compliance = makeAddr("compliance");
    address internal submitter = makeAddr("navSubmitter");
    address internal reviewer = makeAddr("navReviewer");
    address internal outsider = makeAddr("outsider");

    IdentityRegistry internal registry;
    EquityToken internal equity;
    NavOracle internal oracle;
    ShareMarket internal market;
    MockVoucher internal usd;

    function _deploy(EquityToken.CountMode mode, MockVoucher usd_) internal {
        vm.warp(1_800_000_000);
        usd = usd_;
        registry = new IdentityRegistry(gov, compliance);
        equity = new EquityToken("Demo Equity", "DEMO", registry, SUPPLY, mode, gov, compliance);
        oracle = new NavOracle(IERC20(address(equity)), TICK, 1000, 1 days, 180 days, gov, submitter, reviewer);
        market = new ShareMarket(equity, oracle, IERC20(address(usd)), gov, compliance);
        bytes32 role = equity.MARKET_ROLE();
        vm.prank(gov);
        equity.grantRole(role, address(market));
    }

    function holder(uint256 i) internal pure returns (address) {
        return address(uint160(0x10000 + i));
    }

    function _register(address a, bytes32 id) internal {
        vm.prank(compliance);
        registry.register(a, id);
    }

    function _register(address a) internal {
        _register(a, keccak256(abi.encode("investor", a)));
    }

    /// @dev 前 n-1 人各 1000 股,第 n 人持有余下全部
    function _genesis(uint256 n) internal {
        address[] memory accounts = new address[](n);
        uint256[] memory amounts = new uint256[](n);
        for (uint256 i; i < n; ++i) {
            accounts[i] = holder(i + 1);
            amounts[i] = i + 1 == n ? SUPPLY - 1000 * (n - 1) : 1000;
            if (registry.investorOf(accounts[i]) == bytes32(0)) _register(accounts[i]);
        }
        vm.prank(gov);
        equity.genesisMint(accounts, amounts);
    }

    function _publishNav(uint256 perToken) internal {
        vm.prank(submitter);
        uint256 id = oracle.proposeNav(keccak256(abi.encode(perToken)), 202612, perToken * SUPPLY, perToken, 0);
        vm.prank(reviewer);
        oracle.approveNav(id);
        vm.warp(block.timestamp + oracle.noticePeriod());
    }

    function _fund(address a) internal {
        usd.mint(a, 1e18);
        vm.prank(a);
        usd.approve(address(market), type(uint256).max);
    }

    function _order(address seller, uint256 amount, uint256 price) internal returns (uint256) {
        vm.prank(seller);
        return market.createOrder(amount, price, uint64(block.timestamp + 30 days), address(0));
    }

    function _fill(address buyer, uint256 id, uint256 amount) internal {
        vm.prank(buyer);
        market.fillOrder(id, amount);
    }

    function _expectReject(EquityToken.Reason r, address from, address to, uint256 amount) internal {
        vm.expectRevert(abi.encodeWithSelector(EquityToken.TransferRejected.selector, r, from, to, amount));
    }

    function _setBand(uint16 bps) internal {
        vm.prank(gov);
        oracle.setBandBps(bps);
        vm.warp(block.timestamp + oracle.noticePeriod());
    }

    function _enableDirect() internal {
        vm.prank(gov);
        equity.setDirectTransferEnabled(true);
    }
}
