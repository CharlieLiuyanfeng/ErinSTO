// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.24;

import {IAccessManager} from "@openzeppelin/contracts/access/manager/IAccessManager.sol";
import {UUPSUpgradeable} from "@openzeppelin/contracts/proxy/utils/UUPSUpgradeable.sol";
import {Enum} from "@safe/common/Enum.sol";
import {Safe} from "@safe/Safe.sol";
import {SafeProxy} from "@safe/proxies/SafeProxy.sol";
import {StoDeployment} from "../script/StoDeployment.sol";
import {GovernanceGuard, ITransactionGuard} from "../src/GovernanceGuard.sol";
import {SafeSetup} from "../src/SafeSetup.sol";
import {ShareToken} from "../src/ShareToken.sol";
import {ShareholderMeeting} from "../src/ShareholderMeeting.sol";
import {StoRoles} from "../src/StoRoles.sol";
import {IGovernanceSafe} from "../src/interfaces/IGovernanceSafe.sol";
import {IIdentityRegistry} from "../src/interfaces/IIdentityRegistry.sol";
import {IShareholderMeeting} from "../src/interfaces/IShareholderMeeting.sol";
import {Base} from "./Base.t.sol";

/// @dev 使用正式的时间参数和真实的 Safe 1.4.1:五名董事,三人签署
abstract contract MeetingBase is Base {
    IShareholderMeeting.Choice internal constant FOR = IShareholderMeeting.Choice.For;
    IShareholderMeeting.Choice internal constant AGAINST = IShareholderMeeting.Choice.Against;
    IShareholderMeeting.Choice internal constant ABSTAIN = IShareholderMeeting.Choice.Abstain;

    Safe internal safe;
    address internal director6 = vm.addr(300_006);

    function _deployWithSafe() internal {
        _deploy();
        safe = Safe(payable(address(new SafeProxy(address(new Safe())))));
        p.governance = address(safe);
        (c.meetingNotice, c.meetingVoting) = (15 days, 24 hours);
        d = StoDeployment.deployAll(c, address(this), address(safe));
        address[] memory owners = new address[](5);
        for (uint256 i; i < 5; ++i) {
            owners[i] = vm.addr(300_001 + i);
        }
        safe.setup(
            owners,
            3,
            address(new SafeSetup()),
            abi.encodeCall(SafeSetup.setup, (address(d.meeting), address(d.guard))),
            address(0),
            address(0),
            0,
            payable(address(0))
        );
        StoDeployment.configure(d, p, c);
        StoDeployment.handOver(d, p.governance, c.adminDelay, address(this));
        (registry, token, oracle, voucher) = (d.registry, d.token, d.oracle, d.voucher);
        (exchange, distributor, cases, corporate) = (d.exchange, d.distributor, d.cases, d.corporate);
        meeting = d.meeting;
    }

    function _signatures(bytes32 hash) private view returns (bytes memory sigs) {
        address last;
        for (uint256 n; n < safe.getThreshold(); ++n) {
            uint256 key;
            address next = address(type(uint160).max);
            for (uint256 i = 1; i < 12; ++i) {
                address a = vm.addr(300_000 + i);
                if (a > last && a < next && safe.isOwner(a)) (key, next) = (300_000 + i, a);
            }
            (uint8 v, bytes32 r, bytes32 s) = vm.sign(key, hash);
            sigs = abi.encodePacked(sigs, r, s, v);
            last = next;
        }
    }

    struct Call {
        address to;
        bytes data;
        Enum.Operation operation;
        uint256 safeTxGas;
        uint256 gasPrice;
    }

    /// @dev 单独一层外部调用,便于 expectRevert 核对原样抛出的错误
    function _safeExec(Call memory x) internal {
        this.signAndExecute(x);
    }

    function signAndExecute(Call calldata x) external {
        bytes32 hash = safe.getTransactionHash(
            x.to, 0, x.data, x.operation, x.safeTxGas, 0, x.gasPrice, address(0), payable(0), safe.nonce()
        );
        bytes memory data = abi.encodeCall(
            safe.execTransaction,
            (x.to, 0, x.data, x.operation, x.safeTxGas, 0, x.gasPrice, address(0), payable(0), _signatures(hash))
        );
        (bool ok, bytes memory ret) = address(safe).call(data);
        if (!ok) {
            assembly ("memory-safe") {
                revert(add(ret, 32), mload(ret))
            }
        }
        require(abi.decode(ret, (bool)), "safe tx failed");
    }

    function _bySafe(address to, bytes memory data) internal {
        _safeExec(Call(to, data, Enum.Operation.Call, 0, 0));
    }

    function _phase(uint256 m, IShareholderMeeting.Phase phase) internal view {
        assertEq(uint8(meeting.phaseOf(m)), uint8(phase));
    }

    function _state(bytes32 r, IShareholderMeeting.ResolutionState state) internal view {
        assertEq(uint8(meeting.resolutionState(r)), uint8(state));
    }

    function _toVoting(uint256 m) internal {
        vm.warp(meeting.getMeeting(m).startsAt);
    }

    function _close(uint256 m) internal returns (bytes32) {
        vm.warp(meeting.getMeeting(m).endsAt);
        meeting.finalize(m);
        return meeting.resolutionIdOf(m, 0);
    }

    function _wrongPhase(uint256 m, IShareholderMeeting.Phase phase) internal {
        vm.expectRevert(abi.encodeWithSelector(IShareholderMeeting.WrongPhase.selector, m, phase));
    }
}

