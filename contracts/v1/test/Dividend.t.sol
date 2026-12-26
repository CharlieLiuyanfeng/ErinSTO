// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.24;

import {Market} from "./Base.t.sol";
import {IDividendDistributor} from "../src/interfaces/IDividendDistributor.sol";
import {INavOracle} from "../src/interfaces/INavOracle.sol";
import {IShareExchange} from "../src/interfaces/IShareExchange.sol";

contract DividendTest is Market {
    function _start(uint256 a, uint256 b, uint256 e) internal {
        _deploy();
        _genesis(_three(a, b, e));
        _publishNav(NAV_TOTAL);
        for (uint256 i = 1; i <= 3; ++i) {
            _deposit(id(i), 10_000_000);
        }
        _deposit(COMPANY, 1_000_000_000);
    }

    function setUp() public {
        _start(333_333, 333_333, 333_334);
    }

    function _approve(uint256 total) internal returns (uint256 x) {
        vm.prank(p.governance);
        x = distributor.approveDistribution(total, uint64(block.timestamp + 1 days), WHY);
    }

    function _snapshot(uint256 total) internal returns (uint256 x) {
        x = _approve(total);
        skip(1 days);
        distributor.finalizeSnapshot(x);
    }

    function _fund(uint256 x, uint256 amount) internal {
        vm.prank(p.treasurer);
        distributor.fund(x, amount);
    }

    function _openDividend(uint256 total) internal returns (uint256 x) {
        x = _snapshot(total);
        _fund(x, total);
    }

    function _claim(uint256 i, uint256 x) internal returns (uint256) {
        vm.prank(w(i));
        return distributor.claim(x);
    }

    function test_TC_D01_D14_remainderCarriesOver() public {
        uint256 x = _openDividend(10_000);
        assertEq(_claim(1, x), 3333);
        assertEq(_claim(2, x), 3333);
        assertEq(_claim(3, x), 3333);
        assertEq(distributor.carry(), 1);
        assertEq(_balance(distributor.poolAccount(x)), 0);

        uint256 y = _snapshot(10_000);
        vm.expectRevert(abi.encodeWithSelector(IDividendDistributor.FundingMismatch.selector, 9999, 10_000));
        _fund(y, 10_000);
        _fund(y, 9999);
        assertEq(_claim(1, y), 3333);
        assertEq(distributor.getDistribution(y).carryIn, 1);
    }

    function test_TC_D02_exactSplit() public {
        _start(600_000, 399_999, 1);
        uint256 x = _openDividend(50_000_000);
        assertEq(_claim(1, x), 30_000_000);
        assertEq(_claim(2, x), 19_999_950);
        assertEq(_claim(3, x), 50);
        assertEq(distributor.remainderOf(x), 0);
    }

    function test_TC_D03_recordTimeBoundary() public {
        uint256 o = _order(1, 200, 950);
        uint256 x = _approve(50_000_000);
        skip(1 days - 1);
        _fill(2, o, 100); // t-1 秒:归买方
        skip(1);
        // t:基准时点已到而未除息,成交暂停
        vm.expectRevert(
            abi.encodeWithSelector(INavOracle.TradingUnavailable.selector, INavOracle.NavState.AwaitingExDividend)
        );
        _fill(2, o, 100);
        distributor.finalizeSnapshot(x);
        _fill(2, o, 100); // t 之后:归卖方
        assertEq(distributor.claimable(x, id(1)), uint256(50_000_000) * 333_233 / SUPPLY);
        assertEq(distributor.claimable(x, id(2)), uint256(50_000_000) * 333_433 / SUPPLY);
    }

    function test_TC_D04_listedSharesStillCount() public {
        _order(1, 333_333, PAR);
        uint256 x = _openDividend(10_000);
        assertEq(_claim(1, x), 3333);
    }

    function test_TC_D05_noDoubleClaim() public {
        uint256 x = _openDividend(10_000);
        _claim(1, x);
        vm.expectRevert(abi.encodeWithSelector(IDividendDistributor.AlreadyClaimed.selector, x, id(1)));
        _claim(1, x);
        uint256 before = _balance(id(1));
        bytes32[] memory ids = new bytes32[](4);
        (ids[0], ids[1], ids[2], ids[3]) = (id(1), id(2), id(2), id(99));
        vm.prank(p.treasurer);
        distributor.payBatch(x, ids);
        assertEq(_balance(id(1)), before);
        assertEq(distributor.getDistribution(x).paid, 6666);
    }

    function test_TC_D06_frozenSkippedThenClaims() public {
        uint256 x = _openDividend(10_000);
        vm.prank(p.compliance);
        cases.freezeInvestor(id(1), WHY);
        bytes32[] memory ids = new bytes32[](2);
        (ids[0], ids[1]) = (id(1), id(2));
        vm.prank(p.treasurer);
        distributor.payBatch(x, ids);
        assertTrue(distributor.isClaimed(x, id(2)));
        vm.expectRevert(abi.encodeWithSelector(IDividendDistributor.InvestorIsFrozen.selector, id(1)));
        _claim(1, x);
        vm.prank(p.compliance);
        bytes32 caseId = cases.proposeUnfreeze(id(1), address(0), 0, WHY);
        vm.prank(p.governance);
        cases.executeCase(caseId);
        assertEq(_claim(1, x), 3333);
    }

    function test_TC_D07_D12_walletsAndReplacement() public {
        _bindSecond(1);
        vm.prank(w(1));
        token.transfer(w2(1), 200_000);
        uint256 x = _openDividend(10_000);
        address fresh = vm.addr(400_001);
        vm.prank(p.compliance);
        bytes32 caseId = cases.proposeReplaceWallet(w(1), fresh, WHY);
        vm.expectRevert(abi.encodeWithSelector(IDividendDistributor.NotEligible.selector, w(1)));
        _claim(1, x); // 提议后旧钱包立即停用
        vm.prank(p.governance);
        cases.executeCase(caseId);
        vm.expectRevert(abi.encodeWithSelector(IDividendDistributor.NotEligible.selector, w(1)));
        _claim(1, x);
        vm.prank(fresh);
        assertEq(distributor.claim(x), 3333);
        vm.prank(w2(1));
        vm.expectRevert(abi.encodeWithSelector(IDividendDistributor.AlreadyClaimed.selector, x, id(1)));
        distributor.claim(x);
    }

    function test_TC_D08_sellAfterSnapshot() public {
        _start(1000, 499_000, 500_000);
        uint256 x = _openDividend(100_000);
        _fill(2, _order(1, 1000, 1000), 1000);
        assertEq(token.balanceOfInvestor(id(1)), 0);
        assertEq(_claim(1, x), 100);
    }

    function test_TC_D09_fundingMustMatch() public {
        uint256 x = _snapshot(50_000_000);
        vm.expectRevert(abi.encodeWithSelector(IDividendDistributor.FundingMismatch.selector, 50_000_000, 49_999_999));
        _fund(x, 49_999_999);
        vm.expectRevert(
            abi.encodeWithSelector(
                IDividendDistributor.WrongStatus.selector, x, IDividendDistributor.DistributionStatus.SnapshotFinalized
            )
        );
        _claim(1, x);
    }

    function test_TC_D10_D13_exDividendAndCancel() public {
        uint256 keep = _order(1, 1, 1045);
        uint256 dead = _order(1, 1, 1090);
        uint256 x = _snapshot(50_000_000);
        INavOracle.PriceVersion memory v = oracle.getVersion(oracle.currentVersion());
        assertEq(v.navPerToken, 9_500_000);
        assertEq(v.minPrice, 855);
        assertEq(v.maxPrice, 1045);
        _fill(2, keep, 1);
        vm.prank(p.governance);
        distributor.cancel(x);
        assertEq(oracle.getVersion(oracle.currentVersion()).navPerToken, 10_000_000);
        vm.expectRevert(
            abi.encodeWithSelector(
                IShareExchange.OrderNotActive.selector, dead, IShareExchange.OrderStatus.ExpiredOutOfBand
            )
        );
        _fill(2, dead, 1);
    }

    function test_cancelBeforeSnapshot_resumesTrading() public {
        uint256 x = _approve(50_000_000);
        skip(2 days);
        vm.prank(p.governance);
        distributor.cancel(x);
        _fill(2, _order(1, 1, 1100), 1);
        vm.expectRevert(
            abi.encodeWithSelector(
                IDividendDistributor.WrongStatus.selector, x, IDividendDistributor.DistributionStatus.Cancelled
            )
        );
        distributor.finalizeSnapshot(x);
    }

    function test_TC_D11_tooSmall() public {
        vm.startPrank(p.governance);
        vm.expectRevert(IDividendDistributor.DividendTooSmall.selector);
        distributor.approveDistribution(1, uint64(block.timestamp + 1), WHY);
        vm.expectRevert(IDividendDistributor.DividendTooSmall.selector);
        distributor.approveDistribution(0, uint64(block.timestamp + 1), WHY);
        vm.expectRevert(abi.encodeWithSelector(IDividendDistributor.RecordTimeInPast.selector, uint64(block.timestamp)));
        distributor.approveDistribution(10_000, uint64(block.timestamp), WHY);
    }

    /// TC-P19:新报告标明已计入分红时不重复扣减;未标明且截止日更早时要扣减
    function test_TC_P19_includedAdjustments() public {
        uint64 cutoff = uint64(block.timestamp);
        uint256 x = _snapshot(50_000_000);
        bytes32 adj = keccak256(abi.encode(address(distributor), x));

        INavOracle.NavReport memory r = _report(950_000_000);
        r.cutoffAt = cutoff;
        r.includedAdjustments = new bytes32[](1);
        r.includedAdjustments[0] = adj;
        _approveNav(_submit(r));
        skip(24 hours);
        assertEq(oracle.getVersion(oracle.currentVersion()).navPerToken, 9_500_000);

        r = _report(NAV_TOTAL);
        r.cutoffAt = cutoff;
        _approveNav(_submit(r));
        skip(24 hours);
        assertEq(oracle.getVersion(oracle.currentVersion()).navPerToken, 9_500_000);
    }

    function testFuzz_noOverIssue(uint256 total, uint256 a, uint256 b) public {
        a = bound(a, 1, SUPPLY - 2);
        b = bound(b, 1, SUPPLY - a - 1);
        _start(a, b, SUPPLY - a - b);
        total = bound(total, 100, 1_000_000_000);
        uint256 x = _openDividend(total);
        uint256 paid;
        for (uint256 i = 1; i <= 3; ++i) {
            if (distributor.claimable(x, id(i)) != 0) paid += _claim(i, x);
        }
        assertEq(paid + distributor.remainderOf(x), total);
        assertLt(distributor.remainderOf(x), 3);
        assertEq(_balance(distributor.poolAccount(x)), 0);
    }
}
