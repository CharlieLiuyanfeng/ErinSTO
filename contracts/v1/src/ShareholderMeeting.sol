// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.24;

import {AccessManaged} from "@openzeppelin/contracts/access/manager/AccessManaged.sol";
import {IAccessManager} from "@openzeppelin/contracts/access/manager/IAccessManager.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {IGovernanceSafe} from "./interfaces/IGovernanceSafe.sol";
import {IIdentityRegistry} from "./interfaces/IIdentityRegistry.sol";
import {IShareholderMeeting} from "./interfaces/IShareholderMeeting.sol";
import {IShareToken} from "./interfaces/IShareToken.sol";
import {StoRoles} from "./StoRoles.sol";

/// @title 股东会(不可升级,未经审计)
/// @notice 召集、通知、投票、计票和决议。决议是增资、减资、回购、拆股、更换董事和修改治理规则的前提。
/// @dev 本合约是董事多签的模块,只用来执行已通过的董事变更。
///      表决权取 startsAt - 1 时点的持股,之后的买卖不影响。冻结、暂停资格和身份过期都不影响投票。
contract ShareholderMeeting is IShareholderMeeting, AccessManaged, ReentrancyGuard {
    uint256 public constant MAX_MOTIONS = 10;
    uint256 public constant MAX_ALLOTMENTS = 50;
    uint256 public constant CONVENE_BPS = 1000; // 十分之一表决权
    uint64 public constant DRAFT_TTL = 30 days;
    uint64 public constant MAX_LEAD = 180 days;
    uint64 public constant MAX_VOTING = 30 days;
    uint64 public constant RESOLUTION_TTL = 365 days;
    uint256 public constant MIN_DIRECTORS = 3;
    address private constant SENTINEL = address(1);

    IIdentityRegistry public immutable registry;
    IShareToken public immutable shareToken;
    IGovernanceSafe public immutable safe;

    uint64 public minNotice;
    uint64 public minVoting;
    /// @dev 每次拆股加一。旧股数口径下表决的股本条款随之作废
    uint64 public splitEpoch;
    uint256 public meetingCount;
    bytes32 public articlesHash;

    struct Ref {
        uint128 meetingId;
        uint128 index;
    }

    mapping(uint256 meetingId => Meeting) private _meetings;
    mapping(uint256 meetingId => mapping(uint256 index => Motion)) private _motions;
    mapping(bytes32 resolutionId => Ref) private _refs;
    mapping(bytes32 payloadHash => bytes32 resolutionId) private _systemResolution;
    mapping(uint256 meetingId => mapping(bytes32 investorId => bool)) public hasSupported;
    mapping(uint256 meetingId => mapping(bytes32 principal => bytes32 agent)) public proxyOf;
    mapping(uint256 meetingId => mapping(bytes32 principal => Choice[])) private _votes;
    mapping(uint256 meetingId => mapping(bytes32 investorId => bytes32 minutesHash)) public minutesSignedBy;
    mapping(bytes32 investorId => uint256 meetingId) private _lastDraft;

    constructor(
        address authority_,
        IIdentityRegistry registry_,
        IShareToken shareToken_,
        IGovernanceSafe safe_,
        uint64 minNotice_,
        uint64 minVoting_
    ) AccessManaged(authority_) {
        if (address(registry_) == address(0) || address(shareToken_) == address(0) || address(safe_) == address(0)) {
            revert ZeroValue();
        }
        registry = registry_;
        shareToken = shareToken_;
        safe = safe_;
        _setRules(minNotice_, minVoting_);
    }

    // ---------------------------------------------------------------- 召集

    function convene(MeetingInput calldata input) external restricted returns (uint256 meetingId) {
        meetingId = _create(input, bytes32(0));
        _convene(meetingId, input.startsAt);
    }

    function cancelMeeting(uint256 meetingId) external restricted {
        _requirePhase(meetingId, Phase.Notice);
        Meeting storage m = _meetings[meetingId];
        if (!m.byBoard) revert NotConvenedByBoard(meetingId);
        m.cancelled = true;
        emit MeetingCancelled(meetingId);
    }

    function setRules(uint64 minNotice_, uint64 minVoting_) external restricted {
        _setRules(minNotice_, minVoting_);
    }

    function propose(MeetingInput calldata input) external returns (uint256 meetingId) {
        bytes32 investorId = _shareholder();
        uint256 last = _lastDraft[investorId];
        if (last != 0 && phaseOf(last) == Phase.Draft) revert DraftAlreadyOpen(last);
        meetingId = _create(input, investorId);
        _lastDraft[investorId] = meetingId;
        emit MeetingProposed(meetingId, investorId, input.noticeHash);
        _support(meetingId, investorId);
    }

    function support(uint256 meetingId) external {
        _requirePhase(meetingId, Phase.Draft);
        _support(meetingId, _shareholder());
    }

    function withdrawProposal(uint256 meetingId) external {
        _requirePhase(meetingId, Phase.Draft);
        Meeting storage m = _meetings[meetingId];
        if (m.proposer != _shareholder()) revert NotProposer(meetingId);
        m.cancelled = true;
        emit MeetingCancelled(meetingId);
    }

    // ---------------------------------------------------------------- 投票

    function appointProxy(uint256 meetingId, bytes32 agent) external {
        Phase phase = phaseOf(meetingId);
        if (phase != Phase.Notice && phase != Phase.Voting) revert WrongPhase(meetingId, phase);
        bytes32 principal = _shareholder();
        if (_votes[meetingId][principal].length != 0) revert AlreadyVoted(meetingId, principal);
        if (
            agent == principal
                || (agent != bytes32(0) && registry.getInvestor(agent).status == IIdentityRegistry.InvestorStatus.None)
        ) revert InvalidProxy(agent);
        proxyOf[meetingId][principal] = agent;
        emit ProxyAppointed(meetingId, principal, agent);
    }

    function castVotes(uint256 meetingId, bytes32 principal, Choice[] calldata choices) external {
        _requirePhase(meetingId, Phase.Voting);
        bytes32 voter = _shareholder();
        if (voter != principal && proxyOf[meetingId][principal] != voter) {
            revert NotProxy(meetingId, principal, voter);
        }
        if (_votes[meetingId][principal].length != 0) revert AlreadyVoted(meetingId, principal);
        Meeting storage m = _meetings[meetingId];
        if (choices.length != m.motionCount) revert InvalidChoices();
        uint256 weight = shareToken.balanceOfInvestorAt(principal, uint48(m.startsAt - 1));
        if (weight == 0) revert NoVotingPower(meetingId, principal);

        for (uint256 i; i < choices.length; ++i) {
            Motion storage motion = _motions[meetingId][i];
            if (choices[i] == Choice.For) motion.forVotes += weight;
            else if (choices[i] == Choice.Against) motion.againstVotes += weight;
            else if (choices[i] == Choice.Abstain) motion.abstainVotes += weight;
            else revert InvalidChoices();
        }
        _votes[meetingId][principal] = choices;
        m.votedWeight += weight;
        emit VotesCast(meetingId, principal, voter, weight, choices);
    }

    function finalize(uint256 meetingId) external {
        Meeting storage m = _meetings[meetingId];
        Phase phase = phaseOf(meetingId);
        if (phase != Phase.Ended && phase != Phase.Voting) revert WrongPhase(meetingId, phase);
        uint256 total = shareToken.totalSupplyAt(uint48(m.startsAt - 1));
        if (phase == Phase.Voting && m.votedWeight != total) revert WrongPhase(meetingId, phase);
        m.finalized = true;
        emit MeetingFinalized(meetingId, m.votedWeight, total);

        for (uint256 i; i < m.motionCount; ++i) {
            Motion storage motion = _motions[meetingId][i];
            bytes32 resolutionId = resolutionIdOf(meetingId, i);
            // 普通事项过半数,特别事项不少于三分之二,都以全体表决权为分母
            motion.passed = motion.special ? motion.forVotes * 3 >= total * 2 : motion.forVotes * 2 > total;
            // total 为 0 时(尚未发行)两式一真一假,明确不通过
            if (total == 0) motion.passed = false;
            motion.decidedAt = uint64(block.timestamp);
            emit ResolutionDecided(
                resolutionId, meetingId, motion.passed, motion.forVotes, motion.againstVotes, motion.abstainVotes
            );
            if (!motion.passed) continue;
            if (motion.matter == Matter.Articles) {
                articlesHash = motion.contentHash;
                emit ArticlesAmended(resolutionId, motion.contentHash);
            } else if (motion.matter == Matter.System) {
                _systemResolution[abi.decode(motion.params, (bytes32))] = resolutionId;
            }
        }
    }

    function signMinutes(uint256 meetingId, bytes32 minutesHash) external {
        _requirePhase(meetingId, Phase.Finalized);
        if (minutesHash == bytes32(0)) revert ZeroValue();
        bytes32 investorId = _shareholder();
        if (weightOf(meetingId, investorId) == 0) revert NoVotingPower(meetingId, investorId);
        if (minutesSignedBy[meetingId][investorId] != bytes32(0)) revert AlreadySigned(meetingId, investorId);
        minutesSignedBy[meetingId][investorId] = minutesHash;
        emit MinutesSigned(meetingId, investorId, minutesHash);
    }

    // ---------------------------------------------------------------- 执行

    /// @dev 门槛始终是过半数。人数不变时沿用现有门槛
    function executeDirectorChange(bytes32 resolutionId) external nonReentrant {
        (address removed, address added) = abi.decode(_consume(resolutionId, Matter.Directors), (address, address));
        address[] memory owners = safe.getOwners();
        uint256 threshold = safe.getThreshold();
        bytes memory data;
        if (removed == address(0)) {
            threshold = (owners.length + 1) / 2 + 1;
            data = abi.encodeCall(IGovernanceSafe.addOwnerWithThreshold, (added, threshold));
        } else {
            address prev = _previousOwner(owners, removed, added);
            if (added == address(0)) {
                if (owners.length <= MIN_DIRECTORS) revert InvalidDirectorChange(removed, added);
                threshold = (owners.length - 1) / 2 + 1;
                data = abi.encodeCall(IGovernanceSafe.removeOwner, (prev, removed, threshold));
            } else {
                data = abi.encodeCall(IGovernanceSafe.swapOwner, (prev, removed, added));
            }
        }
        emit DirectorsChanged(resolutionId, removed, added, threshold);
        if (!safe.execTransactionFromModule(address(safe), 0, data, 0)) revert DirectorChangeFailed();
    }

    function consumeIncrease(
        bytes32 resolutionId,
        bytes32[] calldata investorIds,
        uint256[] calldata amounts,
        uint256 price
    ) external restricted {
        (uint256 votedPrice, bytes32[] memory allowed, uint256[] memory left) =
            abi.decode(_consume(resolutionId, Matter.CapitalIncrease), (uint256, bytes32[], uint256[]));
        if (price != votedPrice || investorIds.length != amounts.length) revert ResolutionMismatch(resolutionId);
        for (uint256 i; i < investorIds.length; ++i) {
            uint256 k;
            while (k < allowed.length && allowed[k] != investorIds[i]) ++k;
            if (k == allowed.length || amounts[i] > left[k]) revert ResolutionMismatch(resolutionId);
            left[k] -= amounts[i]; // 同一人用两个钱包认购时合计不超过其额度
        }
    }

    function consumeBuyback(bytes32 resolutionId, bytes32 investorId, uint256 shares, uint256 price)
        external
        restricted
    {
        _consumeExact(resolutionId, Matter.Buyback, abi.encode(investorId, shares, price));
    }

    function consumeReduction(bytes32 resolutionId, uint256 shares, uint256 paidPerShare) external restricted {
        _consumeExact(resolutionId, Matter.CapitalReduction, abi.encode(shares, paidPerShare));
    }

    function consumeSplit(bytes32 resolutionId, uint256 factor) external restricted {
        _consumeExact(resolutionId, Matter.Split, abi.encode(factor));
        ++splitEpoch;
    }

    function consumeSystem(bytes32 payloadHash) external restricted {
        bytes32 resolutionId = _systemResolution[payloadHash];
        if (resolutionId == bytes32(0)) revert NoSystemResolution(payloadHash);
        delete _systemResolution[payloadHash];
        _consume(resolutionId, Matter.System);
    }

    // ---------------------------------------------------------------- 查询

    function getMeeting(uint256 meetingId) external view returns (Meeting memory) {
        return _meetings[meetingId];
    }

    function getMotion(uint256 meetingId, uint256 index) external view returns (Motion memory) {
        return _motions[meetingId][index];
    }

    function votesOf(uint256 meetingId, bytes32 investorId) external view returns (Choice[] memory) {
        return _votes[meetingId][investorId];
    }

    function resolutionIdOf(uint256 meetingId, uint256 index) public view returns (bytes32) {
        return keccak256(abi.encode(block.chainid, address(this), meetingId, index));
    }

    function phaseOf(uint256 meetingId) public view returns (Phase) {
        Meeting storage m = _meetings[meetingId];
        if (m.createdAt == 0) return Phase.None;
        if (m.cancelled) return Phase.Cancelled;
        if (m.finalized) return Phase.Finalized;
        if (m.startsAt == 0) return block.timestamp < m.createdAt + DRAFT_TTL ? Phase.Draft : Phase.Lapsed;
        if (block.timestamp < m.startsAt) return Phase.Notice;
        return block.timestamp < m.endsAt ? Phase.Voting : Phase.Ended;
    }

    function resolutionState(bytes32 resolutionId) public view returns (ResolutionState) {
        Ref memory r = _refs[resolutionId];
        if (r.meetingId == 0) return ResolutionState.Unknown;
        Motion storage motion = _motions[r.meetingId][r.index];
        if (motion.executed) return ResolutionState.Executed;
        if (motion.decidedAt == 0) {
            Phase phase = phaseOf(r.meetingId);
            return phase == Phase.Cancelled || phase == Phase.Lapsed ? ResolutionState.Rejected : ResolutionState.Pending;
        }
        if (!motion.passed) return ResolutionState.Rejected;
        if (motion.matter == Matter.General || motion.matter == Matter.Articles) return ResolutionState.Passed;
        if (_countsShares(motion.matter) && _meetings[r.meetingId].splitEpoch != splitEpoch) {
            return ResolutionState.Voided;
        }
        return block.timestamp < motion.decidedAt + RESOLUTION_TTL ? ResolutionState.Passed : ResolutionState.Expired;
    }

    function weightOf(uint256 meetingId, bytes32 investorId) public view returns (uint256) {
        uint64 startsAt = _meetings[meetingId].startsAt;
        if (startsAt == 0 || block.timestamp < startsAt) return 0;
        return shareToken.balanceOfInvestorAt(investorId, uint48(startsAt - 1));
    }

    // ---------------------------------------------------------------- 内部

    function _setRules(uint64 minNotice_, uint64 minVoting_) private {
        if (minNotice_ == 0 || minVoting_ == 0 || minNotice_ > MAX_LEAD || minVoting_ > MAX_VOTING) {
            revert InvalidTiming();
        }
        (minNotice, minVoting) = (minNotice_, minVoting_);
        emit RulesChanged(minNotice_, minVoting_);
    }

    function _create(MeetingInput calldata input, bytes32 proposer) private returns (uint256 meetingId) {
        uint256 n = input.motions.length;
        if (n == 0 || n > MAX_MOTIONS) revert InvalidMotions();
        if (input.noticeHash == bytes32(0)) revert ZeroValue();
        if (input.duration < minVoting || input.duration > MAX_VOTING) revert InvalidTiming();
        if (input.startsAt > block.timestamp + MAX_LEAD) revert InvalidTiming();
        meetingId = ++meetingCount;
        Meeting storage m = _meetings[meetingId];
        m.byBoard = proposer == bytes32(0);
        m.createdAt = uint64(block.timestamp);
        m.duration = input.duration;
        m.splitEpoch = splitEpoch;
        m.motionCount = uint8(n);
        m.proposer = proposer;
        m.noticeHash = input.noticeHash;
        for (uint256 i; i < n; ++i) {
            MotionInput calldata x = input.motions[i];
            _checkTerms(i, x);
            bool special = x.matter == Matter.General ? x.special : x.matter != Matter.Directors;
            Motion storage motion = _motions[meetingId][i];
            motion.matter = x.matter;
            motion.special = special;
            motion.contentHash = x.contentHash;
            motion.params = x.params;
            bytes32 resolutionId = resolutionIdOf(meetingId, i);
            _refs[resolutionId] = Ref(uint128(meetingId), uint128(i));
            emit MotionAdded(meetingId, resolutionId, i, x.matter, special, x.contentHash, x.params);
        }
    }

    function _convene(uint256 meetingId, uint64 wanted) private {
        Meeting storage m = _meetings[meetingId];
        uint64 earliest = uint64(block.timestamp) + minNotice;
        m.startsAt = wanted > earliest ? wanted : earliest;
        m.endsAt = m.startsAt + m.duration;
        emit MeetingConvened(meetingId, m.byBoard, m.startsAt, m.endsAt, m.noticeHash);
    }

    /// @dev 联署股数统一按提议前一刻的持股计算,同一批股份不能转手后重复联署
    function _support(uint256 meetingId, bytes32 investorId) private {
        if (hasSupported[meetingId][investorId]) revert AlreadySupported(meetingId, investorId);
        Meeting storage m = _meetings[meetingId];
        uint48 at = uint48(m.createdAt - 1);
        uint256 shares = shareToken.balanceOfInvestorAt(investorId, at);
        if (shares == 0) revert NoVotingPower(meetingId, investorId);
        hasSupported[meetingId][investorId] = true;
        m.supported += shares;
        emit MeetingSupported(meetingId, investorId, shares, m.supported);
        if (m.supported * 10_000 >= shareToken.totalSupplyAt(at) * CONVENE_BPS) _convene(meetingId, 0);
    }

    function _checkTerms(uint256 index, MotionInput calldata x) private view {
        if (x.contentHash == bytes32(0)) revert ZeroValue();
        bool ok;
        if (x.matter == Matter.General || x.matter == Matter.Articles) {
            ok = x.params.length == 0;
        } else if (x.matter == Matter.CapitalIncrease) {
            (uint256 price, bytes32[] memory ids, uint256[] memory amounts) =
                abi.decode(x.params, (uint256, bytes32[], uint256[]));
            ok = price != 0 && ids.length != 0 && ids.length <= MAX_ALLOTMENTS && ids.length == amounts.length;
            for (uint256 i; ok && i < ids.length; ++i) {
                ok = ids[i] != bytes32(0) && amounts[i] != 0;
                for (uint256 k; ok && k < i; ++k) {
                    ok = ids[k] != ids[i];
                }
            }
        } else if (x.matter == Matter.Buyback) {
            (bytes32 id, uint256 shares, uint256 price) = abi.decode(x.params, (bytes32, uint256, uint256));
            ok = x.params.length == 96 && id != bytes32(0) && shares != 0 && price != 0;
        } else if (x.matter == Matter.CapitalReduction) {
            (uint256 shares,) = abi.decode(x.params, (uint256, uint256));
            ok = x.params.length == 64 && shares != 0; // 每股退还金额可为 0
        } else if (x.matter == Matter.Split) {
            ok = x.params.length == 32 && abi.decode(x.params, (uint256)) > 1;
        } else if (x.matter == Matter.Directors) {
            (address removed, address added) = abi.decode(x.params, (address, address));
            ok = x.params.length == 64 && removed != added && (removed == address(0) || safe.isOwner(removed))
                && (added == address(0) || _canBeDirector(added));
        } else {
            ok = x.params.length == 32 && abi.decode(x.params, (bytes32)) != bytes32(0);
        }
        if (!ok) revert InvalidTerms(index);
    }

    /// @dev 只在召集时核对:若在执行时再查,现任董事可以给当选人授予岗位来阻止换届
    function _canBeDirector(address who) private view returns (bool) {
        if (who == SENTINEL || who == address(safe) || safe.isOwner(who)) return false;
        for (uint64 role = StoRoles.COMPLIANCE; role <= StoRoles.AUDITOR; ++role) {
            (bool member,) = IAccessManager(authority()).hasRole(role, who);
            if (member) return false;
        }
        return true;
    }

    function _previousOwner(address[] memory owners, address owner, address added) private pure returns (address prev) {
        prev = SENTINEL;
        for (uint256 i; i < owners.length; ++i) {
            if (owners[i] == owner) return prev;
            prev = owners[i];
        }
        revert InvalidDirectorChange(owner, added);
    }

    function _consumeExact(bytes32 resolutionId, Matter matter, bytes memory terms) private {
        if (keccak256(_consume(resolutionId, matter)) != keccak256(terms)) revert ResolutionMismatch(resolutionId);
    }

    function _consume(bytes32 resolutionId, Matter matter) private returns (bytes memory params) {
        ResolutionState state = resolutionState(resolutionId);
        if (state != ResolutionState.Passed) revert ResolutionNotUsable(resolutionId, state);
        Ref memory r = _refs[resolutionId];
        Motion storage motion = _motions[r.meetingId][r.index];
        if (motion.matter != matter) revert ResolutionMismatch(resolutionId);
        motion.executed = true;
        emit ResolutionExecuted(resolutionId);
        return motion.params;
    }

    function _countsShares(Matter matter) private pure returns (bool) {
        return matter == Matter.CapitalIncrease || matter == Matter.Buyback || matter == Matter.CapitalReduction
            || matter == Matter.Split;
    }

    /// @dev 有效绑定且未停用的钱包所属股东。换钱包审批期间旧钱包已停用,不能投票
    function _shareholder() private view returns (bytes32 investorId) {
        investorId = registry.investorIdOf(msg.sender);
        if (investorId == bytes32(0) || registry.isWalletSuspended(msg.sender)) revert NotShareholder(msg.sender);
        address[] memory wallets = registry.walletsOf(investorId); // 不含已退役钱包
        for (uint256 i; i < wallets.length; ++i) {
            if (wallets[i] == msg.sender) return investorId;
        }
        revert NotShareholder(msg.sender);
    }

    function _requirePhase(uint256 meetingId, Phase wanted) private view {
        Phase phase = phaseOf(meetingId);
        if (phase == Phase.None) revert MeetingNotFound(meetingId);
        if (phase != wanted) revert WrongPhase(meetingId, phase);
    }
}
