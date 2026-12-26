// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.24;

import {AccessManaged} from "@openzeppelin/contracts/access/manager/AccessManaged.sol";
import {IIdentityRegistry} from "./interfaces/IIdentityRegistry.sol";
import {IShareToken} from "./interfaces/IShareToken.sol";
import {ICashVoucher} from "./interfaces/ICashVoucher.sol";
import {SettlementAccounts} from "./SettlementAccounts.sol";

/// @title 法币托管凭证(不可升级,未经审计)
/// @notice 不变量:
///         1. 凭证总量 = 所有账户余额之和,只因入金确认、入金撤销、出金完成和欠款抵销而变化
///         2. 每个账户的锁定额 <= 余额
///         3. 没有股东之间的转让入口;付款只能由结算操作合约发起
/// @dev 合约不持有链上资产,也没有外部代币调用。
contract CashVoucher is ICashVoucher, AccessManaged {
    struct FundsLock {
        bytes32 account;
        uint256 amount;
    }

    IIdentityRegistry public immutable registry;
    IShareToken public immutable shareToken;
    bytes3 public immutable currencyCode;
    uint8 public constant currencyDecimals = 2;

    bool public halted;
    uint64 public lastReconciledAt;
    uint256 public totalVouchers;
    uint256 public withdrawalCount;

    mapping(bytes32 account => uint256) private _balance;
    mapping(bytes32 account => uint256) private _locked;
    mapping(bytes32 account => uint256) public debtOf;
    mapping(bytes32 lockId => FundsLock) private _fundsLocks;
    mapping(bytes32 bankRef => Deposit) private _deposits;
    mapping(bytes32 bankRef => bool) private _payoutRefUsed;
    mapping(uint256 requestId => Withdrawal) private _withdrawals;

    constructor(address authority_, IIdentityRegistry registry_, IShareToken shareToken_, bytes3 currencyCode_)
        AccessManaged(authority_)
    {
        if (address(registry_) == address(0) || address(shareToken_) == address(0) || currencyCode_ == 0) {
            revert ZeroValue();
        }
        registry = registry_;
        shareToken = shareToken_;
        currencyCode = currencyCode_;
    }

    modifier whenRunning() {
        if (halted) revert SettlementHalted();
        _;
    }

    // ---------------------------------------------------------------- 入金

    /// @dev 被驳回的流水号可以更正后重新提交;已确认或已撤销的不可再用
    function proposeDeposit(bytes32 bankRef, bytes32 account, uint256 amount, bytes32 payerNameHash)
        external
        restricted
        whenRunning
    {
        if (bankRef == bytes32(0) || amount == 0 || payerNameHash == bytes32(0)) revert ZeroValue();
        DepositStatus status = _deposits[bankRef].status;
        if (status != DepositStatus.None && status != DepositStatus.Rejected) revert DuplicateReference(bankRef);
        if (
            account != SettlementAccounts.COMPANY
                && registry.getInvestor(account).status == IIdentityRegistry.InvestorStatus.None
        ) revert UnknownAccount(account);
        _deposits[bankRef] = Deposit(account, amount, payerNameHash, msg.sender, address(0), DepositStatus.Proposed);
        emit DepositProposed(bankRef, account, amount, msg.sender);
    }

    function confirmDeposit(bytes32 bankRef, bytes32 accountNameHash) external restricted whenRunning {
        Deposit storage d = _deposit(bankRef, DepositStatus.Proposed);
        if (d.proposer == msg.sender) revert SelfReviewNotAllowed(msg.sender);
        if (d.payerNameHash != accountNameHash) revert PayerMismatch(bankRef);
        d.status = DepositStatus.Confirmed;
        d.confirmer = msg.sender;
        _balance[d.account] += d.amount;
        totalVouchers += d.amount;
        emit DepositConfirmed(bankRef, d.account, d.amount, msg.sender);
    }

    function rejectDeposit(bytes32 bankRef) external restricted {
        _deposit(bankRef, DepositStatus.Proposed).status = DepositStatus.Rejected;
        emit DepositRejected(bankRef, msg.sender);
    }

    function reverseDeposit(bytes32 bankRef) external restricted {
        Deposit storage d = _deposit(bankRef, DepositStatus.Confirmed);
        d.status = DepositStatus.Reversed;
        uint256 burned = _burnUpTo(d.account, d.amount);
        uint256 debt = d.amount - burned;
        debtOf[d.account] += debt;
        emit DepositReversed(bankRef, burned, debt);
    }

    function clearDebt(bytes32 account, uint256 amount, bytes32 reasonHash) external restricted {
        if (amount == 0 || reasonHash == bytes32(0)) revert ZeroValue();
        debtOf[account] -= amount;
        uint256 burned = _burnUpTo(account, amount);
        emit DebtCleared(account, amount, burned, reasonHash);
    }

    // ---------------------------------------------------------------- 出金

    function requestWithdrawal(uint256 amount) external whenRunning returns (uint256 requestId) {
        bytes32 account = registry.investorIdOf(msg.sender);
        if (!registry.canSend(msg.sender) || shareToken.isInvestorFrozen(account)) revert NotEligible(msg.sender);
        return _requestWithdrawal(account, amount);
    }

    function requestCompanyWithdrawal(uint256 amount) external restricted whenRunning returns (uint256 requestId) {
        return _requestWithdrawal(SettlementAccounts.COMPANY, amount);
    }

    function completeWithdrawal(uint256 requestId, bytes32 bankRef) external restricted whenRunning {
        Withdrawal storage w = _withdrawal(requestId);
        if (bankRef == bytes32(0)) revert ZeroValue();
        if (_payoutRefUsed[bankRef]) revert DuplicateReference(bankRef);
        _payoutRefUsed[bankRef] = true;
        w.status = WithdrawalStatus.Completed;
        _locked[w.account] -= w.amount;
        _balance[w.account] -= w.amount;
        totalVouchers -= w.amount;
        emit WithdrawalClosed(requestId, WithdrawalStatus.Completed, bankRef);
    }

    function failWithdrawal(uint256 requestId) external restricted {
        Withdrawal storage w = _withdrawal(requestId);
        w.status = WithdrawalStatus.Failed;
        _locked[w.account] -= w.amount;
        emit WithdrawalClosed(requestId, WithdrawalStatus.Failed, bytes32(0));
    }

    // ---------------------------------------------------------------- 对账

    function reconcile(uint256 custodyBalance, bytes32 statementHash) external restricted {
        if (statementHash == bytes32(0)) revert ZeroValue();
        lastReconciledAt = uint64(block.timestamp);
        if (totalVouchers > custodyBalance) halted = true;
        emit Reconciled(custodyBalance, totalVouchers, statementHash, halted);
    }

    function resume() external restricted {
        halted = false;
        emit Resumed(msg.sender);
    }

    // ---------------------------------------------------------------- 结算操作

    function pay(bytes32 from, bytes32 to, uint256 amount, bytes32 ref) external restricted whenRunning {
        _requireSpendable(from, amount);
        _move(from, to, amount, ref);
    }

    function lockFunds(bytes32 lockId, bytes32 account, uint256 amount) external restricted whenRunning {
        if (amount == 0) revert ZeroValue();
        if (_fundsLocks[lockId].account != bytes32(0)) revert FundsLockExists(lockId);
        _requireSpendable(account, amount);
        _fundsLocks[lockId] = FundsLock(account, amount);
        _locked[account] += amount;
        emit FundsLocked(lockId, account, amount);
    }

    /// @dev 停用期间也允许解锁,撤单和退款不受影响
    function releaseFunds(bytes32 lockId, uint256 amount) external restricted {
        bytes32 account = _reduceLock(lockId, amount);
        emit FundsReleased(lockId, account, amount);
    }

    function payLocked(bytes32 lockId, bytes32 to, uint256 amount, bytes32 ref) external restricted whenRunning {
        bytes32 from = _reduceLock(lockId, amount);
        if (debtOf[from] != 0) revert AccountInDebt(from, debtOf[from]);
        emit FundsReleased(lockId, from, amount);
        _move(from, to, amount, ref);
    }

    // ---------------------------------------------------------------- 查询

    function availableOf(bytes32 account) public view returns (uint256) {
        return _balance[account] - _locked[account];
    }

    function balanceOf(bytes32 account) external view returns (uint256 total, uint256 locked) {
        return (_balance[account], _locked[account]);
    }

    function isBlocked(bytes32 account) external view returns (bool) {
        return debtOf[account] != 0;
    }

    function companyAccount() external pure returns (bytes32) {
        return SettlementAccounts.COMPANY;
    }

    function getDeposit(bytes32 bankRef) external view returns (Deposit memory) {
        return _deposits[bankRef];
    }

    function getWithdrawal(uint256 requestId) external view returns (Withdrawal memory) {
        return _withdrawals[requestId];
    }

    // ---------------------------------------------------------------- 内部

    function _requestWithdrawal(bytes32 account, uint256 amount) private returns (uint256 requestId) {
        if (amount == 0) revert ZeroValue();
        _requireSpendable(account, amount);
        requestId = ++withdrawalCount;
        _withdrawals[requestId] = Withdrawal(account, amount, WithdrawalStatus.Pending);
        _locked[account] += amount;
        emit WithdrawalRequested(requestId, account, amount);
    }

    function _requireSpendable(bytes32 account, uint256 amount) private view {
        if (debtOf[account] != 0) revert AccountInDebt(account, debtOf[account]);
        uint256 available = availableOf(account);
        if (amount > available) revert InsufficientFunds(account, available, amount);
    }

    function _move(bytes32 from, bytes32 to, uint256 amount, bytes32 ref) private {
        if (to == bytes32(0)) revert UnknownAccount(to);
        _balance[from] -= amount;
        _balance[to] += amount;
        emit Paid(from, to, amount, ref);
    }

    function _reduceLock(bytes32 lockId, uint256 amount) private returns (bytes32 account) {
        FundsLock storage l = _fundsLocks[lockId];
        account = l.account;
        l.amount -= amount;
        _locked[account] -= amount;
    }

    function _burnUpTo(bytes32 account, uint256 amount) private returns (uint256 burned) {
        uint256 available = availableOf(account);
        burned = amount < available ? amount : available;
        _balance[account] -= burned;
        totalVouchers -= burned;
    }

    function _deposit(bytes32 bankRef, DepositStatus expected) private view returns (Deposit storage d) {
        d = _deposits[bankRef];
        if (d.status != expected) revert WrongDepositStatus(bankRef, d.status);
    }

    function _withdrawal(uint256 requestId) private view returns (Withdrawal storage w) {
        w = _withdrawals[requestId];
        if (w.status != WithdrawalStatus.Pending) revert WrongWithdrawalStatus(requestId, w.status);
    }
}
