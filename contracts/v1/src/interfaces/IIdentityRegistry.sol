// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.24;

/// @title 身份注册表(替代 ONCHAINID 与两个 claim 注册表)
/// @notice 一个 investorId 对应一名自然人或法人,最多绑定 5 个钱包。链上只存哈希,不存姓名和证件号。
interface IIdentityRegistry {
    /// @dev Estate:遗产账户,继续占名额、计分红,不能买入(G-06)
    enum InvestorStatus {
        None,
        Active,
        Suspended,
        Estate,
        Revoked
    }

    struct Investor {
        InvestorStatus status;
        uint64 kycExpiry; // 0 表示不过期
        bytes32 kycHash; // 链下 KYC 档案的加盐哈希
    }

    event InvestorRegistered(bytes32 indexed investorId, address indexed wallet, uint64 kycExpiry, bytes32 kycHash);
    event KycUpdated(bytes32 indexed investorId, uint64 kycExpiry, bytes32 kycHash);
    event InvestorStatusChanged(bytes32 indexed investorId, InvestorStatus oldStatus, InvestorStatus newStatus);
    event WalletBound(bytes32 indexed investorId, address indexed wallet);
    event WalletSuspensionChanged(address indexed wallet, bool suspended);
    event ShareTokenSet(address indexed shareToken);
    event WalletRetired(bytes32 indexed investorId, address indexed wallet);

    error InvestorAlreadyExists(bytes32 investorId);
    error InvestorNotFound(bytes32 investorId);
    error WalletAlreadyBound(address wallet);
    error WalletLimitExceeded(bytes32 investorId);
    error WalletNotEmpty(address wallet);
    error WalletNotBound(address wallet);
    error InvalidInvestorId(bytes32 investorId);
    error InvalidStatus();
    /// @dev 缩短有效期须审计方复核
    error KycExpiryShortened(bytes32 investorId, uint64 current, uint64 requested);
    error ZeroValue();
    error ShareTokenAlreadySet();

    /// @dev COMPLIANCE
    function registerInvestor(bytes32 investorId, address wallet, uint64 kycExpiry, bytes32 kycHash) external;
    /// @dev COMPLIANCE。只能延长或保持有效期。缩短会使股东不能买入和优先认购,须走 CaseController 由审计方复核
    function updateKyc(bytes32 investorId, uint64 kycExpiry, bytes32 kycHash) external;
    /// @dev CASE_EXECUTOR。缩短有效期,须审计方复核
    function shortenKyc(bytes32 investorId, uint64 kycExpiry, bytes32 kycHash) external;
    /// @notice 新到期日是否会让尚未过期的资格更早失效。已过期的不算
    function shortensKyc(bytes32 investorId, uint64 kycExpiry) external view returns (bool);
    /// @dev CASE_EXECUTOR。限制资格须审计方复核。改变状态不释放名额,只有合计持仓归零才释放。
    function setInvestorStatus(bytes32 investorId, InvestorStatus status) external;
    /// @dev CASE_EXECUTOR。绑定新钱包须双人审批,防止合规官单独给股东加钱包后转走股权。
    function bindWallet(bytes32 investorId, address wallet) external;
    /// @dev CASE_EXECUTOR。余额须为 0;退役钱包仍映射到原 investorId,永不复用。
    function retireWallet(address wallet) external;

    /// @dev CASE_EXECUTOR。换钱包提议后立即停用旧钱包(收、发、领取、出金都不可),驳回时恢复
    function setWalletSuspended(address wallet, bool suspended) external;
    /// @dev GOVERNANCE。只能设置一次,用于退役钱包前核对余额
    function setShareToken(address shareToken) external;

    /// @notice ERC-3643 同名查询,等于 canReceive
    function isVerified(address wallet) external view returns (bool);
    /// @notice 钱包有效、状态为 Active、KYC 未过期
    function canReceive(address wallet) external view returns (bool);
    /// @notice 钱包有效、未停用、未退役;KYC 过期或 Revoked 仍可卖出(H-12),Suspended 与 Estate 不可
    function canSend(address wallet) external view returns (bool);
    /// @notice 未登记返回 0
    function investorIdOf(address wallet) external view returns (bytes32);
    function isWalletSuspended(address wallet) external view returns (bool);
    /// @notice 未退役的钱包,含已停用的
    function walletsOf(bytes32 investorId) external view returns (address[] memory);
    function getInvestor(bytes32 investorId) external view returns (Investor memory);
}
