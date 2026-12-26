// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.24;

import {Base} from "./Base.t.sol";
import {EquityToken} from "../src/EquityToken.sol";
import {NavOracle} from "../src/NavOracle.sol";
import {MockVoucher} from "./mocks/Mocks.sol";

contract NavOracleTest is Base {
    function setUp() public {
        _deploy(EquityToken.CountMode.ByInvestor, new MockVoucher());
        _genesis(2);
    }

    function _propose(uint256 perToken) internal returns (uint256 id) {
        vm.prank(submitter);
        id = oracle.proposeNav(WHY, 202612, perToken * SUPPLY, perToken, 0);
    }

    function _approve(uint256 id) internal {
        vm.prank(reviewer);
        oracle.approveNav(id);
    }

    function _expectOut(uint256 price, uint256 lo, uint256 hi) internal {
        vm.expectRevert(abi.encodeWithSelector(NavOracle.PriceOutOfBand.selector, price, lo, hi));
        oracle.checkPrice(price);
    }

    function test_noNav_noPrice() public {
        vm.expectRevert(NavOracle.TradingUnavailable.selector);
        oracle.priceRange();
    }

    function test_navTakesEffectOnlyAfterReviewAndNotice() public {
        uint256 id = _propose(NAV);
        vm.warp(block.timestamp + 10 days);
        vm.expectRevert(NavOracle.TradingUnavailable.selector); // 未复核,永不生效
        oracle.priceRange();
        _approve(id);
        vm.warp(block.timestamp + 1 days - 1);
        vm.expectRevert(NavOracle.TradingUnavailable.selector);
        oracle.priceRange();
        vm.warp(block.timestamp + 1);
        (, uint256 lo, uint256 hi) = oracle.priceRange();
        assertEq(lo, 9e6);
        assertEq(hi, 11e6);
    }

    function test_notBeforeDelaysEffect() public {
        uint64 t = uint64(block.timestamp + 5 days);
        vm.prank(submitter);
        uint256 id = oracle.proposeNav(WHY, 202612, NAV * SUPPLY, NAV, t);
        _approve(id);
        vm.warp(t - 1);
        vm.expectRevert(NavOracle.TradingUnavailable.selector);
        oracle.priceRange();
        vm.warp(t);
        oracle.priceRange();
    }

    /// TC-P01、P02
    function test_priceBoundariesInclusive() public {
        _publishNav(NAV);
        oracle.checkPrice(9e6);
        oracle.checkPrice(11e6);
        _expectOut(8.99e6, 9e6, 11e6);
        _expectOut(11.01e6, 9e6, 11e6);
        vm.expectRevert(abi.encodeWithSelector(NavOracle.PriceNotOnTick.selector, 9.005e6, TICK));
        oracle.checkPrice(9.005e6);
    }

    /// TC-P03、P04:取整不放宽区间
    function test_roundingNeverWidensBand() public {
        _publishNav(10.03e6);
        _expectOut(9.02e6, 9.03e6, 11.03e6);
        oracle.checkPrice(9.03e6);
        oracle.checkPrice(11.03e6);
        _expectOut(11.04e6, 9.03e6, 11.03e6);
        _publishNav(10.000001e6);
        _expectOut(9e6, 9.01e6, 11e6);
        oracle.checkPrice(9.01e6);
        oracle.checkPrice(11e6);
    }

    /// TC-P16、P17:净值为 0 或区间为空时停止交易
    function test_zeroOrTinyNavStopsTrading() public {
        _publishNav(0.005e6);
        vm.expectRevert(NavOracle.TradingUnavailable.selector);
        oracle.priceRange();
        _publishNav(0);
        vm.expectRevert(NavOracle.TradingUnavailable.selector);
        oracle.priceRange();
    }

    function test_bandChangeHasNoticePeriodWithoutHalt() public {
        _publishNav(NAV);
        vm.prank(gov);
        oracle.setBandBps(500);
        (, uint256 lo,) = oracle.priceRange();
        assertEq(lo, 9e6);
        assertEq(oracle.bandBps(), 1000);

        // 公示期内不能再叠加另一个变更
        uint256 id = _propose(NAV);
        vm.prank(reviewer);
        vm.expectRevert(abi.encodeWithSelector(NavOracle.ChangePending.selector, block.timestamp + 1 days));
        oracle.approveNav(id);

        vm.warp(block.timestamp + 1 days);
        (, lo,) = oracle.priceRange();
        assertEq(lo, 9.5e6);
        assertEq(oracle.bandBps(), 500);
    }

    function test_bandChangeDoesNotExtendNavValidity() public {
        _publishNav(NAV);
        uint256 end = block.timestamp + 180 days;
        vm.warp(end - 2 days);
        _setBand(500);
        vm.warp(end);
        vm.expectRevert(abi.encodeWithSelector(NavOracle.NavExpired.selector, end));
        oracle.priceRange();
    }

    function test_cancelPendingVersion_resumesOldPrice() public {
        _publishNav(NAV);
        _approve(_propose(NAV * 2));
        vm.expectPartialRevert(NavOracle.NavPending.selector);
        oracle.priceRange();
        vm.startPrank(gov);
        oracle.cancelPendingVersion();
        oracle.checkPrice(NAV);
        vm.expectRevert(NavOracle.NothingPending.selector); // 已生效的不能撤
        oracle.cancelPendingVersion();
    }

    function test_proposeValidation() public {
        vm.startPrank(submitter);
        vm.expectRevert(abi.encodeWithSelector(NavOracle.NavPerTokenMismatch.selector, NAV, NAV * 10));
        oracle.proposeNav(WHY, 202612, NAV * SUPPLY, NAV * 10, 0);
        vm.expectRevert(NavOracle.ZeroValue.selector);
        oracle.proposeNav(bytes32(0), 202612, NAV * SUPPLY, NAV, 0);
        vm.stopPrank();
        _publishNav(NAV);
        vm.prank(submitter);
        vm.expectRevert(NavOracle.InvalidParameter.selector); // 审计期倒退
        oracle.proposeNav(WHY, 202611, NAV * SUPPLY, NAV, 0);
    }

    function test_reviewerCannotApproveReplacedOrOwnReport() public {
        uint256 first = _propose(NAV);
        vm.startPrank(submitter);
        vm.expectRevert(abi.encodeWithSelector(NavOracle.ProposalExists.selector, first));
        oracle.proposeNav(WHY, 202612, NAV * SUPPLY, NAV, 0);
        oracle.cancelProposal();
        vm.stopPrank();
        uint256 second = _propose(NAV * 5);
        vm.prank(reviewer);
        vm.expectRevert(abi.encodeWithSelector(NavOracle.NoSuchProposal.selector, first));
        oracle.approveNav(first);

        bytes32 role = oracle.NAV_REVIEWER_ROLE();
        vm.prank(gov);
        oracle.grantRole(role, submitter);
        vm.prank(submitter);
        vm.expectRevert(NavOracle.SelfReviewNotAllowed.selector);
        oracle.approveNav(second);
    }

    function test_permissionsAndParameterBounds() public {
        vm.prank(gov); // 治理不能提交 NAV
        vm.expectRevert();
        oracle.proposeNav(WHY, 202612, NAV * SUPPLY, NAV, 0);
        vm.startPrank(submitter); // 预言机不能改 X%
        vm.expectRevert();
        oracle.setBandBps(2000);
        vm.expectRevert();
        oracle.setTiming(0, 1);
        vm.expectRevert();
        oracle.cancelPendingVersion();
        vm.stopPrank();
        vm.startPrank(gov);
        vm.expectRevert(abi.encodeWithSelector(NavOracle.InvalidBand.selector, 0));
        oracle.setBandBps(0);
        vm.expectRevert(abi.encodeWithSelector(NavOracle.InvalidBand.selector, 3001));
        oracle.setBandBps(3001);
        vm.expectRevert(NavOracle.InvalidParameter.selector);
        oracle.setTiming(0, 0);
        vm.stopPrank();
    }

    /// 对任意 NAV、X%、价格:接受当且仅当 |price - nav| <= nav * X%(用未取整的整数式独立判断)
    function testFuzz_band(uint256 nav, uint256 bps, uint256 price) public {
        nav = bound(nav, 1, 1e30);
        bps = bound(bps, 1, 3000);
        price = bound(price, 1, nav * 3 / 2 / TICK + 2) * TICK;
        vm.prank(gov);
        oracle.setBandBps(uint16(bps));
        _publishNav(nav);
        uint256 diff = price > nav ? price - nav : nav - price;
        bool legal = diff * 10_000 <= nav * bps;
        (bool ok,) = address(oracle).staticcall(abi.encodeCall(oracle.checkPrice, (price)));
        assertEq(ok, legal);
    }
}
