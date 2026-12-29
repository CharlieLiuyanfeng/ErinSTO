// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.24;

import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {Market} from "./Base.t.sol";
import {EvilSettlement} from "./mocks/EvilSettlement.sol";
import {ICashVoucher} from "../src/interfaces/ICashVoucher.sol";
import {IIdentityRegistry} from "../src/interfaces/IIdentityRegistry.sol";
import {INavOracle} from "../src/interfaces/INavOracle.sol";
import {ISettlement} from "../src/interfaces/ISettlement.sol";
import {IShareExchange} from "../src/interfaces/IShareExchange.sol";
import {IShareholderMeeting} from "../src/interfaces/IShareholderMeeting.sol";
import {IShareToken} from "../src/interfaces/IShareToken.sol";
import {ShareExchange} from "../src/ShareExchange.sol";

abstract contract BidBase is Market {
    function _bid(uint256 buyer, uint256 amount, uint256 price, bool allOrNone) internal returns (uint256) {
        vm.prank(w(buyer));
        return exchange.createBid(amount, price, 30 days, allOrNone);
    }

    function _sell(uint256 seller, uint256 bidId, uint256 amount) internal returns (uint256) {
        vm.prank(w(seller));
        return exchange.sellToBid(bidId, amount);
    }

    function _respond(uint256 i, uint256 o, uint256 amount) internal {
        vm.prank(w(i));
        exchange.subscribeRofr(o, amount);
    }

    function _cancel(uint256 i, uint256 o) internal {
        vm.prank(w(i));
        exchange.cancelOrder(o);
    }

    function _lockedFunds(uint256 i) internal view returns (uint256 locked) {
        (, locked) = voucher.balanceOf(id(i));
    }

    function _lockedShares(uint256 i) internal view returns (uint256 locked) {
        (locked,,) = token.encumbrancesOf(w(i));
    }

    function _is(uint256 o, IShareExchange.OrderStatus s) internal view {
        assertEq(uint8(exchange.orderStatus(o)), uint8(s));
    }

    function _expectNotActive(uint256 o, IShareExchange.OrderStatus s) internal {
        vm.expectRevert(abi.encodeWithSelector(IShareExchange.OrderNotActive.selector, o, s));
    }
}

