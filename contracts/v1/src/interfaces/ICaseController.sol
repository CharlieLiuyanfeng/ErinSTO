// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.24;

import {IIdentityRegistry} from "./IIdentityRegistry.sol";

/// @title 案件控制器:冻结、换钱包、特殊划转与质押
/// @notice 唯一持有 CASE_EXECUTOR 的合约。冻结和限制资格由合规官提交、审计方复核;
///         其余案件由合规官发起、治理多签执行。任何一方不能单独冻结或转走股权。
interface ICaseController {
    enum CaseKind {
        BindWallet,
        ReplaceWallet,
        ForcedTransfer,
        Unfreeze,
        Pledge,
        ReleasePledge,
        Freeze,
        RestrictStatus,
        ShortenKyc
    }
    enum CaseStatus {
        None,
        Proposed,
        Executed,
        Rejected,
        Expired
    }

    struct Case {
        CaseKind kind;
        CaseStatus status;
        address proposer;
        uint64 executableAt;
        uint64 expiresAt;
        bytes32 evidenceHash;
        bytes payload; // 按 kind 做 ABI 编码,格式见各 propose 函数的参数
    }

    /// @dev wallet 为 0 表示冻结整户。批准人见同一笔交易的 CaseExecuted
    event FreezeApproved(bytes32 indexed caseId, bytes32 indexed investorId, address indexed wallet, uint256 amount);
    event CaseProposed(
        bytes32 indexed caseId,
        CaseKind indexed kind,
        address indexed proposer,
        bytes32 evidenceHash,
        bytes payload,
        uint64 executableAt,
        uint64 expiresAt
    );
    event CaseExecuted(bytes32 indexed caseId, address indexed executor);
    event CaseRejected(bytes32 indexed caseId, address indexed by);

    error CaseNotExecutable(bytes32 caseId, CaseStatus status);
    error TooEarly(uint64 executableAt);
    error SelfApproval(address account);
    /// @dev 冻结类案件只能由审计方批准,其余案件只能由治理批准
    error WrongApprover(bytes32 caseId);
    error EvidenceRequired();
    error WalletUnderReplacement(address wallet);
    error InvalidCase();

    event CaseTimingChanged(uint64 delay, uint64 ttl);

    /// @dev COMPLIANCE。只提交,不影响股东的挂单和股权。wallet 为 0 表示冻结整户,否则按数量冻结,只能调高
    function proposeFreeze(bytes32 investorId, address wallet, uint256 amount, bytes32 evidenceHash)
        external
        returns (bytes32 caseId);
    /// @dev COMPLIANCE。暂停资格、转遗产账户、移出白名单同样会限制股东处分股权,与冻结走同一流程
    function proposeRestrictStatus(bytes32 investorId, IIdentityRegistry.InvestorStatus status, bytes32 evidenceHash)
        external
        returns (bytes32 caseId);
    /// @dev COMPLIANCE。提前 KYC 到期日会使股东不能买入和优先认购,与限制资格走同一流程
    function proposeShortenKyc(bytes32 investorId, uint64 kycExpiry, bytes32 kycHash, bytes32 evidenceHash)
        external
        returns (bytes32 caseId);
    /// @dev AUDITOR。批准后立即生效;冻结时先撤销其全部挂单
    function approveReview(bytes32 caseId) external;
    /// @dev AUDITOR。合规官撤回自己的提交用 rejectCase
    function rejectReview(bytes32 caseId) external;
    /// @dev COMPLIANCE。把资格恢复为正常,不影响冻结
    function restoreStatus(bytes32 investorId) external;

    /// @dev 以下 propose 均为 COMPLIANCE,由治理执行
    function proposeBindWallet(bytes32 investorId, address wallet, bytes32 evidenceHash)
        external
        returns (bytes32 caseId);
    /// @dev 提议时即停用旧钱包;执行时撤单、绑定新钱包、迁移、旧钱包退役
    function proposeReplaceWallet(address oldWallet, address newWallet, bytes32 evidenceHash)
        external
        returns (bytes32 caseId);
    /// @dev 继承、司法划转、赠与;可一次分给多人
    function proposeForcedTransfer(
        address from,
        address[] calldata to,
        uint256[] calldata amounts,
        bytes32 evidenceHash
    ) external returns (bytes32 caseId);
    function proposeUnfreeze(bytes32 investorId, address wallet, uint256 newFrozenAmount, bytes32 evidenceHash)
        external
        returns (bytes32 caseId);
    function proposePledge(address wallet, uint256 amount, bytes32 pledgeeHash, bytes32 evidenceHash)
        external
        returns (bytes32 caseId);
    function proposeReleasePledge(bytes32 pledgeId, uint256 amount, bytes32 evidenceHash)
        external
        returns (bytes32 caseId);

    /// @dev GOVERNANCE。任一步失败则全部回滚
    function executeCase(bytes32 caseId) external;
    /// @dev COMPLIANCE 或 GOVERNANCE。已过期的案件也可驳回,以恢复被停用的钱包
    function rejectCase(bytes32 caseId) external;
    /// @dev GOVERNANCE
    function setCaseTiming(uint64 delay, uint64 ttl) external;
    function getCase(bytes32 caseId) external view returns (Case memory);
}
