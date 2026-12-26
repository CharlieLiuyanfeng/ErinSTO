// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.24;

import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {Base} from "./Base.t.sol";
import {EquityToken} from "../src/EquityToken.sol";
import {NavOracle} from "../src/NavOracle.sol";
import {ShareMarket} from "../src/ShareMarket.sol";
import {MockVoucher, FeeVoucher, ReentrantVoucher} from "./mocks/Mocks.sol";

contract ShareMarketTest is Base {
    address internal newcomer = holder(1000);

    function setUp() public {
        _setUpWith(new MockVoucher());
    }

    function _setUpWith(MockVoucher usd_) internal {
        _deploy(EquityToken.CountMode.ByInvestor, usd_);
        _genesis(50);
        _publishNav(NAV);
        _register(newcomer);
        _fund(newcomer);
        _fund(holder(2));
    }

    function _status(uint256 id) internal view returns (uint8) {
        return uint8(market.order(id).status);
    }

    // ------------------------------------------------ 正常流程

    function test_trade_swapsSharesAndCashAtomically() public {
        uint256 id = _order(holder(1), 1000, 10.5e6);
        assertEq(equity.balanceOf(holder(1)), 1000); // 挂单期间仍是股东
        assertEq(equity.availableBalanceOf(holder(1)), 0);
        assertEq(equity.balanceOf(address(market)), 0);

        _fill(holder(2), id, 400);
        assertEq(usd.balanceOf(holder(1)), 400 * 10.5e6);
        assertEq(equity.balanceOf(holder(2)), 1400);
        assertEq(market.order(id).remaining, 600);

        _fill(holder(2), id, 600);
        assertEq(_status(id), uint8(ShareMarket.Status.Filled));
        assertEq(equity.activeHolderCount(), 49);
        assertEq(equity.lockedBalance(holder(1)), 0);
    }

    function test_cancel_unlocksShares() public {
        uint256 id = _order(holder(1), 1000, NAV);
        vm.prank(outsider);
        vm.expectRevert(ShareMarket.NotSeller.selector);
        market.cancelOrder(id);
        vm.prank(holder(1));
        market.cancelOrder(id);
        assertEq(equity.availableBalanceOf(holder(1)), 1000);
        vm.prank(holder(2));
        vm.expectRevert(abi.encodeWithSelector(ShareMarket.OrderNotOpen.selector, id));
        market.fillOrder(id, 1);
    }

    function test_designatedBuyerOnly() public {
        vm.prank(holder(1));
        uint256 id = market.createOrder(10, NAV, uint64(block.timestamp + 1 days), holder(2));
        vm.prank(newcomer);
        vm.expectRevert(ShareMarket.NotDesignatedBuyer.selector);
        market.fillOrder(id, 10);
        _fill(holder(2), id, 10);
    }

    // ------------------------------------------------ 名额

    function test_cap_51stBuyerRejected_thenSucceedsAfterRelease() public {
        uint256 big = _order(holder(50), 100, NAV);
        _expectReject(EquityToken.Reason.HolderCapReached, holder(50), newcomer, 100);
        _fill(newcomer, big, 100);
        assertEq(usd.balanceOf(holder(50)), 0);

        _fill(holder(2), _order(holder(1), 1000, NAV), 1000); // 1 号股东清仓
        assertEq(equity.activeHolderCount(), 49);
        _fill(newcomer, big, 100);
        assertEq(equity.activeHolderCount(), 50);
        assertEq(equity.balanceOf(newcomer), 100);
    }

    function test_cap_fullExitSaleToNewcomer_dependsOnSwitch() public {
        uint256 id = _order(holder(1), 1000, NAV);
        vm.prank(gov);
        equity.setReplacementAllowed(false);
        _expectReject(EquityToken.Reason.HolderCapReached, holder(1), newcomer, 1000);
        _fill(newcomer, id, 1000);
        vm.prank(gov);
        equity.setReplacementAllowed(true);
        _expectReject(EquityToken.Reason.HolderCapReached, holder(1), newcomer, 999);
        _fill(newcomer, id, 999);
        _fill(newcomer, id, 1000);
        assertEq(equity.activeHolderCount(), 50);
    }

    // ------------------------------------------------ 价格双校验

    function test_create_rejectsOutOfBand() public {
        vm.startPrank(holder(1));
        vm.expectRevert(abi.encodeWithSelector(NavOracle.PriceOutOfBand.selector, 8.99e6, 9e6, 11e6));
        market.createOrder(1, 8.99e6, uint64(block.timestamp + 1), address(0));
        vm.expectRevert(abi.encodeWithSelector(NavOracle.PriceOutOfBand.selector, 11.01e6, 9e6, 11e6));
        market.createOrder(1, 11.01e6, uint64(block.timestamp + 1), address(0));
        vm.stopPrank();
    }

    function test_navChange_makesOldOrderUnfillable_andExpirable() public {
        uint256 low = _order(holder(1), 500, 9e6);
        uint256 high = _order(holder(1), 500, 11e6);
        _publishNav(12e6); // 新区间 10.8–13.2

        vm.prank(holder(2));
        vm.expectRevert(abi.encodeWithSelector(ShareMarket.OrderOutOfBand.selector, low));
        market.fillOrder(low, 1);
        assertEq(uint8(market.effectiveStatus(low)), uint8(ShareMarket.Status.ExpiredOutOfBand));

        uint256[] memory ids = new uint256[](2);
        (ids[0], ids[1]) = (low, high);
        assertEq(market.expireOrders(ids), 1);
        assertEq(_status(low), uint8(ShareMarket.Status.ExpiredOutOfBand));
        assertEq(equity.lockedBalance(holder(1)), 500);

        // 已置为失效的挂单,即使 NAV 回落也不会复活
        _publishNav(NAV);
        vm.prank(holder(2));
        vm.expectRevert(abi.encodeWithSelector(ShareMarket.OrderNotOpen.selector, low));
        market.fillOrder(low, 1);
        _fill(holder(2), high, 1); // 仍在区间内的挂单不受影响
    }

    function test_bandChange_alsoAppliesAtFill() public {
        uint256 inside = _order(holder(1), 1, 10.5e6);
        uint256 outside = _order(holder(1), 1, 10.8e6);
        _setBand(500);
        _fill(holder(2), inside, 1);
        vm.prank(holder(2));
        vm.expectRevert(abi.encodeWithSelector(ShareMarket.OrderOutOfBand.selector, outside));
        market.fillOrder(outside, 1);
    }

    /// TC-P08:从未标记过的挂单,NAV 越界后又回到区间内,仍不能成交
    function test_orderOnceOutOfBand_neverRevives_evenIfUnmarked() public {
        uint256 id = _order(holder(1), 1, 10.9e6);
        _publishNav(9.5e6);
        _publishNav(NAV);
        vm.prank(holder(2));
        vm.expectRevert(abi.encodeWithSelector(ShareMarket.OrderOutOfBand.selector, id));
        market.fillOrder(id, 1);
    }

    /// TC-P09、P10:新 NAV 公示期内停止挂单和成交,可以撤单
    function test_navNoticePeriod_haltsTradingButNotCancel() public {
        uint256 id = _order(holder(1), 10, NAV);
        vm.prank(submitter);
        uint256 r = oracle.proposeNav(WHY, 202612, 10.5e6 * SUPPLY, 10.5e6, 0);
        _fill(holder(2), id, 1); // 仅提交、未复核时不暂停
        vm.prank(reviewer);
        oracle.approveNav(r);
        uint256 t = block.timestamp + 1 days;
        bytes memory halted = abi.encodeWithSelector(NavOracle.NavPending.selector, t);
        vm.warp(t - 1);
        vm.prank(holder(2));
        vm.expectRevert(halted);
        market.fillOrder(id, 1);
        vm.prank(holder(1));
        vm.expectRevert(halted);
        market.createOrder(1, NAV, uint64(t + 1), address(0));
        uint256 snap = vm.snapshotState();
        vm.prank(holder(1));
        market.cancelOrder(id);
        vm.revertToState(snap);
        vm.warp(t);
        _fill(holder(2), id, 1);
    }

    function test_expiredNav_blocksCreateAndFill_butCancelWorks() public {
        uint256 end = block.timestamp + 180 days;
        vm.warp(end - 1);
        uint256 id = _order(holder(1), 2, NAV);
        _fill(holder(2), id, 1);
        vm.warp(end);
        vm.prank(holder(2));
        vm.expectRevert(abi.encodeWithSelector(NavOracle.NavExpired.selector, end));
        market.fillOrder(id, 1);
        vm.prank(holder(1));
        vm.expectRevert(abi.encodeWithSelector(NavOracle.NavExpired.selector, end));
        market.createOrder(1, NAV, uint64(end + 1), address(0));
        vm.prank(holder(1));
        market.cancelOrder(id);
    }

    function test_pause() public {
        uint256 id = _order(holder(1), 2, NAV);
        vm.prank(outsider);
        vm.expectRevert();
        market.pause();
        vm.prank(compliance);
        market.pause();
        vm.prank(holder(2));
        vm.expectRevert(Pausable.EnforcedPause.selector);
        market.fillOrder(id, 1);
        vm.prank(holder(1));
        market.cancelOrder(id);
        vm.prank(compliance);
        vm.expectRevert();
        market.unpause();
        vm.prank(gov);
        market.unpause();
        _order(holder(1), 2, NAV);
    }

    /// TC-T06:同一投资人用另一个钱包成交也算自成交
    function test_selfTradeAcrossOwnWalletsRejected() public {
        address second = holder(3000);
        _register(second, registry.investorOf(holder(1)));
        uint256 id = _order(holder(1), 1, NAV);
        vm.prank(second);
        vm.expectRevert(ShareMarket.SelfTrade.selector);
        market.fillOrder(id, 1);
    }

    function test_expiry() public {
        vm.prank(holder(1));
        vm.expectRevert(ShareMarket.InvalidExpiry.selector);
        market.createOrder(1, NAV, uint64(block.timestamp), address(0));
        vm.prank(holder(1));
        vm.expectRevert(ShareMarket.InvalidExpiry.selector);
        market.createOrder(1, NAV, uint64(block.timestamp + 30 days + 1), address(0));
        uint256 id = _order(holder(1), 10, NAV);
        vm.warp(market.order(id).expiry);
        vm.prank(holder(2));
        vm.expectRevert(abi.encodeWithSelector(ShareMarket.OrderExpired.selector, id));
        market.fillOrder(id, 1);
        uint256[] memory ids = new uint256[](1);
        ids[0] = id;
        market.expireOrders(ids);
        assertEq(_status(id), uint8(ShareMarket.Status.Expired));
        assertEq(equity.lockedBalance(holder(1)), 0);
    }

    // ------------------------------------------------ 合规与资金

    function test_frozenPartiesAndUnverifiedBuyerCannotTrade() public {
        uint256 id = _order(holder(1), 10, NAV);
        vm.prank(compliance);
        equity.setFrozen(holder(1), true);
        _expectReject(EquityToken.Reason.SenderFrozen, holder(1), holder(2), 1);
        _fill(holder(2), id, 1);
        _expectReject(EquityToken.Reason.SenderFrozen, holder(1), address(0), 1);
        _order(holder(1), 1, NAV);

        vm.startPrank(compliance);
        equity.setFrozen(holder(1), false);
        registry.setVerified(holder(2), false);
        registry.setVerified(holder(1), false); // 资格失效的卖方仍可卖出
        vm.stopPrank();
        _expectReject(EquityToken.Reason.RecipientNotVerified, holder(1), holder(2), 1);
        _fill(holder(2), id, 1);
        _fund(holder(3));
        _fill(holder(3), id, 1);
    }

    function test_cannotOversellAcrossOrdersOrOverfill() public {
        uint256 id = _order(holder(1), 700, NAV);
        _expectReject(EquityToken.Reason.InsufficientAvailable, holder(1), address(0), 301);
        _order(holder(1), 301, NAV);
        vm.prank(holder(2));
        vm.expectRevert(abi.encodeWithSelector(ShareMarket.AmountExceedsRemaining.selector, 701, 700));
        market.fillOrder(id, 701);
        vm.prank(holder(1));
        vm.expectRevert(ShareMarket.SelfTrade.selector);
        market.fillOrder(id, 1);
    }

    function test_paymentFailure_revertsShareTransfer() public {
        uint256 id = _order(holder(1), 10, NAV);
        vm.prank(holder(3)); // 没有资金和授权
        vm.expectRevert();
        market.fillOrder(id, 10);
        assertEq(equity.balanceOf(holder(1)), 1000);
        assertEq(equity.lockedBalance(holder(1)), 10);
        assertEq(market.order(id).remaining, 10);
    }

    function test_feeOnTransferPaymentRejected() public {
        _setUpWith(new FeeVoucher());
        uint256 id = _order(holder(1), 10, NAV);
        vm.prank(holder(2));
        vm.expectRevert(abi.encodeWithSelector(ShareMarket.PaymentMismatch.selector, 100e6, 99e6));
        market.fillOrder(id, 10);
    }

    function test_reentrancyBlocked() public {
        ReentrantVoucher evil = new ReentrantVoucher();
        _setUpWith(evil);
        uint256 id = _order(holder(1), 10, NAV);
        evil.arm(market, abi.encodeCall(market.fillOrder, (id, 1)));
        _fill(holder(2), id, 1);
        assertFalse(evil.reentered());
        assertEq(bytes4(evil.lastRevert()), ReentrancyGuard.ReentrancyGuardReentrantCall.selector);
        assertEq(market.order(id).remaining, 9); // 只成交一次
    }

    // ------------------------------------------------ 模糊测试

    function testFuzz_trade(uint256 price, uint256 bps, uint256 amount, uint256 fillAmount) public {
        bps = bound(bps, 1, 3_000);
        amount = bound(amount, 1, 1000);
        fillAmount = bound(fillAmount, 1, amount);
        _setBand(uint16(bps));
        (, uint256 lo, uint256 hi) = oracle.priceRange();
        price = bound(price, lo / TICK, hi / TICK) * TICK;
        uint256 id = _order(holder(1), amount, price);
        uint256 cashBefore = usd.balanceOf(holder(2));
        _fill(holder(2), id, fillAmount);
        assertEq(usd.balanceOf(holder(1)), fillAmount * price);
        assertEq(cashBefore - usd.balanceOf(holder(2)), fillAmount * price);
        assertEq(equity.balanceOf(holder(2)), 1000 + fillAmount);
        assertEq(equity.lockedBalance(holder(1)), amount - fillAmount);
    }

    /// NAV 任意变动后,成交成功当且仅当价格落在新区间
    function testFuzz_fillAfterNavMove(uint256 price, uint256 newNav) public {
        price = bound(price, 900, 1100) * TICK;
        newNav = bound(newNav, 5e6, 20e6);
        uint256 id = _order(holder(1), 10, price);
        _publishNav(newNav);
        uint256 diff = price > newNav ? price - newNav : newNav - price;
        if (diff * 10 > newNav) vm.expectRevert(abi.encodeWithSelector(ShareMarket.OrderOutOfBand.selector, id));
        _fill(holder(2), id, 10);
    }
}