/// @dev 未启用优先购买:响应买单后立即交割
contract BidTest is BidBase {
    uint256 internal constant CASH = 10_000_000;

    function setUp() public {
        _open(5);
        _newcomer(60);
    }

    function test_bidLocksFunds_partialFillsThenCancel() public {
        uint256 b = _bid(60, 100, 1050, false);
        assertEq(_lockedFunds(60), 105_000);
        assertEq(voucher.availableOf(id(60)), CASH - 105_000);
        uint256 sale = _sell(1, b, 40);
        assertEq(token.balanceOf(w(60)), 40);
        assertEq(token.balanceOf(w(1)), 960);
        assertEq(_lockedShares(1), 0);
        assertEq(_balance(id(1)), CASH + 42_000);
        assertEq(_lockedFunds(60), 63_000);
        assertEq(exchange.getOrder(b).remaining, 60);
        assertEq(exchange.getOrder(sale).bidId, b);
        _is(sale, IShareExchange.OrderStatus.Filled);
        _is(b, IShareExchange.OrderStatus.Open);

        vm.expectRevert(abi.encodeWithSelector(IShareExchange.NotSeller.selector, b));
        _cancel(1, b);
        _cancel(60, b);
        assertEq(_lockedFunds(60), 0);
        assertEq(voucher.availableOf(id(60)), CASH - 42_000);
        _expectNotActive(b, IShareExchange.OrderStatus.Cancelled);
        _sell(1, b, 1);
    }

    function test_bidFilledClosesBid() public {
        uint256 b = _bid(2, 100, PAR, false);
        _sell(1, b, 60);
        _sell(3, b, 40);
        _is(b, IShareExchange.OrderStatus.Filled);
        assertEq(exchange.activeOrdersOf(id(2)).length, 0);
        assertEq(exchange.activeOrdersOf(id(1)).length, 0);
        assertEq(token.balanceOf(w(2)), 1100);
        assertEq(_lockedFunds(2), 0);
    }

    function test_bidPriceBoundsCheckedTwice() public {
        vm.expectRevert(abi.encodeWithSelector(INavOracle.PriceOutOfBand.selector, 1101, 900, 1100));
        _bid(60, 1, 1101, false);
        vm.expectRevert(abi.encodeWithSelector(INavOracle.PriceOutOfBand.selector, 899, 900, 1100));
        _bid(60, 1, 899, false);
        uint256 b = _bid(60, 10, 1090, false);
        _publishNav(950_000_000); // 上限变为 1045
        _expectNotActive(b, IShareExchange.OrderStatus.ExpiredOutOfBand);
        _sell(1, b, 1);
        assertEq(_lockedFunds(60), 10_900);
        _publishNav(NAV_TOTAL); // 回到区间内也不恢复
        _expectNotActive(b, IShareExchange.OrderStatus.ExpiredOutOfBand);
        _sell(1, b, 1);
        exchange.closeInvalidOrders(_ids(b));
        assertEq(_lockedFunds(60), 0);
        _expectNotActive(b, IShareExchange.OrderStatus.ExpiredOutOfBand);
        exchange.closeInvalidOrders(_ids(b));
    }

    function test_noBidDuringNavNotice() public {
        uint256 b = _bid(60, 1, PAR, false);
        _approveNav(_submit(_report(NAV_TOTAL)));
        bytes memory closed =
            abi.encodeWithSelector(INavOracle.TradingUnavailable.selector, INavOracle.NavState.PendingNotice);
        vm.expectRevert(closed);
        _bid(60, 1, PAR, false);
        vm.expectRevert(closed);
        _sell(1, b, 1);
        _cancel(60, b); // 公示期仍可撤单
    }

    function test_bidExpiryBoundary() public {
        uint256 b = _bid(60, 2, PAR, false);
        skip(30 days - 1);
        _sell(1, b, 1);
        skip(1);
        _expectNotActive(b, IShareExchange.OrderStatus.Expired);
        _sell(1, b, 1);
        exchange.closeInvalidOrders(_ids(b));
        assertEq(_lockedFunds(60), 0);
    }

    function test_bidInputs() public {
        vm.expectRevert(abi.encodeWithSelector(IShareExchange.InvalidQuantity.selector, 0));
        _bid(60, 0, PAR, false);
        vm.expectRevert(abi.encodeWithSelector(IShareExchange.InvalidQuantity.selector, SUPPLY + 1));
        _bid(60, SUPPLY + 1, PAR, false);
        vm.startPrank(w(60));
        vm.expectRevert(abi.encodeWithSelector(IShareExchange.InvalidDuration.selector, 0));
        exchange.createBid(1, PAR, 0, false);
        vm.expectRevert(abi.encodeWithSelector(IShareExchange.InvalidDuration.selector, uint64(30 days + 1)));
        exchange.createBid(1, PAR, 30 days + 1, false);
        vm.stopPrank();
        vm.expectRevert(
            abi.encodeWithSelector(ISettlement.InsufficientFunds.selector, id(60), CASH, uint256(10_001) * PAR)
        );
        _bid(60, 10_001, PAR, false);
        // 两张买单不能重复占用同一笔资金
        _bid(60, 9_999, PAR, false);
        vm.expectRevert(abi.encodeWithSelector(ISettlement.InsufficientFunds.selector, id(60), PAR, 2 * PAR));
        _bid(60, 2, PAR, false);
    }

    function test_bidderMustBeEligible() public {
        vm.expectRevert(abi.encodeWithSelector(IShareExchange.BuyerNotEligible.selector, outsider));
        vm.prank(outsider);
        exchange.createBid(1, PAR, 1 days, false);
        _freeze(2);
        vm.expectRevert(abi.encodeWithSelector(IShareExchange.BuyerNotEligible.selector, w(2)));
        _bid(2, 1, PAR, false);
        bytes32 ref = _deposit(id(3), 5);
        vm.startPrank(w(3));
        voucher.requestWithdrawal(voucher.availableOf(id(3)));
        vm.stopPrank();
        vm.prank(p.governance);
        voucher.reverseDeposit(ref);
        vm.expectRevert(abi.encodeWithSelector(ICashVoucher.AccountInDebt.selector, id(3), 5));
        _bid(3, 1, PAR, false);
    }

    function test_sellInputs() public {
        uint256 b = _bid(2, 100, PAR, true);
        vm.expectRevert(abi.encodeWithSelector(IShareExchange.PartialFillNotAllowed.selector, b));
        _sell(1, b, 99);
        vm.expectRevert(abi.encodeWithSelector(IShareExchange.InvalidQuantity.selector, 0));
        _sell(1, b, 0);
        vm.expectRevert(abi.encodeWithSelector(IShareExchange.InvalidQuantity.selector, 101));
        _sell(1, b, 101);
        _bindSecond(2);
        vm.expectRevert(abi.encodeWithSelector(IShareExchange.SelfTrade.selector, id(2)));
        vm.prank(w2(2));
        exchange.sellToBid(b, 100);
        // 没有持股的人不能卖
        _expectReject(IShareToken.TransferCode.InsufficientAvailable, w(60), address(0), 100);
        _sell(60, b, 100);
        _expectReject(IShareToken.TransferCode.SenderNotEligible, outsider, address(0), 100);
        vm.prank(outsider);
        exchange.sellToBid(b, 100);
        _sell(1, b, 100);
    }

    function test_sidesCannotBeMixed() public {
        uint256 b = _bid(60, 1, PAR, false);
        uint256 o = _order(1, 1, PAR);
        vm.expectRevert(abi.encodeWithSelector(IShareExchange.WrongSide.selector, b));
        _fill(2, b, 1);
        vm.expectRevert(abi.encodeWithSelector(IShareExchange.WrongSide.selector, o));
        _sell(2, o, 1);
    }

    function test_bidsAndSalesShareOrderLimit() public {
        uint256 b = _bid(60, 1, PAR, false);
        for (uint256 i; i < 10; ++i) {
            _order(1, 1, PAR);
            _bid(1, 1, PAR, false);
        }
        bytes memory full = abi.encodeWithSelector(IShareExchange.TooManyActiveOrders.selector, id(1));
        vm.expectRevert(full);
        _bid(1, 1, PAR, false);
        vm.expectRevert(full);
        _order(1, 1, PAR);
        vm.expectRevert(full);
        _sell(1, b, 1);
    }

    function test_pauseStopsBidsButNotCancel() public {
        uint256 b = _bid(60, 1, PAR, false);
        vm.prank(p.compliance);
        exchange.pauseTrading();
        vm.expectRevert(ShareExchange.TradingIsPaused.selector);
        _bid(60, 1, PAR, false);
        vm.expectRevert(ShareExchange.TradingIsPaused.selector);
        _sell(1, b, 1);
        _cancel(60, b);
        assertEq(_lockedFunds(60), 0);
    }

    function test_freezeCancelsBids() public {
        uint256 b = _bid(2, 10, PAR, false);
        _freeze(2);
        _is(b, IShareExchange.OrderStatus.Cancelled);
        assertEq(_lockedFunds(2), 0);
    }

    /// 买方资格在挂单后失效(到期或限制)时,股份不会过户
    function test_bidderLosesEligibilityBeforeSale() public {
        uint256 b = _bid(60, 10, PAR, false);
        _restrict(60, IIdentityRegistry.InvestorStatus.Suspended);
        vm.expectRevert();
        _sell(1, b, 1);
        assertEq(token.balanceOf(w(60)), 0);
        assertEq(_lockedShares(1), 0);
    }

    function test_onlyCorporateActionsVoidBids() public {
        address[4] memory who = [p.governance, p.compliance, w(1), outsider];
        for (uint256 i; i < 4; ++i) {
            _expectUnauthorized(who[i]);
            vm.prank(who[i]);
            exchange.voidOpenBids();
        }
    }

    function test_splitVoidsBidsOfNonHolders() public {
        uint256 b = _bid(60, 10, PAR, false);
        uint256 own = _bid(2, 10, PAR, false);
        bytes32 r = _pass(IShareholderMeeting.Matter.Split, abi.encode(2));
        vm.prank(p.governance);
        corporate.split(2, r);
        _is(own, IShareExchange.OrderStatus.Cancelled);
        assertEq(_lockedFunds(2), 0);
        _is(b, IShareExchange.OrderStatus.Cancelled);
        _expectNotActive(b, IShareExchange.OrderStatus.Cancelled);
        _sell(1, b, 1);
        exchange.closeInvalidOrders(_ids(b));
        assertEq(_lockedFunds(60), 0);
        uint256 b2 = _bid(60, 10, 500, false); // 之后的买单不受影响
        _sell(1, b2, 10);
    }

    function test_reentrancyThroughSettlement() public {
        EvilSettlement evil = new EvilSettlement();
        vm.prank(p.governance);
        exchange.setSettlement(address(evil));
        uint256 b = _bid(60, 10, PAR, false);
        evil.arm(address(exchange), abi.encodeCall(exchange.sellToBid, (b, 1)));
        _sell(1, b, 1);
        assertFalse(evil.reentered());
        assertEq(bytes4(evil.lastRevert()), ReentrancyGuard.ReentrancyGuardReentrantCall.selector);
        assertEq(exchange.getOrder(b).remaining, 9);
    }

    function testFuzz_sellToBid(uint256 bps, uint256 price, uint256 wanted, uint256 amount) public {
        _setBand(uint16(bound(bps, 1, 5000)));
        INavOracle.PriceVersion memory v = oracle.getVersion(oracle.currentVersion());
        price = bound(price, v.minPrice, v.maxPrice);
        wanted = bound(wanted, 1, 1000);
        amount = bound(amount, 1, wanted);
        uint256 b = _bid(60, wanted, price, false);
        uint256 total = voucher.totalVouchers();
        _sell(1, b, amount);
        assertEq(_balance(id(1)), CASH + amount * price);
        assertEq(_balance(id(60)), CASH - amount * price);
        assertEq(_lockedFunds(60), (wanted - amount) * price);
        assertEq(voucher.totalVouchers(), total);
        assertEq(token.balanceOf(w(60)), amount);
        assertEq(token.balanceOf(w(1)), 1000 - amount);
        assertEq(token.totalLocked(), 0);
    }

    function testFuzz_outOfBandBidRejected(uint256 bps, uint256 price) public {
        _setBand(uint16(bound(bps, 1, 5000)));
        INavOracle.PriceVersion memory v = oracle.getVersion(oracle.currentVersion());
        price = bound(price, 0, 1e30);
        vm.assume(price < v.minPrice || price > v.maxPrice);
        vm.expectRevert(abi.encodeWithSelector(INavOracle.PriceOutOfBand.selector, price, v.minPrice, v.maxPrice));
        _bid(60, 1, price, false);
    }
}

