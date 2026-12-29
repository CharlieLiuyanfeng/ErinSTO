// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.24;

import {Test} from "forge-std/Test.sol";
import {IAccessManaged} from "@openzeppelin/contracts/access/manager/IAccessManaged.sol";
import {StoDeployment} from "../script/StoDeployment.sol";
import {CaseController} from "../src/CaseController.sol";
import {CashVoucher} from "../src/CashVoucher.sol";
import {CorporateActions} from "../src/CorporateActions.sol";
import {DividendDistributor} from "../src/DividendDistributor.sol";
import {IdentityRegistry} from "../src/IdentityRegistry.sol";
import {IIdentityRegistry} from "../src/interfaces/IIdentityRegistry.sol";
import {INavOracle} from "../src/interfaces/INavOracle.sol";
import {IShareholderMeeting} from "../src/interfaces/IShareholderMeeting.sol";
import {IShareToken} from "../src/interfaces/IShareToken.sol";
import {NavOracle} from "../src/NavOracle.sol";
import {ShareExchange} from "../src/ShareExchange.sol";
import {ShareholderMeeting} from "../src/ShareholderMeeting.sol";
import {ShareToken} from "../src/ShareToken.sol";

/// @dev 使用正式的部署与授权库,测试里的权限就是交付的权限。
///      默认前提与规则说明书用例表一致:总股本 1,000,000,NAV 10.00,区间 9.00–11.00(单位:分)。
abstract contract Base is Test {
    uint256 internal constant SUPPLY = 1_000_000;
    uint256 internal constant NAV_TOTAL = 1_000_000_000; // 10,000,000.00
    uint256 internal constant PAR = 1000; // 10.00
    bytes32 internal constant WHY = keccak256("evidence");
    bytes32 internal constant NAME = keccak256("payer-name");
    bytes32 internal constant COMPANY = bytes32((uint256(0xffffffff) << 224) | 1);

    StoDeployment.Deployed internal d;
    StoDeployment.People internal p;
    StoDeployment.Config internal c;
    IdentityRegistry internal registry;
    ShareToken internal token;
    NavOracle internal oracle;
    CashVoucher internal voucher;
    ShareExchange internal exchange;
    DividendDistributor internal distributor;
    CaseController internal cases;
    CorporateActions internal corporate;
    ShareholderMeeting internal meeting;

    uint256 internal auditorKey;
    address internal outsider = makeAddr("outsider");
    uint256 private _bankSeq;

    function _deploy() internal {
        vm.warp(1_800_000_000);
        address auditor;
        (auditor, auditorKey) = makeAddrAndKey("auditor");
        p = StoDeployment.People({
            governance: makeAddr("governance"),
            compliance: makeAddr("compliance"),
            navSubmitter: makeAddr("navSubmitter"),
            navReviewer: makeAddr("navReviewer"),
            treasurer: makeAddr("treasurer"),
            treasuryReviewer: makeAddr("treasuryReviewer"),
            reconciler: makeAddr("reconciler")
        });
        c = StoDeployment.Config({
            name: "Demo Equity",
            symbol: "DEMO",
            currency: "TST",
            auditor: auditor,
            bandBps: 1000,
            navNotice: 24 hours,
            navValidity: 180 days,
            rofrEnabled: false,
            rofrNotice: 7 days,
            caseDelay: 0,
            caseTtl: 30 days,
            adminDelay: 48 hours,
            // 正式环境为 15 天和 24 小时,见 ShareholderMeeting.t.sol。其他用例只需要一份决议,缩短以免影响净值和挂单的时间
            meetingNotice: 60,
            meetingVoting: 60
        });
        d = StoDeployment.deployAll(c, address(this), p.governance);
        StoDeployment.configure(d, p, c);
        StoDeployment.handOver(d, p.governance, c.adminDelay, address(this));
        (registry, token, oracle, voucher) = (d.registry, d.token, d.oracle, d.voucher);
        (exchange, distributor, cases, corporate) = (d.exchange, d.distributor, d.cases, d.corporate);
        meeting = d.meeting;
    }

    // ---- 股东。第 i 名股东的主钱包 w(i)、编号 id(i),第二个钱包 w2(i)

    function w(uint256 i) internal pure returns (address) {
        return vm.addr(100_000 + i);
    }

    function w2(uint256 i) internal pure returns (address) {
        return vm.addr(200_000 + i);
    }

    function id(uint256 i) internal pure returns (bytes32) {
        return bytes32(i);
    }

    function _register(uint256 i) internal {
        if (registry.investorIdOf(w(i)) != 0) return;
        vm.prank(p.compliance);
        registry.registerInvestor(id(i), w(i), 0, keccak256(abi.encode("kyc", i)));
    }

    function _bindSecond(uint256 i) internal {
        vm.prank(p.compliance);
        bytes32 caseId = cases.proposeBindWallet(id(i), w2(i), WHY);
        vm.prank(p.governance);
        cases.executeCase(caseId);
    }

    /// @dev 按给定持仓发行,股东编号从 1 开始
    function _genesis(uint256[] memory amounts) internal {
        address[] memory wallets = new address[](amounts.length);
        uint256 total;
        for (uint256 i; i < amounts.length; ++i) {
            _register(i + 1);
            wallets[i] = w(i + 1);
            total += amounts[i];
        }
        vm.prank(p.governance);
        token.genesisMint(wallets, amounts, total);
    }

    /// @dev 前 n-1 人各 1000 股,第 n 人持有其余
    function _genesisN(uint256 n) internal {
        uint256[] memory amounts = new uint256[](n);
        for (uint256 i; i < n; ++i) {
            amounts[i] = i + 1 == n ? SUPPLY - 1000 * (n - 1) : 1000;
        }
        _genesis(amounts);
    }

    function _three(uint256 a, uint256 b, uint256 e) internal pure returns (uint256[] memory v) {
        v = new uint256[](3);
        (v[0], v[1], v[2]) = (a, b, e);
    }

    // ---- 冻结:合规官提交,审计方复核。wallet 为 0 表示整户

    function _proposeFreeze(uint256 i, address wallet, uint256 amount) internal returns (bytes32) {
        vm.prank(p.compliance);
        return cases.proposeFreeze(id(i), wallet, amount, WHY);
    }

    function _review(bytes32 caseId) internal {
        vm.prank(c.auditor);
        cases.approveReview(caseId);
    }

    function _freeze(uint256 i) internal {
        _review(_proposeFreeze(i, address(0), 0));
    }

    function _freezeAmount(uint256 i, uint256 amount) internal {
        _review(_proposeFreeze(i, w(i), amount));
    }

    function _restrict(uint256 i, IIdentityRegistry.InvestorStatus status) internal {
        vm.prank(p.compliance);
        _review(cases.proposeRestrictStatus(id(i), status, WHY));
    }

    function _shortenKyc(uint256 i, uint64 expiry) internal {
        vm.prank(p.compliance);
        _review(cases.proposeShortenKyc(id(i), expiry, WHY, WHY));
    }

    /// @dev 认购人对增资条件的签名
    function _subscription(uint256 i, uint256 amount, uint256 price, bytes32 why) internal view returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(100_000 + i, corporate.subscriptionDigest(w(i), amount, price, why));
        return abi.encodePacked(r, s, v);
    }

    // ---- 股东会

    function _meetingInput(IShareholderMeeting.Matter matter, bytes memory params)
        internal
        view
        returns (IShareholderMeeting.MeetingInput memory input)
    {
        input.noticeHash = WHY;
        input.duration = meeting.minVoting();
        input.motions = new IShareholderMeeting.MotionInput[](1);
        input.motions[0] = IShareholderMeeting.MotionInput(matter, false, WHY, params);
    }

    function _convene(IShareholderMeeting.Matter matter, bytes memory params) internal returns (uint256 meetingId) {
        IShareholderMeeting.MeetingInput memory input = _meetingInput(matter, params);
        vm.prank(p.governance);
        meetingId = meeting.convene(input);
    }

    /// @dev 对全部议案投同一种票
    function _vote(uint256 meetingId, bytes32 investorId, IShareholderMeeting.Choice choice) internal {
        IShareholderMeeting.Choice[] memory v =
            new IShareholderMeeting.Choice[](meeting.getMeeting(meetingId).motionCount);
        for (uint256 i; i < v.length; ++i) {
            v[i] = choice;
        }
        address wallet = registry.walletsOf(investorId)[0];
        vm.prank(wallet);
        meeting.castVotes(meetingId, investorId, v);
    }

    /// @dev 董事会召集一次只有一个议案的会议,全体股东同意
    function _pass(IShareholderMeeting.Matter matter, bytes memory params) internal returns (bytes32) {
        uint256 meetingId = _convene(matter, params);
        vm.warp(meeting.getMeeting(meetingId).startsAt);
        bytes32[] memory all = token.holders();
        for (uint256 i; i < all.length; ++i) {
            _vote(meetingId, all[i], IShareholderMeeting.Choice.For);
        }
        meeting.finalize(meetingId);
        return meeting.resolutionIdOf(meetingId, 0);
    }

    function _passIncrease(bytes32[] memory ids, uint256[] memory amounts, uint256 price) internal returns (bytes32) {
        return _pass(IShareholderMeeting.Matter.CapitalIncrease, abi.encode(price, ids, amounts));
    }

    function _passBuyback(uint256 i, uint256 amount, uint256 price) internal returns (bytes32) {
        return _pass(IShareholderMeeting.Matter.Buyback, abi.encode(id(i), amount, price));
    }

    // ---- NAV

    function _report(uint256 total) internal view returns (INavOracle.NavReport memory r) {
        r.reportHash = keccak256(abi.encode("report", total, block.timestamp));
        r.cutoffAt = uint64(block.timestamp);
        r.navTotal = total;
    }

    function _sign(INavOracle.NavReport memory r) internal view returns (bytes memory) {
        (uint8 v, bytes32 a, bytes32 b) = vm.sign(auditorKey, oracle.reportDigest(r));
        return abi.encodePacked(a, b, v);
    }

    function _submit(INavOracle.NavReport memory r) internal returns (uint256 navId) {
        bytes memory sig = _sign(r);
        vm.prank(p.navSubmitter);
        navId = oracle.submitNav(r, sig);
    }

    function _approveNav(uint256 navId) internal {
        vm.prank(p.navReviewer);
        oracle.reviewNav(navId, true);
    }

    function _publishNav(uint256 total) internal {
        _approveNav(_submit(_report(total)));
        skip(24 hours);
    }

    function _setBand(uint16 bps) internal {
        vm.prank(p.governance);
        oracle.scheduleBand(bps);
        (, uint64 at) = oracle.scheduledBand();
        vm.warp(at);
    }

    // ---- 资金

    function _nextRef() internal returns (bytes32) {
        return keccak256(abi.encode("bank", ++_bankSeq));
    }

    function _deposit(bytes32 account, uint256 amount) internal returns (bytes32 ref) {
        ref = _nextRef();
        vm.prank(p.treasurer);
        voucher.proposeDeposit(ref, account, amount, NAME);
        vm.prank(p.treasuryReviewer);
        voucher.confirmDeposit(ref, NAME);
    }

    function _balance(bytes32 account) internal view returns (uint256 total) {
        (total,) = voucher.balanceOf(account);
    }

    // ---- 交易

    function _order(uint256 seller, uint256 amount, uint256 price) internal returns (uint256) {
        vm.prank(w(seller));
        return exchange.createOrder(amount, price, 0, 30 days, false);
    }

    function _fill(uint256 buyer, uint256 orderId, uint256 amount) internal {
        vm.prank(w(buyer));
        exchange.fillOrder(orderId, amount);
    }

    function _enableRofr() internal {
        vm.prank(p.governance);
        exchange.setRofrConfig(true, 7 days);
    }

    function _ids(uint256 a) internal pure returns (uint256[] memory v) {
        v = new uint256[](1);
        v[0] = a;
    }

    // ---- 断言

    function _expectReject(IShareToken.TransferCode code, address from, address to, uint256 amount) internal {
        vm.expectRevert(abi.encodeWithSelector(IShareToken.TransferRejected.selector, code, from, to, amount));
    }

    function _expectUnauthorized(address who) internal {
        vm.expectRevert(abi.encodeWithSelector(IAccessManaged.AccessManagedUnauthorized.selector, who));
    }
}

/// @dev 用例表的通用前提:n 名股东、NAV 10.00 已生效、每人 1,000 万分资金
abstract contract Market is Base {
    function _open(uint256 n) internal {
        _deploy();
        _genesisN(n);
        _publishNav(NAV_TOTAL);
        for (uint256 i = 1; i <= n; ++i) {
            _deposit(id(i), 10_000_000);
        }
    }

    function _newcomer(uint256 i) internal {
        _register(i);
        _deposit(id(i), 10_000_000);
    }
}
