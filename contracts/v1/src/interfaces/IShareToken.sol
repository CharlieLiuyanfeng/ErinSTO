// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.24;

import {IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";

/// @title 股权代币(decimals = 0)
/// @notice 所有余额变化都经过 OpenZeppelin v5 的 _update。人数、白名单、占用与检查点都在这里处理。
/// @dev 人数按 investorId 计;检查放在余额更新之后,按整笔操作的净结果判断(H-05)。
interface IShareToken is IERC20Metadata {
    enum TransferCode {
        Ok,
        Paused,
        DirectTransferDisabled,
        SenderNotEligible,
        ReceiverNotEligible,
        SenderFrozen,
        ReceiverFrozen,
        InsufficientAvailable,
        HolderCapExceeded
    }

    event HolderAdded(bytes32 indexed investorId, uint256 holderCount);
    event HolderRemoved(bytes32 indexed investorId, uint256 holderCount);
    event MaxHoldersChanged(uint256 oldMax, uint256 newMax);
    event InvestorFrozen(bytes32 indexed investorId, bool frozen);
    event FrozenAmountChanged(address indexed wallet, uint256 oldAmount, uint256 newAmount);
    event SharesLocked(bytes32 indexed lockId, address indexed wallet, uint256 amount);
    event SharesUnlocked(bytes32 indexed lockId, address indexed wallet, uint256 amount);
    event SharesPledged(bytes32 indexed pledgeId, address indexed wallet, bytes32 indexed pledgeeHash, uint256 amount);
    event PledgeReleased(bytes32 indexed pledgeId, uint256 amount);
    event ForcedTransfer(address indexed from, address indexed to, uint256 amount, bytes32 indexed caseId);
    event WalletMigrated(address indexed oldWallet, address indexed newWallet, uint256 amount, bytes32 indexed caseId);
    event SharesIssued(bytes32 indexed resolutionHash, uint256 amount, uint256 newSupply);
    event SharesCancelled(bytes32 indexed resolutionHash, uint256 amount, uint256 newSupply);
    event SharesSplit(bytes32 indexed resolutionHash, uint256 factor, uint256 newSupply);

    error TransferRejected(TransferCode code, address from, address to, uint256 amount);
    error CapAboveAbsolute(uint256 requested);
    error CapBelowCurrent(uint256 requested, uint256 current);
    error GenesisAlreadyDone();
    error GenesisSupplyMismatch(uint256 expected, uint256 actual);
    error LockAlreadyExists(bytes32 lockId);
    error OpenLocksExist(address wallet);
    error FutureLookup(uint48 timepoint);
    error DuplicateHolder(bytes32 investorId);
    error PledgeAlreadyExists(bytes32 pledgeId);
    error WalletMismatch(address oldWallet, address newWallet);
    error LengthMismatch();
    error ZeroValue();
    error GenesisNotDone();

    // ---- 发行与公司行为 ----
    /// @dev GOVERNANCE。只能成功一次
    function genesisMint(address[] calldata wallets, uint256[] calldata amounts, uint256 expectedSupply) external;
    /// @dev CORPORATE_ACTIONS。整批成功或整批回滚
    function issue(address[] calldata wallets, uint256[] calldata amounts, bytes32 resolutionHash) external;
    /// @dev CORPORATE_ACTIONS。用于回购和减资,只能注销可用余额
    function cancelShares(address[] calldata wallets, uint256[] calldata amounts, bytes32 resolutionHash) external;
    /// @dev CORPORATE_ACTIONS。整数倍拆股;有未结锁定时 revert
    function split(uint256 factor, bytes32 resolutionHash) external;
    /// @dev GOVERNANCE。当前人数 <= newMax <= ABSOLUTE_MAX_HOLDERS
    function setMaxHolders(uint256 newMax) external;
    /// @dev GOVERNANCE。合规官要暂停交易用 IShareExchange.pauseTrading
    function pause() external;
    /// @dev 仅 GOVERNANCE
    function unpause() external;

    // ---- 冻结、质押、特殊划转 ----
    /// @dev CASE_EXECUTOR。整户冻结,覆盖其全部钱包
    function setInvestorFrozen(bytes32 investorId, bool frozen) external;
    /// @dev CASE_EXECUTOR。冻结指定数量,传绝对值
    function setFrozenAmount(address wallet, uint256 amount) external;
    /// @dev CASE_EXECUTOR
    function pledge(bytes32 pledgeId, address wallet, uint256 amount, bytes32 pledgeeHash) external;
    /// @dev CASE_EXECUTOR。须先取得质权人同意
    function releasePledge(bytes32 pledgeId, uint256 amount) external;
    /// @dev CASE_EXECUTOR。一次分给一人或多人,按净结果查人数;白名单与上限不豁免。
    ///      可动用冻结份额,不能动用挂单锁定与质押份额。
    function forcedTransfer(address from, address[] calldata to, uint256[] calldata amounts, bytes32 caseId) external;
    /// @dev CASE_EXECUTOR。须同一 investorId;余额、质押、冻结一并迁移;有挂单锁定时 revert
    function migrateWallet(address oldWallet, address newWallet, bytes32 caseId) external;

    // ---- 挂单锁定:份额不离开卖方 ----
    /// @dev EXCHANGE
    function lockShares(bytes32 lockId, address wallet, uint256 amount) external;
    /// @dev EXCHANGE
    function unlockShares(bytes32 lockId, uint256 amount) external;
    /// @dev EXCHANGE。从锁定中过户,走统一校验
    function settleLocked(bytes32 lockId, address to, uint256 amount) external;

    // ---- 查询 ----
    /// @notice 普通 transfer 的预检。不同股东之间恒为 DirectTransferDisabled;同一人的钱包之间允许
    function checkTransfer(address from, address to, uint256 amount) external view returns (TransferCode);
    /// @notice 等于 checkTransfer(...) == Ok(ERC-3643 同名查询)
    function canTransfer(address from, address to, uint256 amount) external view returns (bool);
    /// @notice 成交预检,供前端与交易合约使用
    function checkSettlement(bytes32 lockId, address to, uint256 amount) external view returns (TransferCode);
    /// @notice max(0, 余额 - 挂单锁定 - 质押 - 冻结)
    function availableOf(address wallet) external view returns (uint256);
    function lockOf(bytes32 lockId) external view returns (address wallet, uint256 amount);
    function pledgeOf(bytes32 pledgeId) external view returns (address wallet, uint256 amount, bytes32 pledgeeHash);
    /// @notice 全部未结挂单锁定之和;拆股和减资前须为 0
    function totalLocked() external view returns (uint256);
    function encumbrancesOf(address wallet) external view returns (uint256 locked, uint256 pledged, uint256 frozen);
    function isInvestorFrozen(bytes32 investorId) external view returns (bool);
    function balanceOfInvestor(bytes32 investorId) external view returns (uint256);
    function holderCount() external view returns (uint256);
    function holders() external view returns (bytes32[] memory investorIds);
    function maxHolders() external view returns (uint256);
    /// @notice 恒为 50,编译期常量
    function ABSOLUTE_MAX_HOLDERS() external view returns (uint256);

    // ---- 检查点:键为区块时间戳 ----
    /// @notice timepoint 须早于当前区块时间;返回该时刻(含)之前最后一次变更后的值
    function balanceOfInvestorAt(bytes32 investorId, uint48 timepoint) external view returns (uint256);
    function totalSupplyAt(uint48 timepoint) external view returns (uint256);
    /// @notice 该时刻持仓大于 0 的股东,用于分红余数计算和导出表决权名册(G-12)
    function holdersAt(uint48 timepoint) external view returns (bytes32[] memory investorIds);
}