/// @dev 50 人满额时的买单
contract BidCapTest is BidBase {
    function setUp() public {
        _open(50);
        _newcomer(60);
    }

    function test_cap_newBidderNeedsWholePosition() public {
        uint256 b = _bid(60, 1000, PAR, false);
        _expectReject(IShareToken.TransferCode.HolderCapExceeded, w(1), w(60), 999);
        _sell(1, b, 999);
        assertEq(_lockedShares(1), 0);
        _sell(1, b, 1000); // 老股东全部卖出,名额由新股东接替
        assertEq(token.holderCount(), 50);
        assertEq(token.balanceOf(w(1)), 0);
        assertEq(token.balanceOf(w(60)), 1000);
    }

    /// 通知期内其他股东认购了一部分,原股东仍全部卖出,新股东可以接替名额
    function test_cap_rofrPartThenNewBidder() public {
        _enableRofr();
        uint256 sale = _sell(1, _bid(60, 1000, PAR, false), 1000);
        _respond(2, sale, 300);
        skip(7 days);
        exchange.allocateRofr(sale);
        assertEq(token.balanceOf(w(60)), 700);
        assertEq(token.balanceOf(w(2)), 1300);
        assertEq(token.holderCount(), 50);
    }

    /// 响应时有名额、期满时已满:优先认购照常成交,其余退回,不会卡住
    function test_cap_filledDuringNotice() public {
        uint256 exit = _bid(2, 1000, PAR, false);
        _sell(1, exit, 1000); // 剩 49 人
        _enableRofr();
        uint256 sale = _sell(3, _bid(60, 500, PAR, false), 500);
        _respond(2, sale, 100);
        vm.prank(p.governance);
        exchange.setRofrConfig(false, 7 days);
        _newcomer(61);
        _sell(4, _bid(61, 1, PAR, false), 1); // 占用最后一个名额
        skip(7 days);
        exchange.allocateRofr(sale);
        assertEq(token.balanceOf(w(2)), 2100);
        assertEq(token.balanceOf(w(60)), 0);
        assertEq(token.balanceOf(w(3)), 900);
        assertEq(_lockedShares(3), 0);
        assertEq(_lockedFunds(60), 0);
        _is(sale, IShareExchange.OrderStatus.Cancelled);
        assertEq(token.holderCount(), 50);
    }

    /// 冻结时撤销 20 张各有 48 人认购、响应买单产生的卖单
    function test_gas_freezeWithAcceptedBids() public {
        _enableRofr();
        for (uint256 i; i < 20; ++i) {
            uint256 sale = _sell(1, _bid(2, 1, PAR, false), 1);
            for (uint256 k = 3; k <= 50; ++k) {
                _respond(k, sale, 1);
            }
        }
        bytes32 caseId = _proposeFreeze(1, address(0), 0);
        vm.prank(c.auditor);
        uint256 before = gasleft();
        cases.approveReview(caseId);
        uint256 used = before - gasleft();
        emit log_named_uint("freeze with accepted bids gas", used);
        assertLt(used, 30_000_000);
        assertEq(_lockedFunds(2), 0);
        assertEq(_lockedFunds(3), 0);
    }
}

