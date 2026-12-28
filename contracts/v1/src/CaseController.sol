// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.24;

import {AccessManaged} from "@openzeppelin/contracts/access/manager/AccessManaged.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {ICaseController} from "./interfaces/ICaseController.sol";
import {IIdentityRegistry} from "./interfaces/IIdentityRegistry.sol";
import {IShareExchange} from "./interfaces/IShareExchange.sol";
import {IShareToken} from "./interfaces/IShareToken.sol";

/// @title 案件控制器(不可升级,未经审计)
/// @notice 权限边界:任何人都不能单独冻结。冻结、限制资格和缩短 KYC 有效期须合规官提交、审计方复核,复核通过前不影响股东;
///         解冻、绑定或更换钱包、特殊划转、质押都须合规官发起、治理执行。提交人和批准人不能是同一账户。
contract CaseController is ICaseController, AccessManaged, ReentrancyGuard {
    IIdentityRegistry public immutable registry;
    IShareToken public immutable shareToken;
    IShareExchange public immutable exchange;

    uint64 public caseDelay;
    uint64 public caseTtl;
    uint256 public caseCount;
    mapping(bytes32 caseId => Case) private _cases;
    /// @notice 旧钱包正在办理更换的案件;0 表示没有
    mapping(address wallet => bytes32) public replacementOf;

    constructor(
        address authority_,
        IIdentityRegistry registry_,
        IShareToken shareToken_,
        IShareExchange exchange_,
        uint64 delay,
        uint64 ttl
    ) AccessManaged(authority_) {
        if (address(registry_) == address(0) || address(shareToken_) == address(0) || address(exchange_) == address(0))
        {
            revert InvalidCase();
        }
        registry = registry_;
        shareToken = shareToken_;
        exchange = exchange_;
        _setCaseTiming(delay, ttl);
    }

    // ---------------------------------------------------------------- 冻结与限制资格:合规官提交,审计方复核

    /// @param wallet 为 0 时冻结整户(amount 须为 0);否则把该钱包的冻结数量调高到 amount
    function proposeFreeze(bytes32 investorId, address wallet, uint256 amount, bytes32 evidenceHash)
        external
        restricted
        returns (bytes32)
    {
        _requireInvestor(investorId);
        _requireFreezable(investorId, wallet, amount);
        return _propose(CaseKind.Freeze, evidenceHash, abi.encode(investorId, wallet, amount));
    }

    function proposeRestrictStatus(bytes32 investorId, IIdentityRegistry.InvestorStatus status, bytes32 evidenceHash)
        external
        restricted
        returns (bytes32)
    {
        _requireInvestor(investorId);
        _requireRestriction(investorId, status);
        return _propose(CaseKind.RestrictStatus, evidenceHash, abi.encode(investorId, status));
    }

    function proposeShortenKyc(bytes32 investorId, uint64 kycExpiry, bytes32 kycHash, bytes32 evidenceHash)
        external
        restricted
        returns (bytes32)
    {
        _requireInvestor(investorId);
        if (kycHash == bytes32(0) || !registry.shortensKyc(investorId, kycExpiry)) revert InvalidCase();
        return _propose(CaseKind.ShortenKyc, evidenceHash, abi.encode(investorId, kycExpiry, kycHash));
    }

    function approveReview(bytes32 caseId) external restricted nonReentrant {
        Case storage c = _cases[caseId];
        if (!_needsAuditor(c.kind)) revert WrongApprover(caseId);
        _markExecuted(caseId, c);
        if (c.kind == CaseKind.Freeze) {
            _freeze(caseId, c.payload);
        } else if (c.kind == CaseKind.ShortenKyc) {
            (bytes32 investorId, uint64 kycExpiry, bytes32 kycHash) = abi.decode(c.payload, (bytes32, uint64, bytes32));
            if (!registry.shortensKyc(investorId, kycExpiry)) revert InvalidCase(); // 提交后有效期可能已变
            registry.shortenKyc(investorId, kycExpiry, kycHash);
        } else {
            (bytes32 investorId, IIdentityRegistry.InvestorStatus status) =
                abi.decode(c.payload, (bytes32, IIdentityRegistry.InvestorStatus));
            _requireRestriction(investorId, status);
            // 不能再卖出的,挂单已无法交割:先撤单,退回其他股东的认购款。移出白名单的仍可卖出,保留卖单
            if (status != IIdentityRegistry.InvestorStatus.Revoked) exchange.cancelAllOf(investorId);
            registry.setInvestorStatus(investorId, status);
        }
    }

    function rejectReview(bytes32 caseId) external restricted {
        Case storage c = _cases[caseId];
        if (!_needsAuditor(c.kind)) revert WrongApprover(caseId);
        _markRejected(caseId, c);
    }

    function restoreStatus(bytes32 investorId) external restricted {
        _requireInvestor(investorId);
        registry.setInvestorStatus(investorId, IIdentityRegistry.InvestorStatus.Active);
    }

    // ---------------------------------------------------------------- 发起

    function proposeBindWallet(bytes32 investorId, address wallet, bytes32 evidenceHash)
        external
        restricted
        returns (bytes32)
    {
        _requireInvestor(investorId);
        if (wallet == address(0)) revert InvalidCase();
        return _propose(CaseKind.BindWallet, evidenceHash, abi.encode(investorId, wallet));
    }

    function proposeReplaceWallet(address oldWallet, address newWallet, bytes32 evidenceHash)
        external
        restricted
        nonReentrant
        returns (bytes32 caseId)
    {
        if (newWallet == address(0) || newWallet == oldWallet) revert InvalidCase();
        if (replacementOf[oldWallet] != 0) revert WalletUnderReplacement(oldWallet);
        if (replacementOf[newWallet] != 0) revert WalletUnderReplacement(newWallet);
        caseId = _propose(CaseKind.ReplaceWallet, evidenceHash, abi.encode(oldWallet, newWallet));
        replacementOf[oldWallet] = caseId;
        registry.setWalletSuspended(oldWallet, true); // 未绑定的钱包在此回滚
    }

    function proposeForcedTransfer(
        address from,
        address[] calldata to,
        uint256[] calldata amounts,
        bytes32 evidenceHash
    ) external restricted returns (bytes32) {
        _requireInvestor(registry.investorIdOf(from));
        if (to.length == 0 || to.length != amounts.length) revert InvalidCase();
        return _propose(CaseKind.ForcedTransfer, evidenceHash, abi.encode(from, to, amounts));
    }

    /// @param wallet 为 0 时解除整户冻结(newFrozenAmount 须为 0);否则把该钱包的冻结数量调低到 newFrozenAmount
    function proposeUnfreeze(bytes32 investorId, address wallet, uint256 newFrozenAmount, bytes32 evidenceHash)
        external
        restricted
        returns (bytes32)
    {
        _requireInvestor(investorId);
        if (wallet == address(0) ? newFrozenAmount != 0 : registry.investorIdOf(wallet) != investorId) {
            revert InvalidCase();
        }
        return _propose(CaseKind.Unfreeze, evidenceHash, abi.encode(investorId, wallet, newFrozenAmount));
    }

    function proposePledge(address wallet, uint256 amount, bytes32 pledgeeHash, bytes32 evidenceHash)
        external
        restricted
        returns (bytes32)
    {
        _requireInvestor(registry.investorIdOf(wallet));
        if (amount == 0 || pledgeeHash == bytes32(0)) revert InvalidCase();
        return _propose(CaseKind.Pledge, evidenceHash, abi.encode(wallet, amount, pledgeeHash));
    }

    function proposeReleasePledge(bytes32 pledgeId, uint256 amount, bytes32 evidenceHash)
        external
        restricted
        returns (bytes32)
    {
        (, uint256 pledged,) = shareToken.pledgeOf(pledgeId);
        if (amount == 0 || amount > pledged) revert InvalidCase();
        return _propose(CaseKind.ReleasePledge, evidenceHash, abi.encode(pledgeId, amount));
    }

    // ---------------------------------------------------------------- 执行与驳回

    function executeCase(bytes32 caseId) external restricted nonReentrant {
        Case storage c = _cases[caseId];
        if (_needsAuditor(c.kind)) revert WrongApprover(caseId); // 治理不能代替审计方批准冻结
        _markExecuted(caseId, c);

        if (c.kind == CaseKind.BindWallet) {
            (bytes32 investorId, address wallet) = abi.decode(c.payload, (bytes32, address));
            registry.bindWallet(investorId, wallet);
        } else if (c.kind == CaseKind.ReplaceWallet) {
            _replaceWallet(caseId, c.payload);
        } else if (c.kind == CaseKind.ForcedTransfer) {
            (address from, address[] memory to, uint256[] memory amounts) =
                abi.decode(c.payload, (address, address[], uint256[]));
            exchange.cancelAllOf(registry.investorIdOf(from));
            shareToken.forcedTransfer(from, to, amounts, caseId);
        } else if (c.kind == CaseKind.Unfreeze) {
            _unfreeze(c.payload);
        } else if (c.kind == CaseKind.Pledge) {
            (address wallet, uint256 amount, bytes32 pledgeeHash) = abi.decode(c.payload, (address, uint256, bytes32));
            shareToken.pledge(caseId, wallet, amount, pledgeeHash);
        } else {
            (bytes32 pledgeId, uint256 amount) = abi.decode(c.payload, (bytes32, uint256));
            shareToken.releasePledge(pledgeId, amount);
        }
    }

    function rejectCase(bytes32 caseId) external restricted nonReentrant {
        Case storage c = _cases[caseId];
        _markRejected(caseId, c);
        if (c.kind == CaseKind.ReplaceWallet) {
            (address oldWallet,) = abi.decode(c.payload, (address, address));
            delete replacementOf[oldWallet];
            registry.setWalletSuspended(oldWallet, false);
        }
    }

    /// @dev 提交后情况可能已变,复核时重新检查;先撤单再冻结
    function _freeze(bytes32 caseId, bytes memory payload) private {
        (bytes32 investorId, address wallet, uint256 amount) = abi.decode(payload, (bytes32, address, uint256));
        _requireFreezable(investorId, wallet, amount);
        exchange.cancelAllOf(investorId);
        if (wallet == address(0)) shareToken.setInvestorFrozen(investorId, true);
        else shareToken.setFrozenAmount(wallet, amount);
        emit FreezeApproved(caseId, investorId, wallet, amount);
    }

    /// @dev 撤单 → 绑定新钱包(已绑定则跳过)→ 迁移余额、质押与冻结 → 旧钱包退役
    function _replaceWallet(bytes32 caseId, bytes memory payload) private {
        (address oldWallet, address newWallet) = abi.decode(payload, (address, address));
        bytes32 investorId = registry.investorIdOf(oldWallet);
        delete replacementOf[oldWallet];
        exchange.cancelAllOf(investorId);
        if (registry.investorIdOf(newWallet) != investorId) registry.bindWallet(investorId, newWallet);
        shareToken.migrateWallet(oldWallet, newWallet, caseId);
        registry.retireWallet(oldWallet);
    }

    function _unfreeze(bytes memory payload) private {
        (bytes32 investorId, address wallet, uint256 newFrozenAmount) = abi.decode(payload, (bytes32, address, uint256));
        if (wallet == address(0)) {
            shareToken.setInvestorFrozen(investorId, false);
            return;
        }
        (,, uint256 frozen) = shareToken.encumbrancesOf(wallet);
        if (newFrozenAmount >= frozen) revert InvalidCase();
        shareToken.setFrozenAmount(wallet, newFrozenAmount);
    }

    // ---------------------------------------------------------------- 参数与查询

    function setCaseTiming(uint64 delay, uint64 ttl) external restricted {
        _setCaseTiming(delay, ttl);
    }

    /// @notice 过期的案件显示为 Expired
    function getCase(bytes32 caseId) external view returns (Case memory c) {
        c = _cases[caseId];
        c.status = _liveStatus(_cases[caseId]);
    }

    // ---------------------------------------------------------------- 内部

    function _liveStatus(Case storage c) private view returns (CaseStatus) {
        if (c.status == CaseStatus.Proposed && block.timestamp >= c.expiresAt) return CaseStatus.Expired;
        return c.status;
    }

    function _needsAuditor(CaseKind kind) private pure returns (bool) {
        return kind == CaseKind.Freeze || kind == CaseKind.RestrictStatus || kind == CaseKind.ShortenKyc;
    }

    function _markExecuted(bytes32 caseId, Case storage c) private {
        CaseStatus status = _liveStatus(c);
        if (status != CaseStatus.Proposed) revert CaseNotExecutable(caseId, status);
        if (block.timestamp < c.executableAt) revert TooEarly(c.executableAt);
        if (msg.sender == c.proposer) revert SelfApproval(msg.sender);
        c.status = CaseStatus.Executed;
        emit CaseExecuted(caseId, msg.sender);
    }

    function _markRejected(bytes32 caseId, Case storage c) private {
        if (c.status != CaseStatus.Proposed) revert CaseNotExecutable(caseId, c.status);
        c.status = CaseStatus.Rejected;
        emit CaseRejected(caseId, msg.sender);
    }

    function _requireFreezable(bytes32 investorId, address wallet, uint256 amount) private view {
        if (wallet == address(0)) {
            if (amount != 0 || shareToken.isInvestorFrozen(investorId)) revert InvalidCase();
            return;
        }
        (,, uint256 frozen) = shareToken.encumbrancesOf(wallet);
        if (amount <= frozen) revert InvalidCase(); // 调低须走 Unfreeze 案件
        // 已退役的钱包不在列表里:复核前换过钱包时,须对新钱包重新提交
        address[] memory list = registry.walletsOf(investorId);
        for (uint256 i; i < list.length; ++i) {
            if (list[i] == wallet) return;
        }
        revert InvalidCase();
    }

    /// @dev 恢复正常不走这里,见 restoreStatus
    function _requireRestriction(bytes32 investorId, IIdentityRegistry.InvestorStatus status) private view {
        if (
            status == IIdentityRegistry.InvestorStatus.None || status == IIdentityRegistry.InvestorStatus.Active
                || status == registry.getInvestor(investorId).status
        ) revert InvalidCase();
    }

    function _propose(CaseKind kind, bytes32 evidenceHash, bytes memory payload) private returns (bytes32 caseId) {
        _requireEvidence(evidenceHash);
        caseId = keccak256(abi.encode(address(this), ++caseCount));
        uint64 executableAt = uint64(block.timestamp) + caseDelay;
        uint64 expiresAt = executableAt + caseTtl;
        _cases[caseId] = Case(kind, CaseStatus.Proposed, msg.sender, executableAt, expiresAt, evidenceHash, payload);
        emit CaseProposed(caseId, kind, msg.sender, evidenceHash, payload, executableAt, expiresAt);
    }

    function _requireEvidence(bytes32 evidenceHash) private pure {
        if (evidenceHash == bytes32(0)) revert EvidenceRequired();
    }

    function _requireInvestor(bytes32 investorId) private view {
        if (registry.getInvestor(investorId).status == IIdentityRegistry.InvestorStatus.None) revert InvalidCase();
    }

    function _setCaseTiming(uint64 delay, uint64 ttl) private {
        if (delay > 30 days || ttl == 0 || ttl > 365 days) revert InvalidCase();
        caseDelay = delay;
        caseTtl = ttl;
        emit CaseTimingChanged(delay, ttl);
    }
}
