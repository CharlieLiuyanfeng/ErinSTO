// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.24;

/// @title 股东会:召集、投票、决议
/// @notice 一枚一票,通过比例按全体表决权计算。增资、减资、回购、拆股、更换董事和修改治理规则
///         必须消费一份已通过的决议,否则合约拒绝执行。
interface IShareholderMeeting {
    enum Matter {
        General, // 普通事项,链上不执行
        Articles, // 修改章程,通过后更新 articlesHash
        CapitalIncrease,
        Buyback,
        CapitalReduction,
        Split,
        Directors,
        System // 合约升级、关键权限和多签规则,由 GovernanceGuard 核对
    }

    enum Choice {
        None,
        For,
        Against,
        Abstain
    }

    enum Phase {
        None,
        Draft, // 股东提议,联署未满十分之一
        Lapsed, // 联署过期
        Notice, // 通知期
        Voting,
        Ended, // 投票结束,等待计票
        Finalized,
        Cancelled
    }

    enum ResolutionState {
        Unknown,
        Pending,
        Rejected,
        Passed, // 已通过。General 与 Articles 停留在此状态
        Executed,
        Expired, // 通过后超过一年未执行
        Voided // 表决所依据的股数已被拆股改变
    }

    /// @param params 按 matter 编码的条款:
    ///        CapitalIncrease (uint256 price, bytes32[] investorIds, uint256[] allotments)
    ///        Buyback (bytes32 investorId, uint256 shares, uint256 price)
    ///        CapitalReduction (uint256 shares, uint256 paidPerShare)
    ///        Split (uint256 factor)
    ///        Directors (address removed, address added),其一可为 0
    ///        System (bytes32 payloadHash),payloadHash = keccak256(abi.encode(target, data))
    ///        General、Articles 为空
    struct MotionInput {
        Matter matter;
        bool special; // 仅 General 可选,其余事项的比例由合约决定
        bytes32 contentHash; // 议案标题、说明和附件的哈希。Articles 为新章程文件的哈希
        bytes params;
    }

    struct MeetingInput {
        bytes32 noticeHash;
        uint64 startsAt; // 早于最短通知期时自动顺延
        uint64 duration;
        MotionInput[] motions;
    }

    struct Meeting {
        bool byBoard;
        bool cancelled;
        bool finalized;
        uint64 createdAt;
        uint64 startsAt; // 0 表示尚未召集。登记时点是 startsAt - 1
        uint64 endsAt;
        uint64 duration;
        uint64 splitEpoch;
        uint8 motionCount;
        bytes32 proposer; // 董事会召集时为 0
        bytes32 noticeHash;
        uint256 supported; // 联署股数
        uint256 votedWeight;
    }

    struct Motion {
        Matter matter;
        bool special;
        bool passed;
        bool executed;
        uint64 decidedAt;
        bytes32 contentHash;
        uint256 forVotes;
        uint256 againstVotes;
        uint256 abstainVotes;
        bytes params;
    }

    event MeetingProposed(uint256 indexed meetingId, bytes32 indexed proposer, bytes32 noticeHash);
    event MotionAdded(
        uint256 indexed meetingId,
        bytes32 indexed resolutionId,
        uint256 index,
        Matter matter,
        bool special,
        bytes32 contentHash,
        bytes params
    );
    event MeetingSupported(uint256 indexed meetingId, bytes32 indexed investorId, uint256 shares, uint256 supported);
    event MeetingConvened(uint256 indexed meetingId, bool byBoard, uint64 startsAt, uint64 endsAt, bytes32 noticeHash);
    event MeetingCancelled(uint256 indexed meetingId);
    event ProxyAppointed(uint256 indexed meetingId, bytes32 indexed principal, bytes32 indexed agent);
    event VotesCast(
        uint256 indexed meetingId, bytes32 indexed principal, bytes32 indexed voter, uint256 weight, Choice[] choices
    );
    event MeetingFinalized(uint256 indexed meetingId, uint256 votedWeight, uint256 totalWeight);
    event ResolutionDecided(
        bytes32 indexed resolutionId,
        uint256 indexed meetingId,
        bool passed,
        uint256 forVotes,
        uint256 againstVotes,
        uint256 abstainVotes
    );
    event ResolutionExecuted(bytes32 indexed resolutionId);
    event DirectorsChanged(
        bytes32 indexed resolutionId, address indexed removed, address indexed added, uint256 threshold
    );
    event ArticlesAmended(bytes32 indexed resolutionId, bytes32 articlesHash);
    event MinutesSigned(uint256 indexed meetingId, bytes32 indexed investorId, bytes32 minutesHash);
    event RulesChanged(uint64 minNotice, uint64 minVoting);

