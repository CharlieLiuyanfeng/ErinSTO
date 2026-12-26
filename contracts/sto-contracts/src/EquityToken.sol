// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.24;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {AccessControl} from "@openzeppelin/contracts/access/AccessControl.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {EnumerableSet} from "@openzeppelin/contracts/utils/structs/EnumerableSet.sol";
import {IdentityRegistry} from "./IdentityRegistry.sol";

/// @title 封闭式股权代币(原型,未经审计,不可升级)
/// @notice 不变量:
///         1. activeHolderCount <= maxHolders <= HARD_CAP
///         2. 计数单位的余额 > 0 当且仅当它占用一个名额
///         3. 所有余额变化都经过 _update,先通过 _violation 校验
///         4. lockedBalance[a] <= balanceOf(a)
/// @dev 挂单股份原地锁定,不转入托管合约,因此托管合约不占名额,卖方在成交前仍是股东。
contract EquityToken is ERC20, AccessControl, ReentrancyGuard {
    using EnumerableSet for EnumerableSet.AddressSet;

    /// @notice 名额计算口径。部署后不可更改,否则已有计数需要整体重算。
    enum CountMode {
        ByInvestor, // 规则说明书 H-02:同一 investorId 的多个地址合计占一个名额(推荐)
        ByAddress // PRD 字面:每个有余额的地址占一个名额
    }

    enum Path {
        Direct, // transfer / transferFrom
        Genesis, // 一次性初始发行
        Market, // DvP 结算
        Forced // 合规官发起、治理批准的强制划转或账户恢复
    }

    /// @notice 转移被拒绝的原因码
    enum Reason {
        Ok,
        MintOrBurnNotAllowed,
        DirectTransferDisabled,
        RecipientNotVerified,
        SenderFrozen,
        RecipientFrozen,
        InsufficientAvailable,
        HolderCapReached
    }

    enum RequestStatus {
        None,
        Pending,
        Executed,
        Cancelled
    }

    struct ForcedRequest {
        address from;
        address to;
        uint256 amount; // 账户恢复时为 0,执行时取全部余额
        bytes32 reasonHash;
        address proposer;
        bool isRecovery;
        RequestStatus status;
    }

    bytes32 public constant GOVERNANCE_ROLE = keccak256("GOVERNANCE_ROLE");
    bytes32 public constant COMPLIANCE_AGENT_ROLE = keccak256("COMPLIANCE_AGENT_ROLE");
    bytes32 public constant MARKET_ROLE = keccak256("MARKET_ROLE");

    /// @notice 治理也不能突破的硬上限
    uint256 public constant HARD_CAP = 50;

    IdentityRegistry public immutable registry;
    CountMode public immutable countMode;
    uint256 public immutable genesisSupply;

    uint256 public maxHolders;
    uint256 public activeHolderCount;
    bool public genesisDone;
    /// @notice 是否允许不同投资人之间直接转账。默认关闭,因为直接转账没有价格,会绕开价格护栏。
    ///         同一投资人的地址之间始终可以转账。
    bool public directTransferEnabled;
    /// @notice 满额时,股东把全部股份一次性卖给新人(人数不变)是否放行。
    ///         默认放行(规则说明书 C-06);设为 false 即按开发规范字面执行,满额时一律拒绝新人。
    bool public replacementAllowed;

    mapping(bytes32 unit => uint256) public unitBalance;
    mapping(address account => uint256) public lockedBalance;
    mapping(address account => bool) public frozen;
    /// @notice 已完成账户恢复的旧地址,永久冻结
    mapping(address account => bool) public retired;

    ForcedRequest[] private _requests;
    EnumerableSet.AddressSet private _holders;
    Path private _path; // 默认 Direct,即限制最严的路径

    event GenesisCompleted(uint256 totalSupply, uint256 holderCount);
    event HolderCountChanged(uint256 previousCount, uint256 newCount);
    event MaxHoldersChanged(uint256 previousMax, uint256 newMax);
    event DirectTransferEnabledChanged(bool enabled);
    event ReplacementAllowedChanged(bool allowed);
    event FrozenChanged(address indexed account, bool frozen, address indexed operator);
    event SharesLocked(address indexed account, uint256 amount);
    event SharesUnlocked(address indexed account, uint256 amount);
    event ForcedRequestCreated(
        uint256 indexed id,
        address indexed from,
        address indexed to,
        uint256 amount,
        bool isRecovery,
        bytes32 reasonHash
    );
    event ForcedRequestExecuted(uint256 indexed id, address indexed approver, uint256 amount);
    event ForcedRequestCancelled(uint256 indexed id, address indexed operator);

    error TransferRejected(Reason reason, address from, address to, uint256 amount);
    error ZeroValue();
    error InvalidParameter();
    error GenesisAlreadyDone();
    error DuplicateHolder(address account);
    error GenesisSupplyMismatch(uint256 expected, uint256 actual);
    error MaxHoldersOutOfRange(uint256 requested);
    error AccountRetired(address account);
    error InvestorMismatch(address oldAccount, address newAccount);
    error RequestNotPending(uint256 id);
    error SelfApproval();
    error OpenOrdersExist(address account, uint256 locked);

    constructor(
        string memory name_,
        string memory symbol_,
        IdentityRegistry registry_,
        uint256 genesisSupply_,
        CountMode countMode_,
        address governance,
        address compliance
    ) ERC20(name_, symbol_) {
        if (address(registry_) == address(0) || genesisSupply_ == 0) revert ZeroValue();
        if (governance == address(0) || compliance == address(0)) revert ZeroValue();
        if (governance == compliance) revert InvalidParameter();
        registry = registry_;
        genesisSupply = genesisSupply_;
        countMode = countMode_;
        maxHolders = HARD_CAP;
        replacementAllowed = true;
        _grantRole(DEFAULT_ADMIN_ROLE, governance);
        _grantRole(GOVERNANCE_ROLE, governance);
        _grantRole(COMPLIANCE_AGENT_ROLE, compliance);
        emit MaxHoldersChanged(0, HARD_CAP);
        emit ReplacementAllowedChanged(true);
    }

    /// @notice 股份为整数,不可再拆分。这样成交额 = 数量 × 单价,没有舍入误差。
    function decimals() public pure override returns (uint8) {
        return 0;
    }

    // ---------------------------------------------------------------- 发行

    function genesisMint(address[] calldata accounts, uint256[] calldata amounts)
        external
        onlyRole(GOVERNANCE_ROLE)
        nonReentrant
    {
        if (genesisDone) revert GenesisAlreadyDone();
        if (accounts.length != amounts.length) revert InvalidParameter();
        genesisDone = true;
        _path = Path.Genesis;
        for (uint256 i; i < accounts.length; ++i) {
            if (amounts[i] == 0) revert ZeroValue();
            if (unitBalance[unitOf(accounts[i])] != 0) revert DuplicateHolder(accounts[i]);
            _mint(accounts[i], amounts[i]);
        }
        _path = Path.Direct;
        if (totalSupply() != genesisSupply) revert GenesisSupplyMismatch(genesisSupply, totalSupply());
        emit GenesisCompleted(totalSupply(), activeHolderCount);
    }

    // ---------------------------------------------------------------- 转账

    function transfer(address to, uint256 amount) public override nonReentrant returns (bool) {
        return super.transfer(to, amount);
    }

    function transferFrom(address from, address to, uint256 amount) public override nonReentrant returns (bool) {
        return super.transferFrom(from, to, amount);
    }

    /// @notice 预先检查一笔转移,与实际转移使用同一段校验代码
    function canTransfer(Path path, address from, address to, uint256 amount)
        external
        view
        returns (bool ok, Reason reason)
    {
        reason = _violation(path, from, to, amount);
        ok = reason == Reason.Ok;
    }

    // ---------------------------------------------------------------- 交易合约接口

    function lockShares(address account, uint256 amount) external onlyRole(MARKET_ROLE) {
        if (amount == 0) revert ZeroValue();
        Reason reason;
        if (frozen[account]) reason = Reason.SenderFrozen;
        else if (amount > availableBalanceOf(account)) reason = Reason.InsufficientAvailable;
        if (reason != Reason.Ok) revert TransferRejected(reason, account, address(0), amount);
        lockedBalance[account] += amount;
        emit SharesLocked(account, amount);
    }

    function unlockShares(address account, uint256 amount) external onlyRole(MARKET_ROLE) {
        lockedBalance[account] -= amount;
        emit SharesUnlocked(account, amount);
    }

    /// @notice 交割已锁定的股份。交易合约只能动用股东自己挂单锁定的部分。
    function settleShares(address from, address to, uint256 amount) external onlyRole(MARKET_ROLE) nonReentrant {
        if (amount == 0) revert ZeroValue();
        _path = Path.Market;
        _transfer(from, to, amount);
        _path = Path.Direct;
    }

    // ---------------------------------------------------------------- 合规

    function setFrozen(address account, bool isFrozen) external onlyRole(COMPLIANCE_AGENT_ROLE) {
        if (retired[account]) revert AccountRetired(account);
        _setFrozen(account, isFrozen);
    }

    /// @notice 私钥丢失:立即冻结旧地址,经治理批准后把全部余额迁到同一投资人的新地址
    function proposeRecovery(address oldAccount, address newAccount, bytes32 reasonHash)
        external
        onlyRole(COMPLIANCE_AGENT_ROLE)
        returns (uint256 id)
    {
        if (retired[oldAccount]) revert AccountRetired(oldAccount);
        if (balanceOf(oldAccount) == 0) revert ZeroValue();
        bytes32 investor = registry.investorOf(oldAccount);
        if (oldAccount == newAccount || investor != registry.investorOf(newAccount)) {
            revert InvestorMismatch(oldAccount, newAccount);
        }
        if (!frozen[oldAccount]) _setFrozen(oldAccount, true);
        id = _createRequest(oldAccount, newAccount, 0, true, reasonHash);
    }

    /// @notice 其他强制划转(继承、法院判决等)
    function proposeForcedTransfer(address from, address to, uint256 amount, bytes32 reasonHash)
        external
        onlyRole(COMPLIANCE_AGENT_ROLE)
        returns (uint256 id)
    {
        if (amount == 0) revert ZeroValue();
        if (from == address(0) || from == to) revert InvalidParameter();
        id = _createRequest(from, to, amount, false, reasonHash);
    }

    function executeForcedRequest(uint256 id) external onlyRole(GOVERNANCE_ROLE) nonReentrant {
        ForcedRequest storage r = _pendingRequest(id);
        if (r.proposer == msg.sender) revert SelfApproval();
        r.status = RequestStatus.Executed;
        address from = r.from;
        uint256 amount = r.amount;
        if (r.isRecovery) {
            if (retired[from]) revert AccountRetired(from);
            // 须先由合规官撤销旧地址的挂单。旧地址已冻结,不能再挂新单。
            if (lockedBalance[from] != 0) revert OpenOrdersExist(from, lockedBalance[from]);
            amount = balanceOf(from);
            if (amount == 0) revert ZeroValue();
            retired[from] = true;
            if (!frozen[from]) _setFrozen(from, true);
        }
        _path = Path.Forced;
        _transfer(from, r.to, amount);
        _path = Path.Direct;
        emit ForcedRequestExecuted(id, msg.sender, amount);
    }

    function cancelForcedRequest(uint256 id) external {
        if (!hasRole(COMPLIANCE_AGENT_ROLE, msg.sender)) _checkRole(GOVERNANCE_ROLE);
        _pendingRequest(id).status = RequestStatus.Cancelled;
        emit ForcedRequestCancelled(id, msg.sender);
    }

    // ---------------------------------------------------------------- 治理参数

    function setMaxHolders(uint256 newMax) external onlyRole(GOVERNANCE_ROLE) {
        if (newMax == 0 || newMax > HARD_CAP || newMax < activeHolderCount) revert MaxHoldersOutOfRange(newMax);
        emit MaxHoldersChanged(maxHolders, newMax);
        maxHolders = newMax;
    }

    function setDirectTransferEnabled(bool enabled) external onlyRole(GOVERNANCE_ROLE) {
        directTransferEnabled = enabled;
        emit DirectTransferEnabledChanged(enabled);
    }

    function setReplacementAllowed(bool allowed) external onlyRole(GOVERNANCE_ROLE) {
        replacementAllowed = allowed;
        emit ReplacementAllowedChanged(allowed);
    }

    // ---------------------------------------------------------------- 查询

    function availableBalanceOf(address account) public view returns (uint256) {
        return balanceOf(account) - lockedBalance[account];
    }

    /// @notice 当前有余额的地址列表。ByInvestor 口径下,长度可能大于 activeHolderCount。
    function holders() external view returns (address[] memory) {
        return _holders.values();
    }

    function forcedRequest(uint256 id) external view returns (ForcedRequest memory) {
        return _requests[id];
    }

    function unitOf(address account) public view returns (bytes32) {
        return countMode == CountMode.ByAddress ? bytes32(uint256(uint160(account))) : registry.investorOf(account);
    }

    // ---------------------------------------------------------------- 统一钩子

    function _update(address from, address to, uint256 amount) internal override {
        Path path = _path;
        Reason reason = _violation(path, from, to, amount);
        if (reason != Reason.Ok) revert TransferRejected(reason, from, to, amount);

        if (path == Path.Market) {
            lockedBalance[from] -= amount;
            emit SharesUnlocked(from, amount);
        }

        super._update(from, to, amount);
        if (amount == 0) return;

        uint256 previous = activeHolderCount;
        uint256 count = previous;
        // 先减后加,同一计数单位内部转移时净变化为 0
        if (from != address(0)) {
            bytes32 fromUnit = unitOf(from);
            uint256 left = unitBalance[fromUnit] - amount;
            unitBalance[fromUnit] = left;
            if (left == 0) --count;
            if (balanceOf(from) == 0) _holders.remove(from);
        }
        bytes32 toUnit = unitOf(to);
        if (unitBalance[toUnit] == 0) ++count;
        unitBalance[toUnit] += amount;
        _holders.add(to);

        if (count != previous) {
            activeHolderCount = count;
            emit HolderCountChanged(previous, count);
        }
    }

    function _violation(Path path, address from, address to, uint256 amount) private view returns (Reason) {
        // 发行只能走 Genesis;没有销毁入口
        if (to == address(0) || (from == address(0)) != (path == Path.Genesis)) return Reason.MintOrBurnNotAllowed;
        if (!registry.isVerified(to)) return Reason.RecipientNotVerified;
        if (frozen[to]) return Reason.RecipientFrozen;

        if (path == Path.Direct || path == Path.Market) {
            if (path == Path.Direct && !directTransferEnabled && !_sameInvestor(from, to)) {
                return Reason.DirectTransferDisabled;
            }
            // 不检查转出方的白名单:资格失效的股东不能买入,但可以卖出(规则说明书 H-12)
            if (frozen[from]) return Reason.SenderFrozen;
        }
        if (path != Path.Genesis) {
            uint256 usable = path == Path.Market ? lockedBalance[from] : availableBalanceOf(from);
            if (amount > usable) return Reason.InsufficientAvailable;
        }

        // 名额校验:只有让新的计数单位持仓时才需要
        bytes32 toUnit = unitOf(to);
        if (amount != 0 && unitBalance[toUnit] == 0 && activeHolderCount >= maxHolders) {
            // 转出方同时清仓时人数不变。强制划转总是放行这种情况,市场和直接转账由开关决定。
            bool vacates = from != address(0) && unitBalance[unitOf(from)] == amount;
            if (!vacates || !(path == Path.Forced || replacementAllowed)) return Reason.HolderCapReached;
        }
        return Reason.Ok;
    }

    // ---------------------------------------------------------------- 内部

    function _sameInvestor(address a, address b) private view returns (bool) {
        return registry.investorOf(a) == registry.investorOf(b);
    }

    function _setFrozen(address account, bool isFrozen) private {
        frozen[account] = isFrozen;
        emit FrozenChanged(account, isFrozen, msg.sender);
    }

    function _createRequest(address from, address to, uint256 amount, bool isRecovery, bytes32 reasonHash)
        private
        returns (uint256 id)
    {
        id = _requests.length;
        _requests.push(ForcedRequest(from, to, amount, reasonHash, msg.sender, isRecovery, RequestStatus.Pending));
        emit ForcedRequestCreated(id, from, to, amount, isRecovery, reasonHash);
    }

    function _pendingRequest(uint256 id) private view returns (ForcedRequest storage r) {
        if (id >= _requests.length || _requests[id].status != RequestStatus.Pending) revert RequestNotPending(id);
        r = _requests[id];
    }
}