contract ShareholderMeetingTest is MeetingBase {
    function setUp() public {
        _deployWithSafe();
        uint256[] memory a = new uint256[](4);
        (a[0], a[1], a[2], a[3]) = (300_000, 300_000, 300_000, 100_000);
        _genesis(a);
        skip(1);
    }

    function _general(bool special) internal returns (uint256 m) {
        IShareholderMeeting.MeetingInput memory input = _meetingInput(IShareholderMeeting.Matter.General, "");
        input.motions[0].special = special;
        _bySafe(address(meeting), abi.encodeCall(meeting.convene, (input)));
        m = meeting.meetingCount();
    }

    // ---- 召集与通知

    function test_noticeCannotBeShortened() public {
        uint256 m = _general(false);
        IShareholderMeeting.Meeting memory x = meeting.getMeeting(m);
        assertTrue(x.byBoard);
        assertEq(x.startsAt, block.timestamp + 15 days);
        assertEq(x.endsAt, x.startsAt + 24 hours);
        vm.warp(x.startsAt - 1);
        _phase(m, IShareholderMeeting.Phase.Notice);
        IShareholderMeeting.Choice[] memory v = new IShareholderMeeting.Choice[](1);
        v[0] = FOR;
        _wrongPhase(m, IShareholderMeeting.Phase.Notice);
        vm.prank(w(1));
        meeting.castVotes(m, id(1), v);
        skip(1);
        _vote(m, id(1), FOR);
        vm.warp(x.endsAt - 1);
        _vote(m, id(2), FOR);
        skip(1);
        _wrongPhase(m, IShareholderMeeting.Phase.Ended);
        vm.prank(w(3));
        meeting.castVotes(m, id(3), v);
    }

    function test_laterStartIsKept_andLimitsApply() public {
        IShareholderMeeting.MeetingInput memory input = _meetingInput(IShareholderMeeting.Matter.General, "");
        input.startsAt = uint64(block.timestamp + 20 days);
        vm.startPrank(p.governance);
        uint256 m = meeting.convene(input);
        assertEq(meeting.getMeeting(m).startsAt, input.startsAt);
        input.startsAt = uint64(block.timestamp + 181 days);
        vm.expectRevert(IShareholderMeeting.InvalidTiming.selector);
        meeting.convene(input);
        input.startsAt = 0;
        input.duration = 24 hours - 1;
        vm.expectRevert(IShareholderMeeting.InvalidTiming.selector);
        meeting.convene(input);
        input.duration = 30 days + 1;
        vm.expectRevert(IShareholderMeeting.InvalidTiming.selector);
        meeting.convene(input);
        input.duration = 24 hours;
        input.noticeHash = 0;
        vm.expectRevert(IShareholderMeeting.ZeroValue.selector);
        meeting.convene(input);
        input.noticeHash = WHY;
        input.motions = new IShareholderMeeting.MotionInput[](0);
        vm.expectRevert(IShareholderMeeting.InvalidMotions.selector);
        meeting.convene(input);
        input.motions = new IShareholderMeeting.MotionInput[](11);
        vm.expectRevert(IShareholderMeeting.InvalidMotions.selector);
        meeting.convene(input);
        vm.stopPrank();
    }

    function test_onlyBoardConvenesDirectly_andCancelsOwnMeeting() public {
        IShareholderMeeting.MeetingInput memory input = _meetingInput(IShareholderMeeting.Matter.General, "");
        _expectUnauthorized(w(1));
        vm.prank(w(1));
        meeting.convene(input);
        uint256 m = _general(false);
        _bySafe(address(meeting), abi.encodeCall(meeting.cancelMeeting, (m)));
        _phase(m, IShareholderMeeting.Phase.Cancelled);
        _state(meeting.resolutionIdOf(m, 0), IShareholderMeeting.ResolutionState.Rejected);
        m = _general(false);
        _toVoting(m);
        _wrongPhase(m, IShareholderMeeting.Phase.Voting);
        vm.prank(p.governance);
        meeting.cancelMeeting(m);
    }

    function test_invalidTermsRejected() public {
        bytes32[] memory ids = new bytes32[](2);
        uint256[] memory amounts = new uint256[](2);
        (ids[0], ids[1], amounts[0], amounts[1]) = (id(1), id(1), 1, 1);
        _bad(IShareholderMeeting.Matter.CapitalIncrease, abi.encode(PAR, ids, amounts)); // 同一人列两次
        ids[1] = id(2);
        _bad(IShareholderMeeting.Matter.CapitalIncrease, abi.encode(0, ids, amounts));
        amounts[1] = 0;
        _bad(IShareholderMeeting.Matter.CapitalIncrease, abi.encode(PAR, ids, amounts));
        _bad(IShareholderMeeting.Matter.CapitalIncrease, abi.encode(PAR, ids, new uint256[](1)));
        _bad(IShareholderMeeting.Matter.CapitalIncrease, abi.encode(PAR, new bytes32[](51), new uint256[](51)));
        _bad(IShareholderMeeting.Matter.Buyback, abi.encode(id(1), 0, PAR));
        _bad(IShareholderMeeting.Matter.Buyback, abi.encode(id(1), 1, PAR, 1)); // 多余数据
        _bad(IShareholderMeeting.Matter.CapitalReduction, abi.encode(0, 1));
        _bad(IShareholderMeeting.Matter.Split, abi.encode(1));
        _bad(IShareholderMeeting.Matter.System, abi.encode(bytes32(0)));
        _bad(IShareholderMeeting.Matter.General, abi.encode(1));
        address o1 = vm.addr(300_001);
        _bad(IShareholderMeeting.Matter.Directors, abi.encode(address(0), address(0)));
        _bad(IShareholderMeeting.Matter.Directors, abi.encode(director6, address(0))); // 不是现任
        _bad(IShareholderMeeting.Matter.Directors, abi.encode(o1, vm.addr(300_002))); // 已是现任
        _bad(IShareholderMeeting.Matter.Directors, abi.encode(o1, p.compliance)); // 兼任其他岗位
        _bad(IShareholderMeeting.Matter.Directors, abi.encode(o1, c.auditor));
        _bad(IShareholderMeeting.Matter.Directors, abi.encode(o1, address(1)));
        _bad(IShareholderMeeting.Matter.Directors, abi.encode(o1, address(safe)));
    }

    function _bad(IShareholderMeeting.Matter matter, bytes memory params) private {
        IShareholderMeeting.MeetingInput memory input = _meetingInput(matter, params);
        vm.prank(p.governance);
        vm.expectRevert(abi.encodeWithSelector(IShareholderMeeting.InvalidTerms.selector, 0));
        meeting.convene(input);
    }

    // ---- 股东提议

    function test_shareholdersConveneAtOneTenth() public {
        IShareholderMeeting.MeetingInput memory input = _meetingInput(IShareholderMeeting.Matter.General, "");
        vm.prank(w(4)); // 正好十分之一
        uint256 m = meeting.propose(input);
        _phase(m, IShareholderMeeting.Phase.Notice);
        assertFalse(meeting.getMeeting(m).byBoard);
        // 董事会不能取消股东召集的会议,提议人在成立后也不能撤回
        vm.prank(p.governance);
        vm.expectRevert(abi.encodeWithSelector(IShareholderMeeting.NotConvenedByBoard.selector, m));
        meeting.cancelMeeting(m);
        _wrongPhase(m, IShareholderMeeting.Phase.Notice);
        vm.prank(w(4));
        meeting.withdrawProposal(m);
    }

    function test_supportUsesHoldingsBeforeProposal() public {
        _deployWithSafe();
        _genesisN(20); // 1..19 各 1000,20 号持其余
        skip(1);
        IShareholderMeeting.MeetingInput memory input = _meetingInput(IShareholderMeeting.Matter.General, "");
        vm.prank(w(1));
        uint256 m = meeting.propose(input);
        _phase(m, IShareholderMeeting.Phase.Draft);
        vm.expectRevert(abi.encodeWithSelector(IShareholderMeeting.DraftAlreadyOpen.selector, m));
        vm.prank(w(1));
        meeting.propose(input);
        vm.expectRevert(abi.encodeWithSelector(IShareholderMeeting.AlreadySupported.selector, m, id(1)));
        vm.prank(w(1));
        meeting.support(m);
        _register(30);
        vm.expectRevert(abi.encodeWithSelector(IShareholderMeeting.NoVotingPower.selector, m, id(30)));
        vm.prank(w(30));
        meeting.support(m);
        vm.expectRevert(abi.encodeWithSelector(IShareholderMeeting.NotShareholder.selector, outsider));
        vm.prank(outsider);
        meeting.support(m);
        vm.expectRevert(abi.encodeWithSelector(IShareholderMeeting.NotProposer.selector, m));
        vm.prank(w(2));
        meeting.withdrawProposal(m);
        vm.prank(w(2));
        meeting.support(m);
        assertEq(meeting.getMeeting(m).supported, 2000);
        vm.prank(w(20));
        meeting.support(m);
        _phase(m, IShareholderMeeting.Phase.Notice);
        assertEq(meeting.getMeeting(m).startsAt, block.timestamp + 15 days);

        vm.prank(w(1));
        m = meeting.propose(input);
        vm.prank(w(1));
        meeting.withdrawProposal(m);
        _phase(m, IShareholderMeeting.Phase.Cancelled);
        vm.prank(w(1));
        m = meeting.propose(input);
        skip(30 days);
        _phase(m, IShareholderMeeting.Phase.Lapsed);
        _wrongPhase(m, IShareholderMeeting.Phase.Lapsed);
        vm.prank(w(20));
        meeting.support(m);
        vm.prank(w(1)); // 过期后可以另提
        meeting.propose(input);
    }

    // ---- 表决权

    /// 登记时点之后转让股份,不增加也不减少表决权
    function test_recordDateFixesVotes() public {
        _publishNav(NAV_TOTAL);
        _register(9);
        _deposit(id(9), 10_000_000_000);
        uint256 m = _general(false);
        uint256 o = _order(1, 300_000, PAR);
        _toVoting(m); // 开始投票的同一秒成交
        _fill(9, o, 300_000);
        assertEq(meeting.weightOf(m, id(1)), 300_000);
        assertEq(meeting.weightOf(m, id(9)), 0);
        vm.expectRevert(abi.encodeWithSelector(IShareholderMeeting.NoVotingPower.selector, m, id(9)));
        this.vote(m, id(9), FOR);
        _vote(m, id(1), FOR);
        assertEq(meeting.getMotion(m, 0).forVotes, 300_000);
    }

    function vote(uint256 m, bytes32 who, IShareholderMeeting.Choice choice) external {
        _vote(m, who, choice);
    }

    /// 冻结、暂停资格、身份过期都不影响投票;被停用的旧钱包不能投
    function test_frozenHoldersVote_suspendedWalletCannot() public {
        _freeze(1);
        _restrict(2, IIdentityRegistry.InvestorStatus.Suspended);
        _shortenKyc(3, uint64(block.timestamp + 1));
        uint256 m = _general(false);
        _toVoting(m);
        _vote(m, id(1), FOR);
        _vote(m, id(2), FOR);
        _vote(m, id(3), FOR);
        vm.prank(p.compliance);
        cases.proposeReplaceWallet(w(4), w2(4), WHY);
        vm.expectRevert(abi.encodeWithSelector(IShareholderMeeting.NotShareholder.selector, w(4)));
        this.vote(m, id(4), FOR);
        assertEq(meeting.getMotion(m, 0).forVotes, 900_000);
    }

    function test_votesAreOneShot_andChecked() public {
        uint256 m = _general(false);
        _toVoting(m);
        vm.expectRevert(IShareholderMeeting.InvalidChoices.selector);
        this.vote(m, id(1), IShareholderMeeting.Choice.None);
        vm.expectRevert(IShareholderMeeting.InvalidChoices.selector);
        vm.prank(w(1));
        meeting.castVotes(m, id(1), new IShareholderMeeting.Choice[](2));
        _vote(m, id(1), AGAINST);
        vm.expectRevert(abi.encodeWithSelector(IShareholderMeeting.AlreadyVoted.selector, m, id(1)));
        this.vote(m, id(1), FOR);
        // 换另一个钱包也不能再投
        vm.expectRevert(abi.encodeWithSelector(IShareholderMeeting.MeetingNotFound.selector, 99));
        meeting.castVotes(99, id(1), new IShareholderMeeting.Choice[](1));
        assertEq(uint8(meeting.votesOf(m, id(1))[0]), uint8(AGAINST));
    }

    function test_proxy() public {
        _register(9);
        uint256 m = _general(false);
        vm.startPrank(w(1));
        vm.expectRevert(abi.encodeWithSelector(IShareholderMeeting.InvalidProxy.selector, id(1)));
        meeting.appointProxy(m, id(1));
        vm.expectRevert(abi.encodeWithSelector(IShareholderMeeting.InvalidProxy.selector, id(77)));
        meeting.appointProxy(m, id(77));
        meeting.appointProxy(m, id(9));
        vm.stopPrank();
        vm.startPrank(w(2));
        meeting.appointProxy(m, id(9));
        meeting.appointProxy(m, 0); // 撤销
        vm.stopPrank();
        vm.prank(w(3));
        meeting.appointProxy(m, id(9));
        _toVoting(m);
        IShareholderMeeting.Choice[] memory v = new IShareholderMeeting.Choice[](1);
        v[0] = FOR;
        vm.startPrank(w(9));
        meeting.castVotes(m, id(1), v);
        vm.expectRevert(abi.encodeWithSelector(IShareholderMeeting.NotProxy.selector, m, id(2), id(9)));
        meeting.castVotes(m, id(2), v);
        vm.stopPrank();
        vm.expectRevert(abi.encodeWithSelector(IShareholderMeeting.AlreadyVoted.selector, m, id(1)));
        vm.prank(w(1));
        meeting.appointProxy(m, 0);
        _vote(m, id(3), AGAINST); // 委托之后本人仍可先投
        vm.expectRevert(abi.encodeWithSelector(IShareholderMeeting.AlreadyVoted.selector, m, id(3)));
        vm.prank(w(9));
        meeting.castVotes(m, id(3), v);
        assertEq(meeting.getMotion(m, 0).forVotes, 300_000);
        assertEq(meeting.getMotion(m, 0).againstVotes, 300_000);
    }

    // ---- 计票

    /// 未投的票计入分母。普通事项须超过一半,正好一半不通过;特别事项正好三分之二通过
    function test_thresholdBoundaries() public {
        _deployWithSafe();
        uint256[] memory a = new uint256[](4);
        (a[0], a[1], a[2], a[3]) = (300_000, 299_999, 1, 300_000);
        _genesis(a);
        skip(1);
        uint256 m = _general(false); // 900,000 的一半是 450,000
        _toVoting(m);
        _vote(m, id(1), FOR);
        _vote(m, id(2), ABSTAIN);
        _state(_close(m), IShareholderMeeting.ResolutionState.Rejected);

        m = _general(true); // 三分之二是 600,000
        _toVoting(m);
        _vote(m, id(1), FOR);
        _vote(m, id(2), FOR);
        uint256 snap = vm.snapshotState();
        _state(_close(m), IShareholderMeeting.ResolutionState.Rejected); // 599,999
        vm.revertToState(snap);
        _vote(m, id(3), FOR);
        _state(_close(m), IShareholderMeeting.ResolutionState.Passed); // 600,000

        a = _three(500, 500, 1);
        a[2] = 0;
        assembly ("memory-safe") {
            mstore(a, 2)
        }
        _deployWithSafe();
        _genesis(a);
        skip(1);
        m = _general(false);
        _toVoting(m);
        _vote(m, id(1), FOR);
        _state(_close(m), IShareholderMeeting.ResolutionState.Rejected); // 正好一半
    }

    function testFuzz_threshold(uint96 a, uint96 b, uint96 e, uint8 votes, bool special) public {
        _deployWithSafe();
        uint256[] memory held = _three(bound(a, 1, 1e24), bound(b, 1, 1e24), bound(e, 1, 1e24));
        _genesis(held);
        skip(1);
        uint256 m = _general(special);
        _toVoting(m);
        uint256 yes;
        for (uint256 i; i < 3; ++i) {
            uint8 v = (votes >> (2 * i)) & 3;
            if (v == 0) continue;
            _vote(m, id(i + 1), IShareholderMeeting.Choice(v));
            if (v == 1) yes += held[i];
        }
        uint256 total = held[0] + held[1] + held[2];
        // 用除法独立复算:普通 yes > total/2;特别 yes >= ceil(2 total / 3)
        bool expected = special ? yes >= (2 * total + 2) / 3 : yes > total / 2;
        _state(
            _close(m),
            expected ? IShareholderMeeting.ResolutionState.Passed : IShareholderMeeting.ResolutionState.Rejected
        );
        assertEq(meeting.getMotion(m, 0).forVotes, yes);
    }

    function test_finalizeEarlyOnlyWhenAllVoted() public {
        uint256 m = _general(false);
        _wrongPhase(m, IShareholderMeeting.Phase.Notice);
        meeting.finalize(m);
        _toVoting(m);
        for (uint256 i = 1; i < 4; ++i) {
            _vote(m, id(i), FOR);
        }
        _wrongPhase(m, IShareholderMeeting.Phase.Voting); // 结果已定也要等,否则最后一人没有机会投
        meeting.finalize(m);
        _vote(m, id(4), AGAINST);
        vm.prank(outsider);
        meeting.finalize(m);
        _wrongPhase(m, IShareholderMeeting.Phase.Finalized);
        meeting.finalize(m);
    }

    function test_noSharesNoResolution() public {
        _deployWithSafe();
        uint256 m = _general(true);
        _state(_close(m), IShareholderMeeting.ResolutionState.Rejected);
    }

    function test_severalMotionsVoteTogether_articles() public {
        IShareholderMeeting.MeetingInput memory input = _meetingInput(IShareholderMeeting.Matter.Articles, "");
        IShareholderMeeting.MotionInput memory first = input.motions[0];
        first.contentHash = keccak256("articles-v2");
        input.motions = new IShareholderMeeting.MotionInput[](2);
        input.motions[0] = first;
        input.motions[1] = IShareholderMeeting.MotionInput(IShareholderMeeting.Matter.General, false, WHY, "");
        vm.prank(p.governance);
        uint256 m = meeting.convene(input);
        assertTrue(meeting.getMotion(m, 0).special);
        _toVoting(m);
        IShareholderMeeting.Choice[] memory v = new IShareholderMeeting.Choice[](2);
        (v[0], v[1]) = (FOR, AGAINST);
        for (uint256 i = 1; i < 4; ++i) {
            vm.prank(w(i));
            meeting.castVotes(m, id(i), v);
        }
        _close(m);
        assertEq(meeting.articlesHash(), keccak256("articles-v2"));
        _state(meeting.resolutionIdOf(m, 0), IShareholderMeeting.ResolutionState.Passed);
        _state(meeting.resolutionIdOf(m, 1), IShareholderMeeting.ResolutionState.Rejected);
    }

    function test_resolutionExpiresAfterOneYear() public {
        bytes32 r = _passBuyback(1, 10, PAR);
        skip(365 days - 1);
        _state(r, IShareholderMeeting.ResolutionState.Passed);
        skip(1);
        _state(r, IShareholderMeeting.ResolutionState.Expired);
        vm.prank(address(corporate));
        vm.expectRevert(
            abi.encodeWithSelector(
                IShareholderMeeting.ResolutionNotUsable.selector, r, IShareholderMeeting.ResolutionState.Expired
            )
        );
        meeting.consumeBuyback(r, id(1), 10, PAR);
    }

    function test_minutes() public {
        uint256 m = _general(false);
        _wrongPhase(m, IShareholderMeeting.Phase.Notice);
        vm.prank(w(1));
        meeting.signMinutes(m, WHY);
        _close(m);
        _register(9);
        vm.expectRevert(abi.encodeWithSelector(IShareholderMeeting.NoVotingPower.selector, m, id(9)));
        vm.prank(w(9));
        meeting.signMinutes(m, WHY);
        vm.startPrank(w(1));
        vm.expectRevert(IShareholderMeeting.ZeroValue.selector);
        meeting.signMinutes(m, 0);
        meeting.signMinutes(m, WHY);
        vm.expectRevert(abi.encodeWithSelector(IShareholderMeeting.AlreadySigned.selector, m, id(1)));
        meeting.signMinutes(m, NAME);
        assertEq(meeting.minutesSignedBy(m, id(1)), WHY);
    }

    function test_constructorChecks() public {
        IGovernanceSafe s = IGovernanceSafe(address(safe));
        vm.expectRevert(IShareholderMeeting.InvalidTiming.selector);
        new ShareholderMeeting(address(d.manager), registry, token, s, 0, 1);
        vm.expectRevert(IShareholderMeeting.InvalidTiming.selector);
        new ShareholderMeeting(address(d.manager), registry, token, s, 1, 31 days);
        vm.expectRevert(IShareholderMeeting.ZeroValue.selector);
        new ShareholderMeeting(address(d.manager), registry, token, IGovernanceSafe(address(0)), 1, 1);
        vm.expectRevert(GovernanceGuard.ZeroValue.selector);
        new GovernanceGuard(s, d.manager, IShareholderMeeting(address(0)));
        vm.expectRevert(StoDeployment.AdminDelayRequired.selector);
        this.handOverWithoutDelay();
    }

    function handOverWithoutDelay() external {
        StoDeployment.handOver(d, p.governance, 0, address(this));
    }
}

