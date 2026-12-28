// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.24;

/// @title NAV 与价格区间
/// @notice navPerToken 的单位是 1e-6 结算货币;price 与 navTotal 的单位是 0.01 结算货币(分)。
interface INavOracle {
    /// @dev PendingNotice:新 NAV 公示期;AwaitingExDividend:已过分红基准时点但尚未除息
    enum NavState {
        None,
        Active,
        PendingNotice,
        AwaitingExDividend,
        Expired,
        Unusable
    }
    enum AdjustmentKind {
        Issue,
        Buyback,
        CapitalReduction,
        Split,
        Dividend,
        DividendCancelled
    }

    /// @dev 已安排、尚未生效的治理更改
    enum ScheduledChange {
        Band,
        Timing,
        Auditor
    }

    struct NavReport {
        bytes32 reportHash;
        uint64 cutoffAt; // 审计截止日
        uint64 effectiveAt; // 不早于复核时间 + 公示期
        uint256 navTotal; // 分
        bytes32[] includedAdjustments; // 截止日后、但报告已计入的调整编号,避免重复扣减
    }

    /// @dev NAV 生效、区间变更、公司行为和除息都会产生新版本;版本只增不改
    struct PriceVersion {
        uint256 navId;
        uint256 navPerToken;
        uint256 minPrice;
        uint256 maxPrice;
        uint16 bandBps;
        uint64 startedAt;
        uint64 expiresAt;
    }

    event NavSubmitted(
        uint256 indexed navId,
        bytes32 indexed reportHash,
        address indexed submitter,
        uint256 navTotal,
        uint64 cutoffAt,
        uint64 effectiveAt
    );
    /// @param effectiveAt 复核通过时为最终生效时间;驳回或撤回时为 0
    event NavReviewed(uint256 indexed navId, address indexed reviewer, bool approved, uint64 effectiveAt);
    event BandScheduled(uint16 oldBps, uint16 newBps, uint64 effectiveAt);
    event TimingChanged(uint64 noticePeriod, uint64 validityPeriod);
    event TimingScheduled(uint64 noticePeriod, uint64 validityPeriod, uint64 effectiveAt);
    event AuditorScheduled(address indexed oldAuditor, address indexed newAuditor, uint64 effectiveAt);
    event ScheduledChangeCancelled(ScheduledChange indexed change, address indexed by);
    /// @dev TimingChanged、AuditorChanged 在到期后首次 sync 时发出,生效时间以 Scheduled 事件为准
    event ExDividendScheduled(bytes32 indexed adjustmentId, uint64 recordAt);
    event AuditorChanged(address indexed oldAuditor, address indexed newAuditor);
    event AdjustmentApplied(bytes32 indexed adjustmentId, AdjustmentKind indexed kind, uint256 amount);
    event PriceVersionCreated(
        uint256 indexed version, uint256 indexed navId, uint256 navPerToken, uint256 minPrice, uint256 maxPrice
    );

    error InvalidAuditorSignature();
    error SelfReviewNotAllowed(address account);
    error PendingNavExists(uint256 navId);
    error TradingUnavailable(NavState state);
    error PriceOutOfBand(uint256 price, uint256 minPrice, uint256 maxPrice);
    error InvalidBand(uint16 bps);
    error NoPendingNav(uint256 navId);
    error InvalidReport();
    error ReportAlreadyUsed(bytes32 digest);
    error UnknownAdjustment(bytes32 adjustmentId);
    error AdjustmentAlreadyApplied(bytes32 adjustmentId);
    error InvalidTiming();
    error NothingScheduled(ScheduledChange change);
    error ZeroValue();

    /// @dev NAV_SUBMITTER。附审计机构对报告的 EIP-712 签名
    function submitNav(NavReport calldata report, bytes calldata auditorSignature) external returns (uint256 navId);
    /// @dev NAV_REVIEWER,不得与提交人相同。通过后进入公示期;公示期内可再以 false 撤回
    function reviewNav(uint256 navId, bool approved) external;
    /// @dev GOVERNANCE。范围 1 至 5000(0.01% 至 50%)。收窄在公示期后生效;放宽取公示期与 48 小时中较长的
    function scheduleBand(uint16 newBps) external;
    /// @dev GOVERNANCE。首版部署值:公示期 24 小时,NAV 有效期 180 天。48 小时后生效,只影响生效之后复核的 NAV
    function setTiming(uint64 noticePeriod, uint64 validityPeriod) external;
    /// @dev GOVERNANCE。审计机构的签名地址(EOA 或 ERC-1271 合约)。48 小时后生效,之前仍只认原签名人
    function setAuditor(address newAuditor) external;
    /// @dev GOVERNANCE。撤销尚未生效的更改;重新安排同一项则覆盖原安排并重新计时
    function cancelScheduled(ScheduledChange change) external;
    /// @notice 任何人可调用,把已到时间的 NAV 或区间落成新版本。读取函数须按时间推导,不依赖它是否被调用
    function sync() external;
    /// @dev CORPORATE_ACTIONS 或 DISTRIBUTOR。调整额单位为分;Split 时为倍数
    ///      DividendCancelled 使用原分红的编号:未除息则取消登记,已除息则加回
    function applyAdjustment(bytes32 adjustmentId, AdjustmentKind kind, uint256 amount) external;
    /// @dev DISTRIBUTOR。过了 recordAt 而尚未除息时,state 返回 AwaitingExDividend,暂停成交
    function scheduleExDividend(bytes32 adjustmentId, uint64 recordAt) external;

    /// @notice 状态不可用或越界时 revert;挂单与成交都调用
    function requirePriceInBand(uint256 price) external view;
    /// @notice price 是否在 fromVersion 至今的每一个版本里都未越界(T-07 永久失效)
    function isPriceValidSince(uint256 price, uint256 fromVersion) external view returns (bool);
    function timing() external view returns (uint64 noticePeriod, uint64 validityPeriod);
    /// @notice 已安排、尚未生效的更改;没有时全部返回 0
    function scheduledBand() external view returns (uint16 newBps, uint64 effectiveAt);
    function scheduledTiming() external view returns (uint64 noticePeriod, uint64 validityPeriod, uint64 effectiveAt);
    function scheduledAuditor() external view returns (address newAuditor, uint64 effectiveAt);
    /// @notice 待复核或公示中的 NAV,没有则为 0
    function pendingNavId() external view returns (uint256);
    function state() external view returns (NavState);
    /// @notice 当前生效的浮动区间
    function bandBps() external view returns (uint16);
    function auditor() external view returns (address);
    /// @notice 审计机构需要签名的 EIP-712 摘要
    function reportDigest(NavReport calldata report) external view returns (bytes32);
    function currentVersion() external view returns (uint256);
    function getVersion(uint256 version) external view returns (PriceVersion memory);
    function getNav(uint256 navId) external view returns (NavReport memory);
}
