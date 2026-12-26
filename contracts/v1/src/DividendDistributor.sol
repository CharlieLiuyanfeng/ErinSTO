// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.24;

import {AccessManaged} from "@openzeppelin/contracts/access/manager/AccessManaged.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {IDividendDistributor} from "./interfaces/IDividendDistributor.sol";
import {IIdentityRegistry} from "./interfaces/IIdentityRegistry.sol";
import {INavOracle} from "./interfaces/INavOracle.sol";
import {ISettlement} from "./interfaces/ISettlement.sol";
import {IShareToken} from "./interfaces/IShareToken.sol";
import {SettlementAccounts} from "./SettlementAccounts.sol";

/// @title 快照分红(不可升级,未经审计)
/// @notice 不变量:每次分红的已付 + 待领 + 余数 = 批准总额;每人每次只付一次。
/// @dev 权益取 recordAt 前一秒的检查点。余数在注资时移入余数账户,抵减下一次注资。
contract DividendDistributor is IDividendDistributor, AccessManaged, ReentrancyGuard {
    bytes32 private constant SKIP_FROZEN = "FROZEN";
    bytes32 private constant SKIP_CLAIMED = "ALREADY_CLAIMED";
    bytes32 private constant SKIP_ZERO = "NOTHING_TO_CLAIM";

    IIdentityRegistry public immutable registry;
    IShareToken public immutable shareToken;
    INavOracle public immutable oracle;
    ISettlement public immutable settlement;

    uint256 public distributionCount;
    uint256 public carry;
    mapping(uint256 distributionId => Distribution) private _distributions;
    mapping(uint256 distributionId => uint256) private _remainder;
    mapping(uint256 distributionId => mapping(bytes32 investorId => bool)) private _claimed;

    constructor(
        address authority_,
        IIdentityRegistry registry_,
        IShareToken shareToken_,
        INavOracle oracle_,
        ISettlement settlement_
    ) AccessManaged(authority_) {
        if (
            address(registry_) == address(0) || address(shareToken_) == address(0) || address(oracle_) == address(0)
                || address(settlement_) == address(0)
        ) revert ZeroValue();
        registry = registry_;
        shareToken = shareToken_;
        oracle = oracle_;
        settlement = settlement_;
    }

    // ---------------------------------------------------------------- 流程

    function approveDistribution(uint256 total, uint64 recordAt, bytes32 resolutionHash)
        external
        restricted
        nonReentrant
        returns (uint256 distributionId)
    {
        if (resolutionHash == bytes32(0)) revert ZeroValue();
        if (recordAt <= block.timestamp) revert RecordTimeInPast(recordAt);
        if (!_paysAnyone(total)) revert DividendTooSmall();
        distributionId = ++distributionCount;
        Distribution storage d = _distributions[distributionId];
        d.resolutionHash = resolutionHash;
        d.recordAt = recordAt;
        d.total = total;
        d.settlement = address(settlement);
        d.status = DistributionStatus.Approved;
        emit DistributionApproved(distributionId, resolutionHash, total, recordAt);
        oracle.scheduleExDividend(_adjustmentId(distributionId), recordAt);
    }

    function finalizeSnapshot(uint256 distributionId) external nonReentrant {
        Distribution storage d = _requireStatus(distributionId, DistributionStatus.Approved);
        if (block.timestamp < d.recordAt) revert RecordTimeNotReached(d.recordAt);
        uint48 at = uint48(d.recordAt) - 1;
        uint256 shares = shareToken.totalSupplyAt(at);
        d.totalShares = shares;
        d.status = DistributionStatus.SnapshotFinalized;

        uint256 payable_;
        bytes32[] memory ids = shareToken.holdersAt(at);
        for (uint256 i; i < ids.length; ++i) {
            payable_ += Math.mulDiv(d.total, shareToken.balanceOfInvestorAt(ids[i], at), shares);
        }
        _remainder[distributionId] = d.total - payable_;
        emit SnapshotFinalized(distributionId, shares, d.total - payable_);
        oracle.applyAdjustment(_adjustmentId(distributionId), INavOracle.AdjustmentKind.Dividend, d.total);
    }

    /// @param amount 必须正好等于批准总额减去可抵减的上次余数
    function fund(uint256 distributionId, uint256 amount) external restricted nonReentrant {
        Distribution storage d = _requireStatus(distributionId, DistributionStatus.SnapshotFinalized);
        uint256 carryIn = Math.min(carry, d.total);
        if (amount != d.total - carryIn) revert FundingMismatch(d.total - carryIn, amount);
        uint256 remainder = _remainder[distributionId];
        d.carryIn = carryIn;
        d.status = DistributionStatus.Open;
        carry = carry - carryIn + remainder;
        emit DistributionFunded(distributionId, amount, carryIn);

        bytes32 pool = poolAccount(distributionId);
        bytes32 ref = d.resolutionHash;
        if (amount != 0) settlement.pay(settlement.companyAccount(), pool, amount, ref);
        if (carryIn != 0) settlement.pay(carryAccount(), pool, carryIn, ref);
        if (remainder != 0) settlement.pay(pool, carryAccount(), remainder, ref);
    }

    function cancel(uint256 distributionId) external restricted nonReentrant {
        Distribution storage d = _distributions[distributionId];
        if (d.status != DistributionStatus.Approved && d.status != DistributionStatus.SnapshotFinalized) {
            revert WrongStatus(distributionId, d.status);
        }
        d.status = DistributionStatus.Cancelled;
        emit DistributionCancelled(distributionId);
        oracle.applyAdjustment(_adjustmentId(distributionId), INavOracle.AdjustmentKind.DividendCancelled, d.total);
    }

    // ---------------------------------------------------------------- 领取

    function claim(uint256 distributionId) external nonReentrant returns (uint256 amount) {
        _requireStatus(distributionId, DistributionStatus.Open);
        bytes32 investorId = registry.investorIdOf(msg.sender);
        if (!registry.canSend(msg.sender)) revert NotEligible(msg.sender);
        if (shareToken.isInvestorFrozen(investorId)) revert InvestorIsFrozen(investorId);
        if (_claimed[distributionId][investorId]) revert AlreadyClaimed(distributionId, investorId);
        amount = _entitlement(distributionId, investorId);
        if (amount == 0) revert NothingToClaim(distributionId, investorId);
        _pay(distributionId, investorId, amount);
    }

    function payBatch(uint256 distributionId, bytes32[] calldata investorIds) external restricted nonReentrant {
        _requireStatus(distributionId, DistributionStatus.Open);
        for (uint256 i; i < investorIds.length; ++i) {
            bytes32 investorId = investorIds[i];
            uint256 amount = _entitlement(distributionId, investorId);
            bytes32 reason;
            if (_claimed[distributionId][investorId]) reason = SKIP_CLAIMED;
            else if (amount == 0) reason = SKIP_ZERO;
            else if (shareToken.isInvestorFrozen(investorId)) reason = SKIP_FROZEN;
            if (reason != 0) {
                emit DividendSkipped(distributionId, investorId, reason);
            } else {
                _pay(distributionId, investorId, amount);
            }
        }
    }

    function _pay(uint256 distributionId, bytes32 investorId, uint256 amount) private {
        Distribution storage d = _distributions[distributionId];
        _claimed[distributionId][investorId] = true;
        d.paid += amount;
        emit DividendPaid(distributionId, investorId, amount);
        settlement.pay(poolAccount(distributionId), investorId, amount, d.resolutionHash);
    }

    // ---------------------------------------------------------------- 查询

    /// @notice 快照完成前、取消后、已领取时为 0
    function claimable(uint256 distributionId, bytes32 investorId) external view returns (uint256) {
        DistributionStatus status = _distributions[distributionId].status;
        if (status != DistributionStatus.SnapshotFinalized && status != DistributionStatus.Open) return 0;
        return _claimed[distributionId][investorId] ? 0 : _entitlement(distributionId, investorId);
    }

    function isClaimed(uint256 distributionId, bytes32 investorId) external view returns (bool) {
        return _claimed[distributionId][investorId];
    }

    function getDistribution(uint256 distributionId) external view returns (Distribution memory) {
        return _distributions[distributionId];
    }

    /// @notice 该次分红因向下取整产生的余数
    function remainderOf(uint256 distributionId) external view returns (uint256) {
        return _remainder[distributionId];
    }

    function poolAccount(uint256 distributionId) public view returns (bytes32) {
        return SettlementAccounts.pool(address(this), "DIVIDEND", distributionId);
    }

    function carryAccount() public view returns (bytes32) {
        return SettlementAccounts.pool(address(this), "CARRY", 0);
    }

    // ---------------------------------------------------------------- 内部

    function _entitlement(uint256 distributionId, bytes32 investorId) private view returns (uint256) {
        Distribution storage d = _distributions[distributionId];
        uint256 holding = shareToken.balanceOfInvestorAt(investorId, uint48(d.recordAt) - 1);
        return Math.mulDiv(d.total, holding, d.totalShares);
    }

    /// @dev 按当前持仓估计是否至少有一人能分到 1 分
    function _paysAnyone(uint256 total) private view returns (bool) {
        uint256 supply = shareToken.totalSupply();
        if (total == 0 || supply == 0) return false;
        bytes32[] memory ids = shareToken.holders();
        for (uint256 i; i < ids.length; ++i) {
            if (Math.mulDiv(total, shareToken.balanceOfInvestor(ids[i]), supply) != 0) return true;
        }
        return false;
    }

    function _adjustmentId(uint256 distributionId) private view returns (bytes32) {
        return keccak256(abi.encode(address(this), distributionId));
    }

    function _requireStatus(uint256 distributionId, DistributionStatus expected)
        private
        view
        returns (Distribution storage d)
    {
        d = _distributions[distributionId];
        if (d.status != expected) revert WrongStatus(distributionId, d.status);
    }
}
