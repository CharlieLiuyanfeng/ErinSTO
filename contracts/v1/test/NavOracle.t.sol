// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.24;

import {Market} from "./Base.t.sol";
import {INavOracle} from "../src/interfaces/INavOracle.sol";
import {IShareExchange} from "../src/interfaces/IShareExchange.sol";

contract NavOracleTest is Market {
    function setUp() public {
        _open(3);
    }

    function _expectState(INavOracle.NavState s) internal {
        vm.expectRevert(abi.encodeWithSelector(INavOracle.TradingUnavailable.selector, s));
    }

    function _expectBand(uint256 price, uint256 lo, uint256 hi) internal {
        vm.expectRevert(abi.encodeWithSelector(INavOracle.PriceOutOfBand.selector, price, lo, hi));
        oracle.requirePriceInBand(price);
    }

    function _current() internal view returns (INavOracle.PriceVersion memory) {
        return oracle.getVersion(oracle.currentVersion());
    }

    function _expectOrderDead(uint256 orderId) internal {
        vm.expectRevert(
            abi.encodeWithSelector(
                IShareExchange.OrderNotActive.selector, orderId, IShareExchange.OrderStatus.ExpiredOutOfBand
            )
        );
    }

    function test_TC_P01_P02_boundaries() public {
        _fill(2, _order(1, 1, 900), 1);
        _fill(2, _order(1, 1, 1100), 1);
        _expectBand(899, 900, 1100);
        _expectBand(1101, 900, 1100);
    }

    function test_TC_P03_P04_rounding() public {
        _publishNav(1_003_000_000); // 10.03
        _expectBand(902, 903, 1103);
        _expectBand(1104, 903, 1103);
        oracle.requirePriceInBand(903);
        oracle.requirePriceInBand(1103);
        _publishNav(1_000_000_100); // 10.000001
        assertEq(_current().navPerToken, 10_000_001);
        _expectBand(900, 901, 1100);
        oracle.requirePriceInBand(901);
        oracle.requirePriceInBand(1100);
    }

    function test_TC_P05_P06_P07_navMovesOrders() public {
        uint256 high = _order(1, 1, 1090);
        uint256 mid = _order(1, 1, 1000);
        uint256 keep = _order(1, 1, 1000);
        _publishNav(1_050_000_000);
        _fill(2, keep, 1);
        _publishNav(950_000_000);
        _expectOrderDead(high);
        _fill(2, high, 1);
        _publishNav(1_200_000_000);
        _expectOrderDead(mid);
        _fill(2, mid, 1);
    }

    function test_TC_P08_neverRevives() public {
        uint256 o = _order(1, 1, 1090);
        _publishNav(950_000_000);
        _publishNav(NAV_TOTAL);
        _expectOrderDead(o);
        _fill(2, o, 1);
    }

    function test_TC_P09_P10_noticePeriodHalts() public {
        uint256 o = _order(1, 3, 1000);
        uint256 navId = _submit(_report(1_050_000_000));
        _fill(2, o, 1); // 仅提交不暂停
        _approveNav(navId);
        skip(24 hours - 1);
        _expectState(INavOracle.NavState.PendingNotice);
        _fill(2, o, 1);
        _expectState(INavOracle.NavState.PendingNotice);
        _order(1, 1, 1000);
        skip(1);
        _fill(2, o, 1);
        assertEq(_current().navId, navId);
        vm.prank(w(1));
        exchange.cancelOrder(o);
    }

    function test_TC_P11_P12_expiry() public {
        skip(180 days - 1);
        uint256 o = _order(1, 2, 1000);
        _fill(2, o, 1);
        skip(1);
        _expectState(INavOracle.NavState.Expired);
        _fill(2, o, 1);
        _publishNav(1_020_000_000);
        _fill(2, o, 1);
    }

    function test_TC_P13_bandChange() public {
        uint256 a = _order(1, 2, 1050);
        uint256 b = _order(1, 1, 1080);
        vm.prank(p.governance);
        oracle.scheduleBand(500);
        _fill(2, a, 1); // 公示期内不暂停,仍按旧区间
        assertEq(oracle.bandBps(), 1000);
        skip(24 hours);
        assertEq(oracle.bandBps(), 500);
        _fill(2, a, 1);
        _expectOrderDead(b);
        _fill(2, b, 1);
    }

    function test_TC_P14_roleSeparation() public {
        _expectUnauthorized(p.navSubmitter);
        vm.prank(p.navSubmitter);
        oracle.scheduleBand(500);
        INavOracle.NavReport memory r = _report(1);
        bytes memory sig = _sign(r);
        _expectUnauthorized(p.governance);
        vm.prank(p.governance);
        oracle.submitNav(r, sig);
    }

    function test_TC_P16_P17_unusable() public {
        _publishNav(0);
        _expectState(INavOracle.NavState.Unusable);
        _order(1, 1, 1);
        _publishNav(500_000); // 0.005
        assertEq(_current().minPrice, 1);
        assertEq(_current().maxPrice, 0);
        _expectState(INavOracle.NavState.Unusable);
        _order(1, 1, 1);
    }

    function test_TC_P18_bandLimits() public {
        vm.startPrank(p.governance);
        vm.expectRevert(abi.encodeWithSelector(INavOracle.InvalidBand.selector, 0));
        oracle.scheduleBand(0);
        vm.expectRevert(abi.encodeWithSelector(INavOracle.InvalidBand.selector, 5001));
        oracle.scheduleBand(5001);
        oracle.scheduleBand(1);
        oracle.scheduleBand(5000);
    }

    /// 默认 ±30% 与上限 ±50%:边界价格可以挂单,差 1 分即拒绝
    function test_TC_P18_defaultAndMaxBand() public {
        _setBand(3000);
        _expectBand(699, 700, 1300);
        _expectBand(1301, 700, 1300);
        _order(1, 1, 700);
        uint256 top = _order(1, 1, 1300);
        _setBand(5000);
        _expectBand(499, 500, 1500);
        _expectBand(1501, 500, 1500);
        _order(1, 1, 500);
        _fill(2, _order(1, 1, 1500), 1);
        _setBand(3000);
        _fill(2, top, 1); // 放宽再收回,没有越过界的挂单仍有效
    }

    function test_TC_P20_tradesDoNotMoveNav() public {
        _fill(2, _order(1, 1, 1100), 1);
        assertEq(_current().navPerToken, 10_000_000);
        assertEq(_current().maxPrice, 1100);
    }

    function test_TC_P21_noNavNoTrading() public {
        _deploy();
        _genesisN(3);
        _expectState(INavOracle.NavState.None);
        _order(1, 1, 1000);
    }

    function test_auditorSignatureRequired() public {
        INavOracle.NavReport memory r = _report(NAV_TOTAL);
        bytes memory sig = _sign(r);
        r.navTotal += 1; // 签名后篡改
        vm.prank(p.navSubmitter);
        vm.expectRevert(INavOracle.InvalidAuditorSignature.selector);
        oracle.submitNav(r, sig);
    }

    function test_reportReplayRejected_andCutoffMonotonic() public {
        INavOracle.NavReport memory r = _report(NAV_TOTAL + 1);
        _approveNav(_submit(r));
        skip(24 hours);
        bytes memory sig = _sign(r);
        vm.startPrank(p.navSubmitter);
        vm.expectRevert(abi.encodeWithSelector(INavOracle.ReportAlreadyUsed.selector, oracle.reportDigest(r)));
        oracle.submitNav(r, sig);
        vm.stopPrank();
        r.cutoffAt -= 1;
        sig = _sign(r);
        vm.prank(p.navSubmitter);
        vm.expectRevert(INavOracle.InvalidReport.selector);
        oracle.submitNav(r, sig);
    }

    function test_reviewerCanWithdrawDuringNotice() public {
        INavOracle.NavReport memory r = _report(2 * NAV_TOTAL);
        uint256 navId = _submit(r);
        _approveNav(navId);
        vm.prank(p.navReviewer);
        oracle.reviewNav(navId, false);
        assertEq(uint8(oracle.state()), uint8(INavOracle.NavState.Active));
        assertEq(_current().navPerToken, 10_000_000);
        _submit(r); // 可以重新提交
    }

    /// 查询结果不依赖是否有人调用 sync;NAV 与 X% 交错到期时顺序正确
    function test_projectionEqualsSync() public {
        vm.prank(p.governance);
        oracle.scheduleBand(500);
        skip(1 hours);
        _approveNav(_submit(_report(1_100_000_000)));
        skip(3 days);
        uint256 n = oracle.currentVersion();
        assertEq(n, 3);
        INavOracle.PriceVersion memory a = oracle.getVersion(n - 1);
        INavOracle.PriceVersion memory b = oracle.getVersion(n);
        assertEq(a.maxPrice, 1050); // 先收窄区间
        assertEq(b.maxPrice, 1155); // 再换 NAV
        oracle.sync();
        assertEq(oracle.currentVersion(), n);
        assertEq(abi.encode(oracle.getVersion(n - 1)), abi.encode(a));
        assertEq(abi.encode(oracle.getVersion(n)), abi.encode(b));
    }

    /// 接受当且仅当 |price - NAV| <= NAV × X%,用未取整的整数式独立判断
    function testFuzz_band(uint256 total, uint256 bps, uint256 price) public {
        total = bound(total, 0, 1e24);
        bps = bound(bps, 1, 5000);
        _setBand(uint16(bps));
        _publishNav(total);
        uint256 nav = total * 1e4 / SUPPLY; // 0.000001 元
        price = bound(price, 1, nav * 2 / 1e4 + 2);
        uint256 diff = price * 1e4 > nav ? price * 1e4 - nav : nav - price * 1e4;
        (bool ok,) = address(oracle).staticcall(abi.encodeCall(oracle.requirePriceInBand, (price)));
        assertEq(ok, diff * 10_000 <= nav * bps);
    }
}
