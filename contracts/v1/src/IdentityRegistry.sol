// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.24;

import {UUPSUpgradeable} from "@openzeppelin/contracts/proxy/utils/UUPSUpgradeable.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {
    AccessManagedUpgradeable
} from "@openzeppelin/contracts-upgradeable/access/manager/AccessManagedUpgradeable.sol";
import {IIdentityRegistry} from "./interfaces/IIdentityRegistry.sol";
import {SettlementAccounts} from "./SettlementAccounts.sol";

/// @title 身份注册表(UUPS,未经审计)
/// @notice 钱包绑定 investorId 后永不改绑;退役钱包仍映射到原编号,不能复用。
///         不改绑是按人计数正确的前提。
/// @dev 状态放在 ERC-7201 命名空间,升级时只能在结构体末尾追加字段。
contract IdentityRegistry is IIdentityRegistry, AccessManagedUpgradeable, UUPSUpgradeable {
    uint256 public constant MAX_WALLETS = 5;

    /// @custom:storage-location erc7201:sto.storage.IdentityRegistry
    struct Storage {
        IERC20 shareToken;
        mapping(bytes32 investorId => Investor) investors;
        mapping(bytes32 investorId => address[]) wallets;
        mapping(address wallet => bytes32) investorOf;
        mapping(address wallet => bool) retired;
        mapping(address wallet => bool) suspended;
    }

    // keccak256(abi.encode(uint256(keccak256("sto.storage.IdentityRegistry")) - 1)) & ~bytes32(uint256(0xff))
    bytes32 private constant STORAGE_LOCATION = 0x63d02f4d57ff892b9d2f755a1d2eac8ecbb1c99d35c3e2c79d5df9892c690900;

    function _s() private pure returns (Storage storage $) {
        assembly {
            $.slot := STORAGE_LOCATION
        }
    }

    /// @custom:oz-upgrades-unsafe-allow constructor
    constructor() {
        _disableInitializers();
    }

    function initialize(address authority_) external initializer {
        if (authority_ == address(0)) revert ZeroValue();
        __AccessManaged_init(authority_);
    }

    function _authorizeUpgrade(address) internal override restricted {}

    function setShareToken(address shareToken) external restricted {
        Storage storage $ = _s();
        if (shareToken == address(0)) revert ZeroValue();
        if (address($.shareToken) != address(0)) revert ShareTokenAlreadySet();
        $.shareToken = IERC20(shareToken);
        emit ShareTokenSet(shareToken);
    }

    // ---------------------------------------------------------------- 登记

    function registerInvestor(bytes32 investorId, address wallet, uint64 kycExpiry, bytes32 kycHash)
        external
        restricted
    {
        Storage storage $ = _s();
        if (investorId == bytes32(0) || SettlementAccounts.isReserved(investorId)) {
            revert InvalidInvestorId(investorId);
        }
        if (kycHash == bytes32(0)) revert ZeroValue();
        if ($.investors[investorId].status != InvestorStatus.None) revert InvestorAlreadyExists(investorId);
        $.investors[investorId] = Investor(InvestorStatus.Active, kycExpiry, kycHash);
        emit InvestorRegistered(investorId, wallet, kycExpiry, kycHash);
        emit InvestorStatusChanged(investorId, InvestorStatus.None, InvestorStatus.Active);
        _bind($, investorId, wallet);
    }

    function updateKyc(bytes32 investorId, uint64 kycExpiry, bytes32 kycHash) external restricted {
        if (shortensKyc(investorId, kycExpiry)) {
            revert KycExpiryShortened(investorId, _s().investors[investorId].kycExpiry, kycExpiry);
        }
        _setKyc(investorId, kycExpiry, kycHash);
    }

    function shortenKyc(bytes32 investorId, uint64 kycExpiry, bytes32 kycHash) external restricted {
        _setKyc(investorId, kycExpiry, kycHash);
    }

    function setInvestorStatus(bytes32 investorId, InvestorStatus status) external restricted {
        if (status == InvestorStatus.None) revert InvalidStatus();
        Investor storage investor = _investor(investorId);
        emit InvestorStatusChanged(investorId, investor.status, status);
        investor.status = status;
    }

    function bindWallet(bytes32 investorId, address wallet) external restricted {
        _investor(investorId);
        _bind(_s(), investorId, wallet);
    }

    function setWalletSuspended(address wallet, bool suspended) external restricted {
        Storage storage $ = _s();
        if ($.investorOf[wallet] == bytes32(0) || $.retired[wallet]) revert WalletNotBound(wallet);
        $.suspended[wallet] = suspended;
        emit WalletSuspensionChanged(wallet, suspended);
    }

    function retireWallet(address wallet) external restricted {
        Storage storage $ = _s();
        bytes32 investorId = $.investorOf[wallet];
        if (investorId == bytes32(0) || $.retired[wallet]) revert WalletNotBound(wallet);
        if ($.shareToken.balanceOf(wallet) != 0) revert WalletNotEmpty(wallet);
        $.retired[wallet] = true;
        address[] storage list = $.wallets[investorId];
        uint256 last = list.length - 1;
        for (uint256 i; i <= last; ++i) {
            if (list[i] == wallet) {
                list[i] = list[last];
                list.pop();
                break;
            }
        }
        emit WalletRetired(investorId, wallet);
    }

    // ---------------------------------------------------------------- 查询

    function isVerified(address wallet) external view returns (bool) {
        return canReceive(wallet);
    }

    function canReceive(address wallet) public view returns (bool) {
        Investor storage investor = _s().investors[_s().investorOf[wallet]];
        return _usable(wallet) && investor.status == InvestorStatus.Active
            && (investor.kycExpiry == 0 || block.timestamp < investor.kycExpiry);
    }

    function shortensKyc(bytes32 investorId, uint64 kycExpiry) public view returns (bool) {
        uint64 current = _s().investors[investorId].kycExpiry;
        if (kycExpiry == 0 || (current != 0 && block.timestamp >= current)) return false;
        return current == 0 || kycExpiry < current;
    }

    function canSend(address wallet) external view returns (bool) {
        InvestorStatus status = _s().investors[_s().investorOf[wallet]].status;
        return _usable(wallet) && (status == InvestorStatus.Active || status == InvestorStatus.Revoked);
    }

    function investorIdOf(address wallet) external view returns (bytes32) {
        return _s().investorOf[wallet];
    }

    function isWalletSuspended(address wallet) external view returns (bool) {
        return _s().suspended[wallet];
    }

    function walletsOf(bytes32 investorId) external view returns (address[] memory) {
        return _s().wallets[investorId];
    }

    function getInvestor(bytes32 investorId) external view returns (Investor memory) {
        return _s().investors[investorId];
    }

    // ---------------------------------------------------------------- 内部

    function _setKyc(bytes32 investorId, uint64 kycExpiry, bytes32 kycHash) private {
        if (kycHash == bytes32(0)) revert ZeroValue();
        Investor storage investor = _investor(investorId);
        investor.kycExpiry = kycExpiry;
        investor.kycHash = kycHash;
        emit KycUpdated(investorId, kycExpiry, kycHash);
    }

    function _usable(address wallet) private view returns (bool) {
        Storage storage $ = _s();
        return $.investorOf[wallet] != bytes32(0) && !$.retired[wallet] && !$.suspended[wallet];
    }

    function _investor(bytes32 investorId) private view returns (Investor storage investor) {
        investor = _s().investors[investorId];
        if (investor.status == InvestorStatus.None) revert InvestorNotFound(investorId);
    }

    /// @dev 已停用的旧钱包不计入上限,否则绑满 5 个钱包的股东无法换钱包
    function _bind(Storage storage $, bytes32 investorId, address wallet) private {
        if (wallet == address(0)) revert ZeroValue();
        if ($.investorOf[wallet] != bytes32(0)) revert WalletAlreadyBound(wallet);
        address[] storage list = $.wallets[investorId];
        uint256 active;
        for (uint256 i; i < list.length; ++i) {
            if (!$.suspended[list[i]]) ++active;
        }
        if (active >= MAX_WALLETS) revert WalletLimitExceeded(investorId);
        $.investorOf[wallet] = investorId;
        list.push(wallet);
        emit WalletBound(investorId, wallet);
    }
}