/// @dev 启用优先购买。甲 300,000、乙 200,000、丙 100,000、卖方(4)400,000,新人 60
contract BidRofrTest is BidBase {
    uint256 internal constant RICH = 100_000_000_000;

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

    function test_noticeStartsWhenSellerResponds() public {
        uint256 b = _bid(60, 100, PAR, false);
        _is(b, IShareExchange.OrderStatus.Open);
        assertEq(exchange.rofrParties(b).length, 0);
        skip(3 days);
        uint256 sale = _sell(4, b, 60);
        IShareExchange.Order memory o = exchange.getOrder(sale);
        assertEq(o.rofrEndsAt, block.timestamp + 7 days);
        assertEq(o.designatedBuyer, id(60));
        assertEq(o.maker, w(4));
        _is(sale, IShareExchange.OrderStatus.Rofr);
        assertEq(token.balanceOf(w(60)), 0); // 期内不过户
        assertEq(_lockedShares(4), 60);
        assertEq(_lockedFunds(60), 100 * PAR);
        vm.expectRevert(abi.encodeWithSelector(IShareExchange.RofrActive.selector, sale));
        _fill(60, sale, 60);
        vm.expectRevert(abi.encodeWithSelector(IShareExchange.RofrNotEnded.selector, sale));
        exchange.allocateRofr(sale);
    }

    function test_partPreempted_restGoesToBidder() public {
        uint256 b = _bid(60, 100, PAR, false);
        uint256 sale = _sell(4, b, 100);
        _is(b, IShareExchange.OrderStatus.Filled);
        _respond(1, sale, 30);
        _respond(2, sale, 0);
        skip(7 days);
        exchange.allocateRofr(sale);
        assertEq(token.balanceOf(w(1)), 300_030);
        assertEq(token.balanceOf(w(60)), 70);
        assertEq(_balance(id(4)), RICH + 100 * PAR);
        assertEq(voucher.availableOf(id(60)), 10_000_000 - 70 * PAR); // 被认购的 30 枚已解冻
        assertEq(_lockedFunds(60), 0);
        assertEq(token.totalLocked(), 0);
        _is(sale, IShareExchange.OrderStatus.Filled);
    }

    function test_allPreempted_bidderRefunded() public {
        uint256 sale = _sell(4, _bid(60, 100, PAR, false), 100);
        _respond(1, sale, 100);
        _respond(2, sale, 100);
        _respond(3, sale, 0);
        exchange.allocateRofr(sale); // 全员表态,提前结束
        assertEq(token.balanceOf(w(1)), 300_060);
        assertEq(token.balanceOf(w(2)), 200_040);
        assertEq(token.balanceOf(w(60)), 0);
        assertEq(voucher.availableOf(id(60)), 10_000_000);
        _is(sale, IShareExchange.OrderStatus.Filled);
    }

    /// 买方也是股东:与其他认购者一起按持股比例分配
    function test_bidderWhoIsHolderSharesProRata() public {
        uint256 sale = _sell(4, _bid(2, 100, PAR, false), 100);
        vm.expectRevert(abi.encodeWithSelector(IShareExchange.AlreadyResponded.selector, sale, id(2)));
        _respond(2, sale, 1);
        _respond(1, sale, 100);
        _respond(3, sale, 0);
        exchange.allocateRofr(sale); // 买方不用表态
        assertEq(token.balanceOf(w(1)), 300_060);
        assertEq(token.balanceOf(w(2)), 200_040);
        assertEq(voucher.availableOf(id(2)), RICH - 40 * PAR);
        assertEq(_lockedFunds(2), 0);
    }

    /// 须全部成交:其他股东合起来买不下全部时,全部归买方
    function test_allOrNoneNeverSplits() public {
        for (uint256 buyer = 2; buyer <= 60; buyer += 58) {
            uint256 snap = vm.snapshotState();
            uint256 sale = _sell(4, _bid(buyer, 100, PAR, true), 100);
            uint256 had = token.balanceOf(w(buyer));
            _respond(1, sale, 99);
            skip(7 days);
            exchange.allocateRofr(sale);
            assertEq(token.balanceOf(w(1)), 300_000);
            assertEq(token.balanceOf(w(buyer)), had + 100);
            assertEq(voucher.availableOf(id(1)), RICH);
            vm.revertToState(snap);

            sale = _sell(4, _bid(buyer, 100, PAR, true), 100);
            _respond(1, sale, 100);
            skip(7 days);
            exchange.allocateRofr(sale);
            assertEq(token.balanceOf(w(1)), 300_100);
            assertEq(token.balanceOf(w(buyer)), had);
            assertEq(_lockedFunds(buyer), 0);
            vm.revertToState(snap);
        }
    }

    function test_neitherSideCanWithdrawDuringNotice() public {
        uint256 b = _bid(60, 100, PAR, false);
        uint256 sale = _sell(4, b, 60);
        vm.expectRevert(abi.encodeWithSelector(IShareExchange.SaleCommitted.selector, sale));
        _cancel(4, sale);
        vm.expectRevert(abi.encodeWithSelector(IShareExchange.NotSeller.selector, sale));
        _cancel(60, sale);
        _cancel(60, b); // 只撤回没有人响应的部分
        assertEq(_lockedFunds(60), 60 * PAR);
        skip(7 days);
        exchange.allocateRofr(sale);
        assertEq(token.balanceOf(w(60)), 60);
        assertEq(_lockedFunds(60), 0);
    }

    function test_navMovesDuringNotice_refundsEveryone() public {
        uint256 sale = _sell(4, _bid(60, 100, PAR, false), 100);
        _respond(1, sale, 10);
        _publishNav(1_200_000_000);
        skip(7 days);
        _expectNotActive(sale, IShareExchange.OrderStatus.ExpiredOutOfBand);
        exchange.allocateRofr(sale);
        exchange.closeInvalidOrders(_ids(sale));
        assertEq(token.availableOf(w(4)), 400_000);
        assertEq(voucher.availableOf(id(1)), RICH);
        assertEq(voucher.availableOf(id(60)), 10_000_000);
    }

    function test_notSettledInTime_refundsEveryone() public {
        uint256 sale = _sell(4, _bid(60, 100, PAR, false), 100);
        skip(14 days - 1);
        _is(sale, IShareExchange.OrderStatus.Rofr);
        skip(1);
        _expectNotActive(sale, IShareExchange.OrderStatus.Expired);
        exchange.allocateRofr(sale);
        _cancel(4, sale); // 失效后卖方可以自行撤回
        assertEq(token.availableOf(w(4)), 400_000);
        assertEq(_lockedFunds(60), 0);
    }

    /// 买方在通知期内被冻结:其他股东的认购照常,剩余退回卖方;解冻后也不恢复
    function test_bidderFrozenDuringNotice() public {
        uint256 b = _bid(2, 100, PAR, false);
        uint256 sale = _sell(4, b, 80);
        _respond(1, sale, 30);
        _freeze(2);
        _is(b, IShareExchange.OrderStatus.Cancelled);
        assertEq(_lockedFunds(2), 80 * PAR);
        vm.prank(p.compliance);
        bytes32 caseId = cases.proposeUnfreeze(id(2), address(0), 0, WHY);
        vm.prank(p.governance);
        cases.executeCase(caseId);
        skip(7 days);
        exchange.allocateRofr(sale);
        assertEq(token.balanceOf(w(1)), 300_030);
        assertEq(token.balanceOf(w(2)), 200_000);
        assertEq(_lockedFunds(2), 0);
        assertEq(_lockedShares(4), 0);
        assertEq(token.balanceOf(w(4)), 399_970);
    }

    function test_sellerFrozenDuringNotice() public {
        uint256 sale = _sell(4, _bid(60, 100, PAR, false), 100);
        _respond(1, sale, 30);
        _freeze(4);
        _is(sale, IShareExchange.OrderStatus.Cancelled);
        assertEq(_lockedShares(4), 0);
        assertEq(_lockedFunds(60), 0);
        assertEq(_lockedFunds(1), 0);
    }

    function test_bidderInDebtDuringNotice() public {
        uint256 sale = _sell(4, _bid(60, 100, PAR, false), 100);
        bytes32 ref = _deposit(id(60), 5);
        vm.startPrank(w(60));
        voucher.requestWithdrawal(voucher.availableOf(id(60)));
        vm.stopPrank();
        vm.prank(p.governance);
        voucher.reverseDeposit(ref);
        skip(7 days);
        exchange.allocateRofr(sale);
        assertEq(token.balanceOf(w(60)), 0);
        assertEq(_lockedShares(4), 0);
        _is(sale, IShareExchange.OrderStatus.Cancelled);
    }

    /// 代币临时暂停只是推迟交割,不会作废
    function test_tokenPauseOnlyDelays() public {
        uint256 sale = _sell(4, _bid(60, 100, PAR, false), 100);
        skip(7 days);
        vm.prank(p.governance);
        token.pause();
        _expectReject(IShareToken.TransferCode.Paused, w(4), w(60), 100);
        exchange.allocateRofr(sale);
        vm.prank(p.governance);
        token.unpause();
        exchange.allocateRofr(sale);
        assertEq(token.balanceOf(w(60)), 100);
    }

    /// 关闭优先购买时挂的买单,响应时已开启,仍须走通知期,不能借买单绕过
    function test_switchAppliesAtResponse() public {
        vm.prank(p.governance);
        exchange.setRofrConfig(false, 7 days);
        uint256 b = _bid(60, 100, PAR, false);
        _enableRofr();
        _is(_sell(4, b, 100), IShareExchange.OrderStatus.Rofr);
    }

    /// 任意认购量:股份与资金守恒,买方得到的 = 总量 - 其他股东所得,且不低于其按比例的份额
    function testFuzz_allocationWithBidder(uint256 size, uint256 x, uint256 y, bool holder) public {
        size = bound(size, 1, 10_000);
        (x, y) = (bound(x, 0, size), bound(y, 0, size));
        uint256 buyer = holder ? 2 : 60;
        uint256 had = token.balanceOf(w(buyer));
        uint256 cash = voucher.availableOf(id(buyer));
        uint256 sale = _sell(4, _bid(buyer, size, PAR, false), size);
        _respond(1, sale, x);
        _respond(3, sale, y);
        skip(7 days);
        exchange.allocateRofr(sale);
        uint256 a = token.balanceOf(w(1)) - 300_000;
        uint256 e = token.balanceOf(w(3)) - 100_000;
        uint256 got = token.balanceOf(w(buyer)) - had;
        assertEq(a + e + got, size);
        assertLe(a, x);
        assertLe(e, y);
        if (holder) assertGe(got, size * 200_000 / 600_000);
        else assertEq(got, x + y >= size ? 0 : size - x - y);
        assertEq(voucher.availableOf(id(buyer)), cash - got * PAR);
        assertEq(voucher.availableOf(id(1)), RICH - a * PAR);
        assertEq(_balance(id(4)), RICH + size * PAR);
        assertEq(token.totalLocked(), 0);
    }
}
