// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.24;

import {ISettlement} from "./ISettlement.sol";

/// @title 法币托管凭证
/// @notice 1 单位凭证对应托管账户中的 0.01 结算货币。没有股东间转让入口(S-14)。
interface ICashVoucher is ISettlement {
    enum DepositStatus {
        None,
        Proposed,
        Confirmed,
        Rejected,
        Reversed
    }
    enum WithdrawalStatus {
        None,
        Pending,
        Completed,
        Failed
    }

    struct Deposit {
        bytes32 account;
        uint256 amount;
        bytes32 payerNameHash;
        address proposer;
        address confirmer;
        DepositStatus status;
    }

    struct Withdrawal {
        bytes32 account;
        uint256 amount;
        WithdrawalStatus status;
    }

    event DepositProposed(bytes32 indexed bankRef, bytes32 indexed account, uint256 amount, address indexed proposer);
    event DepositConfirmed(bytes32 indexed bankRef, bytes32 indexed account, uint256 amount, address indexed confirmer);
    event DepositRejected(bytes32 indexed bankRef, address indexed by);
    event DepositReversed(bytes32 indexed bankRef, uint256 burned, uint256 debt);
    event WithdrawalRequested(uint256 indexed requestId, bytes32 indexed account, uint256 amount);
    event WithdrawalClosed(uint256 indexed requestId, WithdrawalStatus status, bytes32 indexed bankRef);
    event DebtCleared(bytes32 indexed account, uint256 amount, uint256 burned, bytes32 indexed reasonHash);
    event Resumed(address indexed by);
    event Reconciled(uint256 custodyBalance, uint256 voucherSupply, bytes32 indexed statementHash, bool halted);

    error DuplicateReference(bytes32 bankRef);
    error PayerMismatch(bytes32 bankRef);
    error SelfReviewNotAllowed(address account);
    error UnknownAccount(bytes32 account);
    error WrongDepositStatus(bytes32 bankRef, DepositStatus status);
    error WrongWithdrawalStatus(uint256 requestId, WithdrawalStatus status);
    error NotEligible(address wallet);
    error ZeroValue();
    error AccountInDebt(bytes32 account, uint256 debt);

    /// @dev TREASURER。bankRef 是银行流水号的加盐哈希,全局唯一
    function proposeDeposit(bytes32 bankRef, bytes32 account, uint256 amount, bytes32 payerNameHash) external;
    /// @dev TREASURY_REVIEWER,不得与提议人相同。实名不一致时 revert
    function confirmDeposit(bytes32 bankRef, bytes32 accountNameHash) external;
    /// @dev TREASURY_REVIEWER
    function rejectDeposit(bytes32 bankRef) external;
    /// @dev GOVERNANCE。先注销未用凭证,不足部分记为欠款并停用该账户
    function reverseDeposit(bytes32 bankRef) external;
    /// @dev GOVERNANCE。先用该账户的可用凭证抵销,不足部分视为线下清偿或核销
    function clearDebt(bytes32 account, uint256 amount, bytes32 reasonHash) external;

    /// @notice 由股东的有效钱包调用;金额立即锁定
    function requestWithdrawal(uint256 amount) external returns (uint256 requestId);
    /// @dev GOVERNANCE。公司账户(如增资款)申请出金,后续流程与股东出金相同
    function requestCompanyWithdrawal(uint256 amount) external returns (uint256 requestId);
    /// @dev TREASURY_REVIEWER。核对付款流水后销毁凭证
    function completeWithdrawal(uint256 requestId, bytes32 bankRef) external;
    /// @dev TREASURY_REVIEWER。付款失败,解除锁定
    function failWithdrawal(uint256 requestId) external;

    /// @dev RECONCILER。凭证总量大于托管余额时自动停用结算层
    function reconcile(uint256 custodyBalance, bytes32 statementHash) external;
    /// @dev GOVERNANCE
    function resume() external;

    function getDeposit(bytes32 bankRef) external view returns (Deposit memory);
    function getWithdrawal(uint256 requestId) external view returns (Withdrawal memory);
    function withdrawalCount() external view returns (uint256);
    function balanceOf(bytes32 account) external view returns (uint256 total, uint256 locked);
    function totalVouchers() external view returns (uint256);
    function debtOf(bytes32 account) external view returns (uint256);
    function lastReconciledAt() external view returns (uint64);
}
