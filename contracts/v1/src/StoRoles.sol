// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.24;

/// @title 角色编号(OpenZeppelin AccessManager 使用 uint64)
/// @dev 0 是 AccessManager 的 ADMIN_ROLE,只授予治理多签并设执行延时。
library StoRoles {
    // 人员角色,全部应为多签或 KMS 地址
    uint64 internal constant GOVERNANCE = 1;
    uint64 internal constant COMPLIANCE = 2;
    uint64 internal constant NAV_SUBMITTER = 3;
    uint64 internal constant NAV_REVIEWER = 4;
    uint64 internal constant TREASURER = 5;
    uint64 internal constant TREASURY_REVIEWER = 6;
    uint64 internal constant RECONCILER = 7;
    /// @dev 合规官与治理都持有:暂停交易、驳回案件
    uint64 internal constant GUARDIAN = 8;
    /// @dev 治理持有,执行延时 48 小时
    uint64 internal constant UPGRADER = 9;
    /// @dev 独立审计方:复核冻结和限制资格。与 NavOracle 的审计签名人是同一账户,更换时两处都要改
    uint64 internal constant AUDITOR = 10;

    // 合约角色,只授予对应合约
    uint64 internal constant EXCHANGE = 20;
    uint64 internal constant DISTRIBUTOR = 21;
    uint64 internal constant CORPORATE_ACTIONS = 22;
    uint64 internal constant CASE_EXECUTOR = 23;
    /// @dev 交易、分红、公司行为合约
    uint64 internal constant SETTLEMENT_OPERATOR = 24;
    /// @dev 案件、公司行为合约
    uint64 internal constant ORDER_CANCELLER = 25;
    /// @dev 公司行为、分红合约
    uint64 internal constant NAV_ADJUSTER = 26;
    /// @dev 公司行为合约、董事多签的交易守卫:使用股东会决议
    uint64 internal constant RESOLUTION_CONSUMER = 27;
}
