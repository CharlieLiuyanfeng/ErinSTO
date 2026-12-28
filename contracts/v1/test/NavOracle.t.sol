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

    /// 放宽区间至少等 48 小时,即使公示期更短;收窄仍按公示期
    function test_wideningBandTakes48Hours() public {
        vm.startPrank(p.governance);
        oracle.scheduleBand(1001);
        (uint16 bps, uint64 at) = oracle.scheduledBand();
        assertEq(bps, 1001);
        assertEq(at, block.timestamp + 48 hours);
        skip(48 hours - 1);
        assertEq(oracle.bandBps(), 1000);
        skip(1);
        assertEq(oracle.bandBps(), 1001);
        (bps, at) = oracle.scheduledBand();
        assertEq(uint256(bps) + at, 0);
        oracle.scheduleBand(999);
        (, at) = oracle.scheduledBand();
        assertEq(at, block.timestamp + 24 hours);

        oracle.setTiming(72 hours, 180 days);
        skip(48 hours);
        oracle.scheduleBand(2000);
        (, at) = oracle.scheduledBand();
        assertEq(at, block.timestamp + 72 hours); // 公示期更长时按公示期
    }

    /// 改公示期、换审计签名人后立即放宽区间,不能跳过等待
    function test_governanceCannotSkipTheDelay() public {
        vm.startPrank(p.governance);
        oracle.setTiming(0, 180 days);
        oracle.setAuditor(outsider);
        oracle.scheduleBand(5000);
        vm.stopPrank();
        (uint64 notice,) = oracle.timing();
        assertEq(notice, 24 hours);
        assertEq(oracle.auditor(), c.auditor);
        vm.expectRevert(abi.encodeWithSelector(INavOracle.PriceOutOfBand.selector, 1500, 900, 1100));
        oracle.requirePriceInBand(1500);
        skip(48 hours);
        (notice,) = oracle.timing(); // 没有人调用 sync 也按时生效
        assertEq(notice, 0);
        assertEq(oracle.auditor(), outsider);
        vm.prank(p.governance);
        oracle.scheduleBand(4999); // 收窄,公示期为 0
        assertEq(oracle.bandBps(), 4999);
        vm.prank(p.governance);
        oracle.scheduleBand(5000);
        assertEq(oracle.bandBps(), 4999); // 放宽仍要等
    }

    function test_auditorChangeSwitchesSignerAfterDelay() public {
        (address next, uint256 key) = makeAddrAndKey("newAuditor");
        vm.prank(p.governance);
        oracle.setAuditor(next);
        (address pending, uint64 at) = oracle.scheduledAuditor();
        assertEq(pending, next);
        assertEq(at, block.timestamp + 48 hours);
        uint256 old = auditorKey;
        INavOracle.NavReport memory r = _report(NAV_TOTAL);
        auditorKey = key;
        bytes memory sig = _sign(r);
        vm.prank(p.navSubmitter);
        vm.expectRevert(INavOracle.InvalidAuditorSignature.selector);
        oracle.submitNav(r, sig);
        auditorKey = old;
        uint256 navId = _submit(r); // 等待期内原签名人仍有效
        vm.prank(p.navReviewer);
        oracle.reviewNav(navId, false);

        skip(48 hours);
        r = _report(NAV_TOTAL);
        sig = _sign(r);
        vm.prank(p.navSubmitter);
        vm.expectRevert(INavOracle.InvalidAuditorSignature.selector);
        oracle.submitNav(r, sig);
        auditorKey = key;
        _submit(r);
        (pending, at) = oracle.scheduledAuditor();
        assertEq(pending, address(0));
        assertEq(at, 0);
    }

    function test_scheduledChangesCanBeCancelledByGovernanceOnly() public {
        for (uint8 i; i < 3; ++i) {
            INavOracle.ScheduledChange change = INavOracle.ScheduledChange(i);
            vm.startPrank(p.governance);
            vm.expectRevert(abi.encodeWithSelector(INavOracle.NothingScheduled.selector, change));
            oracle.cancelScheduled(change);
            oracle.scheduleBand(5000);
            oracle.setTiming(0, 1 days);
            oracle.setAuditor(outsider);
            vm.stopPrank();
            _expectUnauthorized(p.compliance);
            vm.prank(p.compliance);
            oracle.cancelScheduled(change);
            skip(48 hours - 1);
            vm.startPrank(p.governance);
            oracle.cancelScheduled(INavOracle.ScheduledChange.Band);
            oracle.cancelScheduled(INavOracle.ScheduledChange.Timing);
            oracle.cancelScheduled(INavOracle.ScheduledChange.Auditor);
            vm.stopPrank();
            skip(1);
            (uint64 notice, uint64 validity) = oracle.timing();
            assertEq(oracle.bandBps(), 1000);
            assertEq(notice, 24 hours);
            assertEq(validity, 180 days);
            assertEq(oracle.auditor(), c.auditor);
        }
        // 到期后不能追溯撤销
        vm.startPrank(p.governance);
        oracle.setAuditor(outsider);
        skip(48 hours);
        vm.expectRevert(
            abi.encodeWithSelector(INavOracle.NothingScheduled.selector, INavOracle.ScheduledChange.Auditor)
        );
        oracle.cancelScheduled(INavOracle.ScheduledChange.Auditor);
        assertEq(oracle.auditor(), outsider);
    }

    /// 有效期在复核时定下;之后的更改到期,不改变已复核的净值,是否调用 sync 结果都一样
    function test_validityFixedAtReview() public {
        vm.prank(p.governance);
        oracle.setTiming(24 hours, 10 days);
        skip(36 hours);
        _approveNav(_submit(_report(NAV_TOTAL)));
        uint256 effective = block.timestamp + 24 hours;
        skip(12 hours);
        uint256 snap = vm.snapshotState();
        skip(12 hours);
        assertEq(_current().expiresAt, effective + 180 days);
        vm.revertToState(snap);
        oracle.sync(); // 只落库新的有效期
        skip(12 hours);
        assertEq(_current().expiresAt, effective + 180 days);
        _publishNav(NAV_TOTAL);
        assertEq(_current().expiresAt, block.timestamp + 10 days);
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