    error ZeroValue();
    error InvalidMotions();
    error InvalidTiming();
    error InvalidTerms(uint256 index);
    error MeetingNotFound(uint256 meetingId);
    error WrongPhase(uint256 meetingId, Phase phase);
    error NotShareholder(address wallet);
    error DraftAlreadyOpen(uint256 meetingId);
    error AlreadySupported(uint256 meetingId, bytes32 investorId);
    error NotConvenedByBoard(uint256 meetingId);
    error NotProposer(uint256 meetingId);
    error NoVotingPower(uint256 meetingId, bytes32 investorId);
    error AlreadyVoted(uint256 meetingId, bytes32 investorId);
    error NotProxy(uint256 meetingId, bytes32 principal, bytes32 voter);
    error InvalidProxy(bytes32 agent);
    error InvalidChoices();
    error ResolutionNotUsable(bytes32 resolutionId, ResolutionState state);
    error ResolutionMismatch(bytes32 resolutionId);
    error NoSystemResolution(bytes32 payloadHash);
    error InvalidDirectorChange(address removed, address added);
    error DirectorChangeFailed();
    error AlreadySigned(uint256 meetingId, bytes32 investorId);

    /// @dev GOVERNANCE。董事会召集
    function convene(MeetingInput calldata input) external returns (uint256 meetingId);
    /// @dev GOVERNANCE。只能取消董事会自己召集、且尚未开始投票的会议
    function cancelMeeting(uint256 meetingId) external;
    /// @dev UPGRADER(延时 48 小时,且须有 System 决议)
    function setRules(uint64 minNotice, uint64 minVoting) external;

    /// @notice 股东提议召开。本人持股计入联署,满十分之一立即进入通知期
    function propose(MeetingInput calldata input) external returns (uint256 meetingId);
    function support(uint256 meetingId) external;
    /// @notice 提议人在召集成立之前撤回
    function withdrawProposal(uint256 meetingId) external;

    /// @notice 委托另一名已登记的投资人代为表决。agent 为 0 表示撤销;表决之后不能更改
    function appointProxy(uint256 meetingId, bytes32 agent) external;
    /// @notice 对全部议案一次投完,投出后不能更改
    /// @param principal 本人,或委托了本人的股东
    function castVotes(uint256 meetingId, bytes32 principal, Choice[] calldata choices) external;
    /// @notice 投票结束后任何人都可计票;全部表决权已投完时可提前计票
    function finalize(uint256 meetingId) external;
    /// @notice 执行已通过的董事变更,任何人可调用,现任董事不能阻止
    function executeDirectorChange(bytes32 resolutionId) external;
    /// @notice 股东对会议记录签名。不影响决议效力
    function signMinutes(uint256 meetingId, bytes32 minutesHash) external;

    /// @dev 以下 RESOLUTION_CONSUMER。每份决议只能用一次,条款须与表决内容一致
    function consumeIncrease(
        bytes32 resolutionId,
        bytes32[] calldata investorIds,
        uint256[] calldata amounts,
        uint256 price
    ) external;
    function consumeBuyback(bytes32 resolutionId, bytes32 investorId, uint256 shares, uint256 price) external;
    function consumeReduction(bytes32 resolutionId, uint256 shares, uint256 paidPerShare) external;
    function consumeSplit(bytes32 resolutionId, uint256 factor) external;
    function consumeSystem(bytes32 payloadHash) external;

    function meetingCount() external view returns (uint256);
    function getMeeting(uint256 meetingId) external view returns (Meeting memory);
    function getMotion(uint256 meetingId, uint256 index) external view returns (Motion memory);
    function phaseOf(uint256 meetingId) external view returns (Phase);
    function resolutionIdOf(uint256 meetingId, uint256 index) external view returns (bytes32);
    function resolutionState(bytes32 resolutionId) external view returns (ResolutionState);
    function votesOf(uint256 meetingId, bytes32 investorId) external view returns (Choice[] memory);
    function proxyOf(uint256 meetingId, bytes32 principal) external view returns (bytes32);
    /// @notice 本次会议的表决权。投票开始前为 0
    function weightOf(uint256 meetingId, bytes32 investorId) external view returns (uint256);
    function articlesHash() external view returns (bytes32);
    function minNotice() external view returns (uint64);
    function minVoting() external view returns (uint64);
}
