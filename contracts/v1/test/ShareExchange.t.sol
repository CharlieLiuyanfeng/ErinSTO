// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.24;

import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {Market} from "./Base.t.sol";
import {EvilSettlement} from "./mocks/EvilSettlement.sol";
import {IShareExchange} from "../src/interfaces/IShareExchange.sol";
import {IShareToken} from "../src/interfaces/IShareToken.sol";
import {ShareExchange} from "../src/ShareExchange.sol";

contract ShareExchangeTest is Market {
    function setUp() public {
        _open(5);
        _newcomer(60);
    }

    function _expectNotActive(uint256 o, IShareExchange.OrderStatus s) internal {
        vm.expectRevert(abi.encodeWithSelector(IShareExchange.OrderNotActive.selector, o, s));
    }

    function _locked(uint256 i) internal view returns (uint256 locked) {
        (locked,,) = token.encumbrancesOf(w(i));
    }

    function test_TC_T01_cannotOverlist() public {
        _order(1, 600, PAR);
        _expectReject(IShareToken.TransferCode.InsufficientAvailable, w(1), address(0), 500);
        _order(1, 500, PAR);
        _order(1, 400, PAR);
    }

    function test_TC_T02_partialFillThenCancel() public {
        uint256 o = _order(1, 600, PAR);
        _fill(2, o, 200);
        assertEq(_locked(1), 400);
        vm.prank(w(2));
        vm.expectRevert(abi.encodeWithSelector(IShareExchange.NotSeller.selector, o));
        exchange.cancelOrder(o);
        vm.prank(w(1));
        exchange.cancelOrder(o);
        assertEq(token.balanceOf(w(1)), 800);
        assertEq(_locked(1), 0);
        _expectNotActive(o, IShareExchange.OrderStatus.Cancelled);
        vm.prank(w(1));
        exchange.cancelOrder(o);
    }

    function test_TC_T03_expiryBoundary() public {
        uint256 o = _order(1, 2, PAR);
        skip(30 days - 1);
        _fill(2, o, 1);
        skip(1);
        _expectNotActive(o, IShareExchange.OrderStatus.Expired);
        _fill(2, o, 1);
    }

    function test_TC_T04_T05_closeInvalid() public {
        uint256 o = _order(1, 10, 1090);
        vm.expectRevert(abi.encodeWithSelector(IShareExchange.OrderStillValid.selector, o));
        exchange.closeInvalidOrders(_ids(o));
        _publishNav(950_000_000);
        _expectNotActive(o, IShareExchange.OrderStatus.ExpiredOutOfBand);
        _fill(2, o, 1);
        assertEq(_locked(1), 10);
        assertEq(uint8(exchange.orderStatus(o)), uint8(IShareExchange.OrderStatus.ExpiredOutOfBand));
        exchange.closeInvalidOrders(_ids(o));
        assertEq(_locked(1), 0);
        _expectNotActive(o, IShareExchange.OrderStatus.ExpiredOutOfBand);
        exchange.closeInvalidOrders(_ids(o));
    }

    function test_TC_T06_selfTradeAcrossWallets() public {
        _bindSecond(1);
        uint256 o = _order(1, 1, PAR);
        vm.expectRevert(abi.encodeWithSelector(IShareExchange.SelfTrade.selector, id(1)));
        vm.prank(w2(1));
        exchange.fillOrder(o, 1);
    }

    function test_TC_T07_designatedBuyer() public {
        vm.prank(w(1));
        uint256 o = exchange.createOrder(1, PAR, id(2), 1 days, false);
        vm.expectRevert(abi.encodeWithSelector(IShareExchange.NotDesignatedBuyer.selector, o));
        _fill(3, o, 1);
        _fill(2, o, 1);
    }

    function test_TC_T08_T09_quantities() public {
        vm.prank(w(1));
        uint256 aon = exchange.createOrder(100, PAR, 0, 1 days, true);
        vm.expectRevert(abi.encodeWithSelector(IShareExchange.PartialFillNotAllowed.selector, aon));
        _fill(2, aon, 99);
        _fill(2, aon, 100);
        uint256 o = _order(1, 100, PAR);
        vm.expectRevert(abi.encodeWithSelector(IShareExchange.InvalidQuantity.selector, 0));
        _fill(2, o, 0);
        vm.expectRevert(abi.encodeWithSelector(IShareExchange.InvalidQuantity.selector, 101));
        _fill(2, o, 101);
    }

    function test_TC_T18_pause() public {
        uint256 o = _order(1, 1, PAR);
        vm.prank(p.compliance);
        exchange.pauseTrading();
        vm.expectRevert(ShareExchange.TradingIsPaused.selector);
        _fill(2, o, 1);
        vm.expectRevert(ShareExchange.TradingIsPaused.selector);
        _order(1, 1, PAR);
        vm.prank(w(1));
        exchange.cancelOrder(o);
        _expectUnauthorized(p.compliance);
        vm.prank(p.compliance);
        exchange.resumeTrading();
        vm.prank(p.governance);
        exchange.resumeTrading();
        _order(1, 1, PAR);
    }

    /// 暂停期间通知期和有效期停止计时:恢复后仍有完整的剩余时间认购,暂停过久也不会使认购落空
    function test_pauseStopsTheClock() public {
        _enableRofr();
        vm.prank(w(1));
        uint256 o = exchange.createOrder(100, PAR, 0, 1 days, false);
        skip(6 days);
        vm.prank(w(2));
        exchange.subscribeRofr(o, 60);
        _pause();
        skip(4 days);
        _pause(); // 重复暂停不重新计时
        skip(4 days);
        assertEq(uint8(exchange.orderStatus(o)), uint8(IShareExchange.OrderStatus.Rofr));
        assertEq(exchange.getOrder(o).rofrEndsAt, block.timestamp + 1 days);
        _resume();
        _resume();
        vm.expectRevert(abi.encodeWithSelector(IShareExchange.RofrNotEnded.selector, o));
        exchange.allocateRofr(o);
        vm.prank(w(3));
        exchange.subscribeRofr(o, 40); // 暂停前还没表态的人
        skip(1 days);
        exchange.allocateRofr(o);
        assertEq(token.balanceOf(w(2)), 1060);
        assertEq(uint8(exchange.orderStatus(o)), uint8(IShareExchange.OrderStatus.Filled));
    }

    /// 通知期已满才暂停的,恢复后不会重新开放认购
    function test_pauseAfterNoticeDoesNotReopenIt() public {
        _enableRofr();
        uint256 o = _order(1, 100, PAR);
        skip(7 days);
        _pause();
        skip(3 days);
        _resume();
        vm.expectPartialRevert(IShareExchange.OrderNotActive.selector);
        vm.prank(w(2));
        exchange.subscribeRofr(o, 1);
        exchange.allocateRofr(o);
        assertEq(exchange.getOrder(o).expiresAt, block.timestamp + 30 days);
    }

    /// 最多顺延 30 天,之后照常到期并退回认购款
    function test_pauseExtensionIsCapped() public {
        _enableRofr();
        vm.prank(w(1));
        uint256 o = exchange.createOrder(100, PAR, 0, 1 days, false);
        uint256 cash = voucher.availableOf(id(2));
        vm.prank(w(2));
        exchange.subscribeRofr(o, 100);
        _pause();
        skip(38 days - 1);
        vm.expectRevert(abi.encodeWithSelector(IShareExchange.OrderStillValid.selector, o));
        exchange.closeInvalidOrders(_ids(o));
        skip(1);
        exchange.closeInvalidOrders(_ids(o));
        assertEq(voucher.availableOf(id(2)), cash);
        assertEq(token.availableOf(w(1)), 1000);
    }

    /// 提前结束通知期后重新起算,之前的暂停不重复顺延;新挂单不受以往暂停影响
    function test_pauseNotCountedTwice() public {
        _open(2);
        _enableRofr();
        _pause();
        skip(5 days);
        _resume();
        vm.prank(w(1));
        uint256 o = exchange.createOrder(100, PAR, 0, 10 days, false);
        assertEq(exchange.getOrder(o).rofrEndsAt, block.timestamp + 7 days);
        _pause();
        skip(2 days);
        _resume();
        vm.prank(w(2));
        exchange.subscribeRofr(o, 0);
        exchange.allocateRofr(o);
        assertEq(exchange.getOrder(o).expiresAt, block.timestamp + 10 days);
        skip(10 days);
        assertEq(uint8(exchange.orderStatus(o)), uint8(IShareExchange.OrderStatus.Expired));
    }

    function testFuzz_pauseKeepsRemainingTime(uint256 before, uint256 first, uint256 gap, uint256 second) public {
        uint256 o = _order(1, 1, PAR); // 有效期 30 天
        (before, gap) = (bound(before, 0, 14 days), bound(gap, 0, 14 days));
        (first, second) = (bound(first, 0, 40 days), bound(second, 0, 40 days));
        skip(before);
        _pause();
        skip(first);
        _resume();
        skip(gap);
        _pause();
        skip(second);
        bool expected = before + first + gap + second < 30 days + _min(first + second, 30 days);
        assertEq(exchange.orderStatus(o) == IShareExchange.OrderStatus.Open, expected);
        _resume();
        assertEq(exchange.orderStatus(o) == IShareExchange.OrderStatus.Open, expected);
    }

    function _min(uint256 a, uint256 b) private pure returns (uint256) {
        return a < b ? a : b;
    }

    function _pause() private {
        vm.prank(p.compliance);
        exchange.pauseTrading();
    }

    function _resume() private {
        vm.prank(p.governance);
        exchange.resumeTrading();
    }

    function test_TC_S07_reentrancy() public {
        EvilSettlement evil = new EvilSettlement();
        uint256 safe = _order(1, 1, PAR);
        vm.prank(p.governance);
        exchange.setSettlement(address(evil));
        uint256 o = _order(1, 10, PAR);
        evil.arm(address(exchange), abi.encodeCall(exchange.fillOrder, (o, 1)));
        _fill(2, o, 1);
        assertFalse(evil.reentered());
        assertEq(bytes4(evil.lastRevert()), ReentrancyGuard.ReentrancyGuardReentrantCall.selector);
        assertEq(exchange.getOrder(o).remaining, 9);
        // 换结算层不影响旧挂单
        uint256 before = _balance(id(1));
        _fill(2, safe, 1);
        assertEq(_balance(id(1)) - before, PAR);
    }

    function test_orderCountLimit_andDuration() public {
        for (uint256 i; i < 20; ++i) {
            _order(1, 1, PAR);
        }
        vm.expectRevert(abi.encodeWithSelector(IShareExchange.TooManyActiveOrders.selector, id(1)));
        _order(1, 1, PAR);
        vm.prank(w(2));
        vm.expectRevert(abi.encodeWithSelector(IShareExchange.InvalidDuration.selector, uint64(30 days + 1)));
        exchange.createOrder(1, PAR, 0, 30 days + 1, false);
    }

    function testFuzz_fill(uint256 bps, uint256 price, uint256 listed, uint256 amount) public {
        _setBand(uint16(bound(bps, 1, 5000)));
        uint256 lo = oracle.getVersion(oracle.currentVersion()).minPrice;
        uint256 hi = oracle.getVersion(oracle.currentVersion()).maxPrice;
        price = bound(price, lo, hi);
        listed = bound(listed, 1, 1000);
        amount = bound(amount, 1, listed);
        uint256 o = _order(1, listed, price);
        uint256 seller = _balance(id(1));
        uint256 buyer = _balance(id(2));
        uint256 total = voucher.totalVouchers();
        _fill(2, o, amount);
        assertEq(_balance(id(1)) - seller, amount * price);
        assertEq(buyer - _balance(id(2)), amount * price);
        assertEq(voucher.totalVouchers(), total);
        assertEq(_locked(1), listed - amount);
        assertEq(token.balanceOf(w(2)), 1000 + amount);
    }
}

