// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";
import {UUPSUpgradeable} from "@openzeppelin/contracts/proxy/utils/UUPSUpgradeable.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {Checkpoints} from "@openzeppelin/contracts/utils/structs/Checkpoints.sol";
import {EnumerableSet} from "@openzeppelin/contracts/utils/structs/EnumerableSet.sol";
import {SafeCast} from "@openzeppelin/contracts/utils/math/SafeCast.sol";
import {ERC20Upgradeable} from "@openzeppelin/contracts-upgradeable/token/ERC20/ERC20Upgradeable.sol";
import {PausableUpgradeable} from "@openzeppelin/contracts-upgradeable/utils/PausableUpgradeable.sol";
import {
    AccessManagedUpgradeable
} from "@openzeppelin/contracts-upgradeable/access/manager/AccessManagedUpgradeable.sol";
import {IIdentityRegistry} from "./interfaces/IIdentityRegistry.sol";
import {IShareToken} from "./interfaces/IShareToken.sol";

/// @title 股权代币(UUPS,未经审计)
/// @notice 不变量:
///         1. 持仓人数(按 investorId)<= maxHolders <= 50,任何路径都没有豁免
///         2. 所有余额变化都经过 _update,先过 _check,再按整笔操作的净结果查人数
///         3. 每个钱包的挂单锁定 + 质押 <= 余额
///         4. 所有余额之和 = 总股本;每名股东的检查点 = 其钱包余额之和
/// @dev 状态放在 ERC-7201 命名空间,升级时只能在结构体末尾追加字段。
contract ShareToken is
    IShareToken,
    ERC20Upgradeable,
    PausableUpgradeable,
    AccessManagedUpgradeable,
    UUPSUpgradeable,
    ReentrancyGuard
{
    using Checkpoints for Checkpoints.Trace208;
    using EnumerableSet for EnumerableSet.Bytes32Set;

    uint256 public constant ABSOLUTE_MAX_HOLDERS = 50;

    /// @dev Direct 为默认值,也是限制最严的路径
    enum Path {
        Direct,
        Issue,
        Cancel,
        Split,
        Settle,
        Forced,
        Migrate
    }

    struct Encumbrance {
        uint256 locked;
        uint256 pledged;
        uint256 frozen;
    }

    struct Lock {
        address wallet;
        uint256 amount;
    }

    struct Pledge {
        address wallet;
        uint256 amount;
        bytes32 pledgeeHash;
    }

    /// @custom:storage-location erc7201:sto.storage.ShareToken
    struct Storage {
        IIdentityRegistry registry;
        Path path;
        bool deferCapCheck;
        bool genesisDone;
        uint256 maxHolders;
        uint256 totalLocked;
        mapping(address wallet => Encumbrance) encumbrances;
        mapping(bytes32 lockId => Lock) locks;
        mapping(bytes32 pledgeId => Pledge) pledges;
        mapping(address wallet => EnumerableSet.Bytes32Set) walletPledges;
        mapping(bytes32 investorId => bool) investorFrozen;
        mapping(bytes32 investorId => Checkpoints.Trace208) holdings;
        Checkpoints.Trace208 supply;
        EnumerableSet.Bytes32Set holders;
        EnumerableSet.Bytes32Set everHolders;
    }

    // keccak256(abi.encode(uint256(keccak256("sto.storage.ShareToken")) - 1)) & ~bytes32(uint256(0xff))
    bytes32 private constant STORAGE_LOCATION = 0xf2d79fc85de06c0ca0e77fa056fae452a535f9f217faf08fa285e2a7aaa15500;

    function _s() private pure returns (Storage storage $) {
        assembly {
            $.slot := STORAGE_LOCATION
        }
    }

    /// @custom:oz-upgrades-unsafe-allow constructor
    constructor() {
        _disableInitializers();
    }

    function initialize(string calldata name_, string calldata symbol_, address authority_, IIdentityRegistry registry_)
        external
        initializer
    {
        if (authority_ == address(0) || address(registry_) == address(0)) revert ZeroValue();
        __ERC20_init(name_, symbol_);
        __Pausable_init();
        __AccessManaged_init(authority_);
        _s().registry = registry_;
        _s().maxHolders = ABSOLUTE_MAX_HOLDERS;
        emit MaxHoldersChanged(0, ABSOLUTE_MAX_HOLDERS);
    }

    function _authorizeUpgrade(address) internal override restricted {}

    /// @dev 在函数执行期间切换转移路径
    modifier via(Path path) {
        _s().path = path;
        _;
        _s().path = Path.Direct;
    }

    /// @dev 批量操作期间推迟人数检查,结束时按净结果检查一次(H-05)
    modifier netCapCheck() {
        _s().deferCapCheck = true;
        _;
        _s().deferCapCheck = false;
        _checkCap(address(0), address(0), 0);
    }

    // ---------------------------------------------------------------- 发行与公司行为

    function genesisMint(address[] calldata wallets, uint256[] calldata amounts, uint256 expectedSupply)
        external
        restricted
        nonReentrant
        via(Path.Issue)
        netCapCheck
    {
        Storage storage $ = _s();
        if ($.genesisDone) revert GenesisAlreadyDone();
        if (wallets.length != amounts.length) revert LengthMismatch();
        $.genesisDone = true;
        for (uint256 i; i < wallets.length; ++i) {
            bytes32 investorId = $.registry.investorIdOf(wallets[i]);
            if (balanceOfInvestor(investorId) != 0) revert DuplicateHolder(investorId);
            _mintNonZero(wallets[i], amounts[i]);
        }
        if (totalSupply() != expectedSupply || expectedSupply == 0) {
            revert GenesisSupplyMismatch(expectedSupply, totalSupply());
        }
        emit SharesIssued(bytes32(0), expectedSupply, expectedSupply);
    }

    function issue(address[] calldata wallets, uint256[] calldata amounts, bytes32 resolutionHash)
        external
        restricted
        nonReentrant
        via(Path.Issue)
        netCapCheck
    {
        if (!_s().genesisDone) revert GenesisNotDone();
        if (wallets.length != amounts.length) revert LengthMismatch();
        uint256 before = totalSupply();
        for (uint256 i; i < wallets.length; ++i) {
            _mintNonZero(wallets[i], amounts[i]);
        }
        emit SharesIssued(resolutionHash, totalSupply() - before, totalSupply());
    }

    function cancelShares(address[] calldata wallets, uint256[] calldata amounts, bytes32 resolutionHash)
        external
        restricted
        nonReentrant
        via(Path.Cancel)
    {
        if (wallets.length != amounts.length) revert LengthMismatch();
        uint256 before = totalSupply();
        for (uint256 i; i < wallets.length; ++i) {
            if (amounts[i] == 0) revert ZeroValue();
            _burn(wallets[i], amounts[i]);
        }
        emit SharesCancelled(resolutionHash, before - totalSupply(), totalSupply());
    }

    function split(uint256 factor, bytes32 resolutionHash) external restricted nonReentrant via(Path.Split) {
        Storage storage $ = _s();
        if (factor < 2) revert ZeroValue();
        if ($.totalLocked != 0) revert OpenLocksExist(address(0));
        bytes32[] memory ids = $.holders.values();
        for (uint256 i; i < ids.length; ++i) {
            address[] memory wallets = $.registry.walletsOf(ids[i]);
            for (uint256 j; j < wallets.length; ++j) {
                _splitWallet($, wallets[j], factor);
            }
        }
        emit SharesSplit(resolutionHash, factor, totalSupply());
    }

    function _splitWallet(Storage storage $, address wallet, uint256 factor) private {
        uint256 balance = balanceOf(wallet);
        if (balance != 0) _mint(wallet, balance * (factor - 1));
        Encumbrance storage e = $.encumbrances[wallet];
        if (e.frozen != 0) _setFrozenAmount($, wallet, e.frozen * factor);
        if (e.pledged == 0) return;
        e.pledged *= factor;
        bytes32[] memory pledgeIds = $.walletPledges[wallet].values();
        for (uint256 k; k < pledgeIds.length; ++k) {
            $.pledges[pledgeIds[k]].amount *= factor;
        }
    }

    function setMaxHolders(uint256 newMax) external restricted {
        Storage storage $ = _s();
        if (newMax > ABSOLUTE_MAX_HOLDERS) revert CapAboveAbsolute(newMax);
        if (newMax == 0 || newMax < holderCount()) revert CapBelowCurrent(newMax, holderCount());
        emit MaxHoldersChanged($.maxHolders, newMax);
        $.maxHolders = newMax;
    }

    /// @notice 暂停普通转账、新锁定和成交;特殊划转、换钱包和公司行为不受影响
    function pause() external restricted {
        _pause();
    }

    function unpause() external restricted {
        _unpause();
    }

    // ---------------------------------------------------------------- 普通转账(仅限同一股东的钱包之间)

    function transfer(address to, uint256 amount)
        public
        override(ERC20Upgradeable, IERC20)
        nonReentrant
        returns (bool)
    {
        return super.transfer(to, amount);
    }

    function transferFrom(address from, address to, uint256 amount)
        public
        override(ERC20Upgradeable, IERC20)
        nonReentrant
        returns (bool)
    {
        return super.transferFrom(from, to, amount);
    }

    // ---------------------------------------------------------------- 冻结、质押、特殊划转

    function setInvestorFrozen(bytes32 investorId, bool frozen) external restricted {
        if (investorId == bytes32(0)) revert ZeroValue();
        _s().investorFrozen[investorId] = frozen;
        emit InvestorFrozen(investorId, frozen);
    }

    function setFrozenAmount(address wallet, uint256 amount) external restricted {
        // 限制在 uint128 内,拆股相乘时不会溢出
        _setFrozenAmount(_s(), wallet, SafeCast.toUint128(amount));
    }

    function pledge(bytes32 pledgeId, address wallet, uint256 amount, bytes32 pledgeeHash) external restricted {
        Storage storage $ = _s();
        if (amount == 0 || pledgeeHash == bytes32(0)) revert ZeroValue();
        if ($.pledges[pledgeId].wallet != address(0)) revert PledgeAlreadyExists(pledgeId);
        _requireAvailable(wallet, amount);
        $.pledges[pledgeId] = Pledge(wallet, amount, pledgeeHash);
        $.walletPledges[wallet].add(pledgeId);
        $.encumbrances[wallet].pledged += amount;
        emit SharesPledged(pledgeId, wallet, pledgeeHash, amount);
    }

    function releasePledge(bytes32 pledgeId, uint256 amount) external restricted {
        Storage storage $ = _s();
        Pledge storage p = $.pledges[pledgeId];
        if (amount == 0) revert ZeroValue();
        p.amount -= amount;
        $.encumbrances[p.wallet].pledged -= amount;
        if (p.amount == 0) $.walletPledges[p.wallet].remove(pledgeId);
        emit PledgeReleased(pledgeId, amount);
    }

    function forcedTransfer(address from, address[] calldata to, uint256[] calldata amounts, bytes32 caseId)
        external
        restricted
        nonReentrant
        via(Path.Forced)
        netCapCheck
    {
        if (to.length != amounts.length || to.length == 0) revert LengthMismatch();
        for (uint256 i; i < to.length; ++i) {
            if (amounts[i] == 0) revert ZeroValue();
            _transfer(from, to[i], amounts[i]);
            emit ForcedTransfer(from, to[i], amounts[i], caseId);
        }
    }

    function migrateWallet(address oldWallet, address newWallet, bytes32 caseId)
        external
        restricted
        nonReentrant
        via(Path.Migrate)
    {
        Storage storage $ = _s();
        if (oldWallet == newWallet || !_isWalletOf($, $.registry.investorIdOf(oldWallet), newWallet)) {
            revert WalletMismatch(oldWallet, newWallet);
        }
        Encumbrance storage a = $.encumbrances[oldWallet];
        Encumbrance storage b = $.encumbrances[newWallet];
        if (a.locked != 0) revert OpenLocksExist(oldWallet);

        uint256 amount = balanceOf(oldWallet);
        if (a.frozen != 0) {
            _setFrozenAmount($, newWallet, b.frozen + a.frozen);
            _setFrozenAmount($, oldWallet, 0);
        }
        b.pledged += a.pledged;
        a.pledged = 0;
        bytes32[] memory ids = $.walletPledges[oldWallet].values();
        for (uint256 i; i < ids.length; ++i) {
            $.pledges[ids[i]].wallet = newWallet;
            $.walletPledges[oldWallet].remove(ids[i]);
            $.walletPledges[newWallet].add(ids[i]);
        }
        if (amount != 0) _transfer(oldWallet, newWallet, amount);
        emit WalletMigrated(oldWallet, newWallet, amount, caseId);
    }

    // ---------------------------------------------------------------- 挂单锁定

    function lockShares(bytes32 lockId, address wallet, uint256 amount) external restricted {
        Storage storage $ = _s();
        if (amount == 0) revert ZeroValue();
        if ($.locks[lockId].wallet != address(0)) revert LockAlreadyExists(lockId);
        TransferCode code = _senderCode($, wallet);
        if (paused()) code = TransferCode.Paused;
        if (code != TransferCode.Ok) revert TransferRejected(code, wallet, address(0), amount);
        _requireAvailable(wallet, amount);
        $.locks[lockId] = Lock(wallet, amount);
        $.encumbrances[wallet].locked += amount;
        $.totalLocked += amount;
        emit SharesLocked(lockId, wallet, amount);
    }

    function unlockShares(bytes32 lockId, uint256 amount) external restricted {
        address wallet = _reduceLock(lockId, amount);
        emit SharesUnlocked(lockId, wallet, amount);
    }

    function settleLocked(bytes32 lockId, address to, uint256 amount)
        external
        restricted
        nonReentrant
        via(Path.Settle)
    {
        if (amount == 0) revert ZeroValue();
        address from = _reduceLock(lockId, amount);
        emit SharesUnlocked(lockId, from, amount);
        _transfer(from, to, amount);
    }

    function _reduceLock(bytes32 lockId, uint256 amount) private returns (address wallet) {
        Storage storage $ = _s();
        Lock storage l = $.locks[lockId];
        wallet = l.wallet;
        l.amount -= amount;
        $.encumbrances[wallet].locked -= amount;
        $.totalLocked -= amount;
    }

    // ---------------------------------------------------------------- 统一钩子

    function _update(address from, address to, uint256 amount) internal override {
        Storage storage $ = _s();
        TransferCode code = _check($, $.path, from, to, amount);
        if (code != TransferCode.Ok) revert TransferRejected(code, from, to, amount);
        if ($.path == Path.Forced) _consumeFrozen($, from, amount);

        super._update(from, to, amount);
        if (amount == 0) return;

        uint48 now_ = uint48(block.timestamp);
        bytes32 fromId = from == address(0) ? bytes32(0) : $.registry.investorIdOf(from);
        bytes32 toId = to == address(0) ? bytes32(0) : $.registry.investorIdOf(to);
        if (from == address(0) || to == address(0)) $.supply.push(now_, SafeCast.toUint208(totalSupply()));
        if (fromId == toId) return;

        if (fromId != bytes32(0)) {
            uint256 left = balanceOfInvestor(fromId) - amount;
            $.holdings[fromId].push(now_, SafeCast.toUint208(left));
            if (left == 0) {
                $.holders.remove(fromId);
                emit HolderRemoved(fromId, $.holders.length());
            }
        }
        if (toId != bytes32(0)) {
            $.holdings[toId].push(now_, SafeCast.toUint208(balanceOfInvestor(toId) + amount));
            if ($.holders.add(toId)) {
                $.everHolders.add(toId);
                emit HolderAdded(toId, $.holders.length());
            }
        }
        if (!$.deferCapCheck) _checkCap(from, to, amount);
    }

    /// @dev 除人数以外的全部校验。人数在余额更新之后检查。
    function _check(Storage storage $, Path path, address from, address to, uint256 amount)
        private
        view
        returns (TransferCode)
    {
        if (path == Path.Split || path == Path.Migrate) return TransferCode.Ok; // 不改变任何人的相对持仓

        if (path == Path.Direct || path == Path.Settle) {
            if (paused()) return TransferCode.Paused;
            TransferCode code = _senderCode($, from);
            if (code != TransferCode.Ok) return code;
            if (path == Path.Direct && $.registry.investorIdOf(from) != $.registry.investorIdOf(to)) {
                return TransferCode.DirectTransferDisabled;
            }
        }
        if (path != Path.Cancel) {
            if (!$.registry.canReceive(to)) return TransferCode.ReceiverNotEligible;
            if ($.investorFrozen[$.registry.investorIdOf(to)]) return TransferCode.ReceiverFrozen;
        }
        if (path == Path.Direct || path == Path.Cancel) {
            if (amount > availableOf(from)) return TransferCode.InsufficientAvailable;
        } else if (path == Path.Forced) {
            if (amount > _unencumbered($, from)) return TransferCode.InsufficientAvailable;
        }
        // Settle 的数量已由锁定保证
        return TransferCode.Ok;
    }

    function _senderCode(Storage storage $, address wallet) private view returns (TransferCode) {
        if (!$.registry.canSend(wallet)) return TransferCode.SenderNotEligible;
        if ($.investorFrozen[$.registry.investorIdOf(wallet)]) return TransferCode.SenderFrozen;
        return TransferCode.Ok;
    }

    function _checkCap(address from, address to, uint256 amount) private view {
        if (holderCount() > _s().maxHolders) {
            revert TransferRejected(TransferCode.HolderCapExceeded, from, to, amount);
        }
    }

    /// @dev 特殊划转动用了冻结份额时,同步减少冻结数量
    function _consumeFrozen(Storage storage $, address from, uint256 amount) private {
        uint256 available = availableOf(from);
        if (amount > available) {
            _setFrozenAmount($, from, $.encumbrances[from].frozen - (amount - available));
        }
    }

    function _setFrozenAmount(Storage storage $, address wallet, uint256 amount) private {
        Encumbrance storage e = $.encumbrances[wallet];
        emit FrozenAmountChanged(wallet, e.frozen, amount);
        e.frozen = amount;
    }

    function _mintNonZero(address wallet, uint256 amount) private {
        if (amount == 0) revert ZeroValue();
        _mint(wallet, amount);
    }

    function _requireAvailable(address wallet, uint256 amount) private view {
        if (amount > availableOf(wallet)) {
            revert TransferRejected(TransferCode.InsufficientAvailable, wallet, address(0), amount);
        }
    }

    function _unencumbered(Storage storage $, address wallet) private view returns (uint256) {
        Encumbrance storage e = $.encumbrances[wallet];
        return balanceOf(wallet) - e.locked - e.pledged;
    }

    function _isWalletOf(Storage storage $, bytes32 investorId, address wallet) private view returns (bool) {
        if (investorId == bytes32(0) || $.registry.isWalletSuspended(wallet)) return false;
        address[] memory wallets = $.registry.walletsOf(investorId);
        for (uint256 i; i < wallets.length; ++i) {
            if (wallets[i] == wallet) return true;
        }
        return false;
    }

    // ---------------------------------------------------------------- 查询

    function decimals() public pure override(ERC20Upgradeable, IERC20Metadata) returns (uint8) {
        return 0;
    }

    function checkTransfer(address from, address to, uint256 amount) public view returns (TransferCode) {
        return _check(_s(), Path.Direct, from, to, amount);
    }

    function canTransfer(address from, address to, uint256 amount) external view returns (bool) {
        return checkTransfer(from, to, amount) == TransferCode.Ok;
    }

    function checkSettlement(bytes32 lockId, address to, uint256 amount) external view returns (TransferCode) {
        Storage storage $ = _s();
        Lock storage l = $.locks[lockId];
        if (amount > l.amount) return TransferCode.InsufficientAvailable;
        TransferCode code = _check($, Path.Settle, l.wallet, to, amount);
        if (code != TransferCode.Ok) return code;
        bytes32 fromId = $.registry.investorIdOf(l.wallet);
        bool opens = amount != 0 && balanceOfInvestor($.registry.investorIdOf(to)) == 0;
        bool closes = balanceOfInvestor(fromId) == amount;
        if (opens && !closes && holderCount() >= $.maxHolders) return TransferCode.HolderCapExceeded;
        return TransferCode.Ok;
    }

    function availableOf(address wallet) public view returns (uint256) {
        uint256 free = _unencumbered(_s(), wallet);
        uint256 frozen = _s().encumbrances[wallet].frozen;
        return free > frozen ? free - frozen : 0;
    }

    function lockOf(bytes32 lockId) external view returns (address wallet, uint256 amount) {
        Lock storage l = _s().locks[lockId];
        return (l.wallet, l.amount);
    }

    function pledgeOf(bytes32 pledgeId) external view returns (address wallet, uint256 amount, bytes32 pledgeeHash) {
        Pledge storage p = _s().pledges[pledgeId];
        return (p.wallet, p.amount, p.pledgeeHash);
    }

    function encumbrancesOf(address wallet) external view returns (uint256 locked, uint256 pledged, uint256 frozen) {
        Encumbrance storage e = _s().encumbrances[wallet];
        return (e.locked, e.pledged, e.frozen);
    }

    function totalLocked() external view returns (uint256) {
        return _s().totalLocked;
    }

    function isInvestorFrozen(bytes32 investorId) external view returns (bool) {
        return _s().investorFrozen[investorId];
    }

    function balanceOfInvestor(bytes32 investorId) public view returns (uint256) {
        return _s().holdings[investorId].latest();
    }

    function holderCount() public view returns (uint256) {
        return _s().holders.length();
    }

    function holders() external view returns (bytes32[] memory) {
        return _s().holders.values();
    }

    function maxHolders() external view returns (uint256) {
        return _s().maxHolders;
    }

    function balanceOfInvestorAt(bytes32 investorId, uint48 timepoint) public view returns (uint256) {
        _requirePast(timepoint);
        return _s().holdings[investorId].upperLookupRecent(timepoint);
    }

    function totalSupplyAt(uint48 timepoint) external view returns (uint256) {
        _requirePast(timepoint);
        return _s().supply.upperLookupRecent(timepoint);
    }

    /// @dev 遍历历史上所有持有过股份的人。数量只会缓慢增长,且没有状态变更依赖无上限的输入。
    function holdersAt(uint48 timepoint) external view returns (bytes32[] memory ids) {
        bytes32[] memory all = _s().everHolders.values();
        ids = new bytes32[](all.length);
        uint256 n;
        for (uint256 i; i < all.length; ++i) {
            if (balanceOfInvestorAt(all[i], timepoint) != 0) ids[n++] = all[i];
        }
        assembly {
            mstore(ids, n)
        }
    }

    function _requirePast(uint48 timepoint) private view {
        if (timepoint >= block.timestamp) revert FutureLookup(timepoint);
    }
}
