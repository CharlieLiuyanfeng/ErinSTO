// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.24;

/// @title 案件控制器:冻结、换钱包、特殊划转与质押
/// @notice 唯一持有 CASE_EXECUTOR 的合约。合规官发起、治理多签执行,任何一方不能单独转走股权。
interface ICaseController {
    enum CaseKind {
        BindWallet,
        ReplaceWallet,
        ForcedTransfer,
        Unfreeze,
        Pledge,
        ReleasePledge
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

    event InvestorFrozenByCompliance(bytes32 indexed investorId, bytes32 evidenceHash);
    event AmountFrozenByCompliance(address indexed wallet, uint256 amount, bytes32 evidenceHash);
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
    error EvidenceRequired();
    error WalletUnderReplacement(address wallet);
    error InvalidCase();

    event CaseTimingChanged(uint64 delay, uint64 ttl);

    /// @dev COMPLIANCE。立即生效:先撤销其全部挂单,再冻结。解冻须走案件
    function freezeInvestor(bytes32 investorId, bytes32 evidenceHash) external;
    /// @dev COMPLIANCE。立即生效;只能调高冻结数量,调低须走 Unfreeze 案件
    function freezeAmount(address wallet, uint256 amount, bytes32 evidenceHash) external;

    /// @dev 以下 propose 均为 COMPLIANCE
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
