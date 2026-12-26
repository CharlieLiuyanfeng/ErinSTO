// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.24;

/// @title 快照分红
/// @notice 权益按 investorId 计算,换钱包不影响领取。
interface IDividendDistributor {
    enum DistributionStatus {
        None,
        Approved,
        SnapshotFinalized,
        Open,
        Cancelled
    }

    struct Distribution {
        bytes32 resolutionHash;
        uint64 recordAt; // 基准时点;权益取 recordAt - 1 的检查点
        uint256 total; // 批准总额,分
        uint256 totalShares; // recordAt - 1 的总股本
        uint256 paid;
        uint256 carryIn; // 抵减注资的上次余数
        address settlement;
        DistributionStatus status;
    }

    event DistributionApproved(
        uint256 indexed distributionId, bytes32 indexed resolutionHash, uint256 total, uint64 recordAt
    );
    event SnapshotFinalized(uint256 indexed distributionId, uint256 totalShares, uint256 remainder);
    event DistributionFunded(uint256 indexed distributionId, uint256 amount, uint256 carryIn);
    event DividendPaid(uint256 indexed distributionId, bytes32 indexed investorId, uint256 amount);
    event DividendSkipped(uint256 indexed distributionId, bytes32 indexed investorId, bytes32 reason);
    event DistributionCancelled(uint256 indexed distributionId);

    error WrongStatus(uint256 distributionId, DistributionStatus status);
    error RecordTimeNotReached(uint64 recordAt);
    error RecordTimeInPast(uint64 recordAt);
    error FundingMismatch(uint256 expected, uint256 actual);
    error AlreadyClaimed(uint256 distributionId, bytes32 investorId);
    error DividendTooSmall();
    error InvestorIsFrozen(bytes32 investorId);
    error NotEligible(address wallet);
    error NothingToClaim(uint256 distributionId, bytes32 investorId);
    error ZeroValue();

    /// @dev GOVERNANCE。同时在 INavOracle 登记除息时点
    function approveDistribution(uint256 total, uint64 recordAt, bytes32 resolutionHash)
        external
        returns (uint256 distributionId);
    /// @notice recordAt 之后任何人可调用。锁定总股本并立即除息;调用前成交处于暂停状态
    function finalizeSnapshot(uint256 distributionId) external;
    /// @dev TREASURER。amount + 上次余数须等于批准总额,从公司结算账户划入分红池
    function fund(uint256 distributionId, uint256 amount) external;
    /// @dev GOVERNANCE。注资前可取消并恢复 NAV
    function cancel(uint256 distributionId) external;

    /// @notice 由该股东任一有效钱包调用,款项记入其结算账户
    function claim(uint256 distributionId) external returns (uint256 amount);
    /// @dev TREASURER。跳过冻结者和已领取者并发出事件,不影响其他人
    function payBatch(uint256 distributionId, bytes32[] calldata investorIds) external;

    /// @notice floor(total * 快照持仓 / totalShares);已领取时为 0
    function claimable(uint256 distributionId, bytes32 investorId) external view returns (uint256);
    function isClaimed(uint256 distributionId, bytes32 investorId) external view returns (bool);
    function distributionCount() external view returns (uint256);
    /// @notice 尚未抵减的历次分红余数,分
    function carry() external view returns (uint256);
    /// @notice 该次分红在结算层的资金池账户
    function poolAccount(uint256 distributionId) external view returns (bytes32);
    function getDistribution(uint256 distributionId) external view returns (Distribution memory);
}