/// @dev 董事更换与多签守卫,全部通过真实的 Safe 签名交易执行
contract GovernanceGuardTest is MeetingBase {
    address internal o1 = vm.addr(300_001);
    address internal o2 = vm.addr(300_002);

    function setUp() public {
        _deployWithSafe();
        _genesisN(3);
        skip(1);
    }

    function _change(address removed, address added) internal returns (bytes32) {
        return _pass(IShareholderMeeting.Matter.Directors, abi.encode(removed, added));
    }

    function _system(address target, bytes memory data) internal returns (bytes32) {
        return _pass(IShareholderMeeting.Matter.System, abi.encode(keccak256(abi.encode(target, data))));
    }

    function _noResolution(address target, bytes memory data) internal {
        vm.expectRevert(
            abi.encodeWithSelector(
                IShareholderMeeting.NoSystemResolution.selector, keccak256(abi.encode(target, data))
            )
        );
    }

    /// 决议通过后任何人都能执行,不需要现任董事签名
    function test_replaceDirector() public {
        bytes32 r = _change(o2, director6);
        vm.prank(outsider);
        meeting.executeDirectorChange(r);
        assertTrue(safe.isOwner(director6));
        assertFalse(safe.isOwner(o2));
        assertEq(safe.getOwners().length, 5);
        assertEq(safe.getThreshold(), 3);
        vm.expectRevert(
            abi.encodeWithSelector(
                IShareholderMeeting.ResolutionNotUsable.selector, r, IShareholderMeeting.ResolutionState.Executed
            )
        );
        meeting.executeDirectorChange(r);
        _bySafe(address(token), abi.encodeCall(token.setMaxHolders, (40))); // 新名单可以正常签署
        assertEq(token.maxHolders(), 40);
    }

    /// 加减人数后,门槛保持过半数;不能少于三名
    function test_addAndRemoveKeepsMajority() public {
        meeting.executeDirectorChange(_change(address(0), director6));
        assertEq(safe.getOwners().length, 6);
        assertEq(safe.getThreshold(), 4);
        for (uint256 i = 1; i <= 3; ++i) {
            meeting.executeDirectorChange(_change(vm.addr(300_000 + i), address(0)));
        }
        assertEq(safe.getOwners().length, 3);
        assertEq(safe.getThreshold(), 2);
        address o4 = vm.addr(300_004);
        bytes32 r = _change(o4, address(0));
        vm.expectRevert(abi.encodeWithSelector(IShareholderMeeting.InvalidDirectorChange.selector, o4, address(0)));
        meeting.executeDirectorChange(r);
    }

    function test_conflictingDirectorChanges() public {
        bytes32 a = _change(o1, director6);
        bytes32 b = _change(o1, vm.addr(300_007));
        bytes32 e = _change(o2, director6);
        meeting.executeDirectorChange(a);
        vm.expectRevert(
            abi.encodeWithSelector(IShareholderMeeting.InvalidDirectorChange.selector, o1, vm.addr(300_007))
        );
        meeting.executeDirectorChange(b);
        vm.expectRevert(IShareholderMeeting.DirectorChangeFailed.selector);
        meeting.executeDirectorChange(e);
        _state(e, IShareholderMeeting.ResolutionState.Passed); // 失败不消耗决议
    }

    /// 董事不能自己改名单、门槛、模块和守卫
    function test_safeCannotReconfigureItself() public {
        bytes[5] memory calls = [
            abi.encodeCall(IGovernanceSafe.addOwnerWithThreshold, (director6, 3)),
            abi.encodeWithSignature("changeThreshold(uint256)", 1),
            abi.encodeCall(IGovernanceSafe.setGuard, (address(0))),
            abi.encodeCall(IGovernanceSafe.enableModule, (outsider)),
            abi.encodeCall(IGovernanceSafe.swapOwner, (address(1), safe.getOwners()[0], director6))
        ];
        for (uint256 i; i < calls.length; ++i) {
            _noResolution(address(safe), calls[i]);
            _bySafe(address(safe), calls[i]);
        }
        _bySafe(address(safe), ""); // 作废一个序号仍可以
        _system(address(safe), calls[1]);
        _bySafe(address(safe), calls[1]);
        assertEq(safe.getThreshold(), 1);
        _noResolution(address(safe), calls[1]); // 只能用一次
        _bySafe(address(safe), calls[1]);
    }

    function test_delegateCallBlocked() public {
        vm.expectRevert(GovernanceGuard.DelegateCallBlocked.selector);
        _safeExec(Call(address(token), "", Enum.Operation.DelegateCall, 0, 0));
    }

    /// 升级合约须先有内容一致的决议,之后仍要等 48 小时
    function test_upgradeNeedsResolution() public {
        bytes memory data = abi.encodeCall(UUPSUpgradeable.upgradeToAndCall, (address(new ShareToken()), ""));
        bytes memory schedule = abi.encodeCall(IAccessManager.schedule, (address(token), data, 0));
        _noResolution(address(token), data);
        _bySafe(address(d.manager), schedule);
        _system(address(token), data);
        // 失败的交易不能白白用掉决议
        vm.expectRevert(GovernanceGuard.GasRefundNotAllowed.selector);
        _safeExec(Call(address(d.manager), schedule, Enum.Operation.Call, 100_000, 0));
        vm.expectRevert(GovernanceGuard.GasRefundNotAllowed.selector);
        _safeExec(Call(address(d.manager), schedule, Enum.Operation.Call, 0, 1));
        vm.expectRevert(bytes("GS013")); // 时间早于最短延时,schedule 失败,整笔回滚
        _bySafe(address(d.manager), abi.encodeCall(IAccessManager.schedule, (address(token), data, 1)));
        _bySafe(address(d.manager), schedule);
        vm.expectRevert(bytes("GS013"));
        _bySafe(address(d.manager), abi.encodeCall(IAccessManager.execute, (address(token), data)));
        skip(48 hours);
        _bySafe(address(d.manager), abi.encodeCall(IAccessManager.execute, (address(token), data)));
        assertEq(token.totalSupply(), SUPPLY);
    }

    /// 日常岗位不经股东会;会绕过股东会的角色必须有决议
    function test_roleChanges() public {
        for (uint64 role; role <= StoRoles.RESOLUTION_CONSUMER; ++role) {
            bytes memory data = abi.encodeCall(IAccessManager.grantRole, (role, outsider, 0));
            bool staff = (role >= 2 && role <= 8) || role == 10;
            if (!staff) _noResolution(address(d.manager), data);
            _bySafe(address(d.manager), abi.encodeCall(IAccessManager.schedule, (address(d.manager), data, 0)));
        }
        bytes memory revoke = abi.encodeCall(IAccessManager.revokeRole, (StoRoles.COMPLIANCE, p.compliance));
        _bySafe(address(d.manager), abi.encodeCall(IAccessManager.schedule, (address(d.manager), revoke, 0)));
        bytes memory closed = abi.encodeCall(IAccessManager.setTargetClosed, (address(meeting), true));
        _noResolution(address(d.manager), closed);
        _bySafe(address(d.manager), abi.encodeCall(IAccessManager.schedule, (address(d.manager), closed, 0)));
        bytes[] memory batch = new bytes[](1);
        batch[0] = abi.encodeCall(IAccessManager.schedule, (address(d.manager), closed, 0));
        bytes memory multicall = abi.encodeWithSignature("multicall(bytes[])", batch);
        vm.expectRevert(
            abi.encodeWithSelector(GovernanceGuard.ManagerCallBlocked.selector, bytes4(multicall))
        );
        _bySafe(address(d.manager), multicall);
    }

    function test_meetingRulesNeedResolution() public {
        bytes memory data = abi.encodeCall(meeting.setRules, (1 days, 1 hours));
        vm.expectRevert(bytes("GS013"));
        _bySafe(address(meeting), data);
        _system(address(meeting), data);
        _bySafe(address(d.manager), abi.encodeCall(IAccessManager.schedule, (address(meeting), data, 0)));
        skip(48 hours);
        _bySafe(address(d.manager), abi.encodeCall(IAccessManager.execute, (address(meeting), data)));
        assertEq(meeting.minNotice(), 1 days);
    }

    function test_onlySafeUsesGuard() public {
        vm.expectRevert(GovernanceGuard.OnlySafe.selector);
        d.guard.checkTransaction(address(1), 0, "", 0, 0, 0, 0, address(0), payable(0), "", address(0));
        assertTrue(d.guard.supportsInterface(0xe6d7a83a)); // Safe 1.4.1 要求的编号
        assertTrue(d.guard.supportsInterface(0x01ffc9a7));
        assertFalse(d.guard.supportsInterface(0xffffffff));
        assertEq(type(ITransactionGuard).interfaceId, bytes4(0xe6d7a83a));
    }

    /// 完整走一遍:没有决议时五名董事都签也增发不了
    function test_issueThroughRealSafe() public {
        _publishNav(NAV_TOTAL);
        _deposit(id(1), 1_000_000);
        address[] memory wallets = new address[](1);
        bytes32[] memory ids = new bytes32[](1);
        uint256[] memory amounts = new uint256[](1);
        bytes[] memory sigs = new bytes[](1);
        (wallets[0], ids[0], amounts[0]) = (w(1), id(1), 100);
        sigs[0] = _subscription(1, 100, PAR, WHY);
        vm.expectRevert(bytes("GS013"));
        _bySafe(address(corporate), abi.encodeCall(corporate.issueForCash, (wallets, amounts, PAR, WHY, sigs)));
        bytes32 r = _passIncrease(ids, amounts, PAR);
        sigs[0] = _subscription(1, 100, PAR, r);
        _bySafe(address(corporate), abi.encodeCall(corporate.issueForCash, (wallets, amounts, PAR, r, sigs)));
        assertEq(token.totalSupply(), SUPPLY + 100);
    }
}
