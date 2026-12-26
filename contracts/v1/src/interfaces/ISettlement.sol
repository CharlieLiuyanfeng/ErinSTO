// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.24;

/// @title 可替换的结算层
/// @notice 交易、回购与分红合约只依赖本接口。首版由 ICashVoucher 实现;
///         以后若改用稳定币,新写一个实现即可,不改交易合约。
/// @dev 账户是 bytes32:股东用 investorId,公司与各分红池用保留编号。单位为分。
interface ISettlement {
    event FundsLocked(bytes32 indexed lockId, bytes32 indexed account, uint256 amount);
    event FundsReleased(bytes32 indexed lockId, bytes32 indexed account, uint256 amount);
    event Paid(bytes32 indexed from, bytes32 indexed to, uint256 amount, bytes32 indexed ref);

    error InsufficientFunds(bytes32 account, uint256 available, uint256 required);
    error SettlementHalted();
    error FundsLockExists(bytes32 lockId);

    /// @dev SETTLEMENT_OPERATOR(交易、公司行为、分红合约)
    function pay(bytes32 from, bytes32 to, uint256 amount, bytes32 ref) external;
    /// @dev SETTLEMENT_OPERATOR。优先认购时锁定资金
    function lockFunds(bytes32 lockId, bytes32 account, uint256 amount) external;
    /// @dev SETTLEMENT_OPERATOR
    function releaseFunds(bytes32 lockId, uint256 amount) external;
    /// @dev SETTLEMENT_OPERATOR
    function payLocked(bytes32 lockId, bytes32 to, uint256 amount, bytes32 ref) external;

    function availableOf(bytes32 account) external view returns (uint256);
    /// @notice 账户因欠款等原因不能付款
    function isBlocked(bytes32 account) external view returns (bool);
    /// @notice 公司结算账户的保留编号
    function companyAccount() external view returns (bytes32);
    function halted() external view returns (bool);
    function currencyCode() external view returns (bytes3);
    /// @notice 首版固定为 2
    function currencyDecimals() external view returns (uint8);
}