contract RofrTest is Market {
    uint256 internal constant RICH = 100_000_000_000;

    /// 甲 300,000、乙 200,000、丙 100,000、卖方(4)持有 400,000
    function setUp() public {
        _deploy();
        uint256[] memory amounts = new uint256[](4);
        (amounts[0], amounts[1], amounts[2], amounts[3]) = (300_000, 200_000, 100_000, 400_000);
        _genesis(amounts);
        _publishNav(NAV_TOTAL);
        for (uint256 i = 1; i <= 4; ++i) {
            _deposit(id(i), RICH);
        }
        _newcomer(60);
        _enableRofr();
    }

    function _subscribe(uint256 i, uint256 o, uint256 amount) internal {
        vm.prank(w(i));
        exchange.subscribeRofr(o, amount);
    }

    function _rofrOrder(uint256 amount, bool allOrNone) internal returns (uint256 o) {
        vm.prank(w(4));
        o = exchange.createOrder(amount, PAR, 0, 10 days, allOrNone);
    }

    function _status(uint256 o) internal view returns (uint8) {
        return uint8(exchange.orderStatus(o));
    }

    function test_TC_T10_proRataWithCap() public {
        uint256 o = _rofrOrder(100, false);
        _subscribe(1, o, 80);
        _subscribe(2, o, 50);
        _subscribe(3, o, 10); // 三人都已表态,可提前结束
        exchange.allocateRofr(o);
        assertEq(token.balanceOf(w(1)), 300_055);
        assertEq(token.balanceOf(w(2)), 200_035);
        assertEq(token.balanceOf(w(3)), 100_010);
        assertEq(_status(o), uint8(IShareExchange.OrderStatus.Filled));
        assertEq(voucher.availableOf(id(1)), RICH - 55 * PAR); // 多锁定的已退回
        assertEq(voucher.availableOf(id(2)), RICH - 35 * PAR);
        assertEq(_balance(id(4)), RICH + 100 * PAR);
    }

    function test_TC_T11_undersubscribedOpens() public {
        uint256 o = _rofrOrder(100, false);
        _subscribe(1, o, 30);
        _subscribe(2, o, 20);
        vm.expectRevert(abi.encodeWithSelector(IShareExchange.RofrNotEnded.selector, o));
        exchange.allocateRofr(o);
        skip(7 days);
        exchange.allocateRofr(o);
        assertEq(exchange.getOrder(o).remaining, 50);
        assertEq(_status(o), uint8(IShareExchange.OrderStatus.Open));
        _fill(60, o, 20);
        // 已有认购成交的挂单仍可正常撤销
        vm.prank(w(4));
        exchange.cancelOrder(o);
        assertEq(token.availableOf(w(4)), 400_000 - 70);
    }

    function test_TC_T12_outsiderMustWait() public {
        uint256 o = _rofrOrder(100, false);
        vm.expectRevert(abi.encodeWithSelector(IShareExchange.RofrActive.selector, o));
        _fill(60, o, 1);
        vm.expectRevert(abi.encodeWithSelector(IShareExchange.NotRofrParty.selector, o, w(60)));
        _subscribe(60, o, 1);
        vm.expectRevert(abi.encodeWithSelector(IShareExchange.NotRofrParty.selector, o, w(4)));
        _subscribe(4, o, 1);
    }

    function test_TC_T13_outOfBandRefundsAll() public {
        uint256 o = _rofrOrder(100, false);
        _subscribe(1, o, 100);
        assertEq(voucher.availableOf(id(1)), RICH - 100 * PAR);
        _publishNav(1_200_000_000);
        skip(7 days);
        vm.expectRevert(
            abi.encodeWithSelector(
                IShareExchange.OrderNotActive.selector, o, IShareExchange.OrderStatus.ExpiredOutOfBand
            )
        );
        exchange.allocateRofr(o);
        exchange.closeInvalidOrders(_ids(o));
        assertEq(voucher.availableOf(id(1)), RICH);
        assertEq(token.availableOf(w(4)), 400_000);
    }

    function test_TC_T14_cannotCancelAfterSubscription() public {
        uint256 o = _rofrOrder(100, false);
        _subscribe(1, o, 1);
        vm.expectRevert(abi.encodeWithSelector(IShareExchange.RofrHasSubscriptions.selector, o));
        vm.prank(w(4));
        exchange.cancelOrder(o);
    }

    function test_TC_T15_allDeclineEndsEarly() public {
        uint256 o = _rofrOrder(100, false);
        for (uint256 i = 1; i <= 3; ++i) {
            _subscribe(i, o, 0);
        }
        vm.expectRevert(abi.encodeWithSelector(IShareExchange.AlreadyResponded.selector, o, id(1)));
        _subscribe(1, o, 1);
        exchange.allocateRofr(o);
        assertEq(_status(o), uint8(IShareExchange.OrderStatus.Open));
        assertEq(exchange.getOrder(o).expiresAt, block.timestamp + 10 days); // 公开时长不变
        _fill(60, o, 100);
    }

    function test_TC_T16_switchOnlyAffectsNewOrders() public {
        vm.prank(p.governance);
        exchange.setRofrConfig(false, 7 days);
        uint256 o = _rofrOrder(1, false);
        _enableRofr();
        _fill(60, o, 1);
    }

    function test_TC_T17_allOrNoneUndersubscribed() public {
        uint256 o = _rofrOrder(100, true);
        _subscribe(1, o, 50);
        skip(7 days);
        exchange.allocateRofr(o);
        assertEq(token.balanceOf(w(1)), 300_000);
        assertEq(voucher.availableOf(id(1)), RICH);
        assertEq(exchange.getOrder(o).remaining, 100);
        _fill(60, o, 100);
    }

    /// 分配前被冻结或欠款的认购者不会卡住其他人
    function test_ineligibleSubscriberIsSkipped() public {
        uint256 o = _rofrOrder(100, false);
        bytes32 ref = _deposit(id(2), 5);
        _subscribe(1, o, 100);
        vm.startPrank(w(2));
        exchange.subscribeRofr(o, 100);
        voucher.requestWithdrawal(voucher.availableOf(id(2)));
        vm.stopPrank();
        vm.prank(p.governance);
        voucher.reverseDeposit(ref);
        assertEq(voucher.debtOf(id(2)), 5);
        _subscribe(3, o, 100);
        _freeze(3); // 认购随冻结撤销
        exchange.allocateRofr(o);
        assertEq(token.balanceOf(w(1)), 300_100);
        assertEq(voucher.availableOf(id(3)), RICH);
        assertEq(voucher.availableOf(id(2)), 100 * PAR);
    }

    /// 任意认购量:总分配 = min(需求, 挂单量),每人不超过认购量,资金和股份守恒
    function testFuzz_allocation(uint256 size, uint256 a, uint256 b, uint256 e) public {
        size = bound(size, 1, 400_000);
        uint256[3] memory want = [bound(a, 0, size), bound(b, 0, size), bound(e, 0, size)];
        uint256[3] memory held = [uint256(300_000), 200_000, 100_000];
        uint256 o = _rofrOrder(size, false);
        uint256 demand;
        for (uint256 i; i < 3; ++i) {
            _subscribe(i + 1, o, want[i]);
            demand += want[i];
        }
        exchange.allocateRofr(o);
        uint256 given;
        for (uint256 i; i < 3; ++i) {
            uint256 got = token.balanceOf(w(i + 1)) - held[i];
            assertLe(got, want[i]);
            assertEq(voucher.availableOf(id(i + 1)), RICH - got * PAR);
            // 超额时,每人至少得到按比例向下取整的数量(或其认购量)
            if (demand > size) {
                uint256 floor = size * held[i] / 600_000;
                assertGe(got, want[i] < floor ? want[i] : floor);
            }
            given += got;
        }
        assertEq(given, demand < size ? demand : size);
        assertEq(_balance(id(4)), RICH + given * PAR);
        assertEq(token.totalLocked(), size - given);
    }
}
