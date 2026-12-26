// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.24;

import {AccessManaged} from "@openzeppelin/contracts/access/manager/AccessManaged.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {EnumerableSet} from "@openzeppelin/contracts/utils/structs/EnumerableSet.sol";
import {IIdentityRegistry} from "./interfaces/IIdentityRegistry.sol";
import {INavOracle} from "./interfaces/INavOracle.sol";
import {ISettlement} from "./interfaces/ISettlement.sol";
import {IShareExchange} from "./interfaces/IShareExchange.sol";
import {IShareToken} from "./interfaces/IShareToken.sol";

/// @title 内部挂单、优先认购与券款对付(不可升级,未经审计)
/// @notice 不变量:
///         1. 每笔成交价都在成交时的 NAV 区间内,且挂单以来从未越界
///         2. 付款与过户在同一笔交易内完成,否则整体回滚
///         3. 有效挂单的剩余数量 = 股权代币里对应的锁定数量
/// @dev 本合约不持有股份或资金。数量限制防止有人用大量小额挂单使冻结或换钱包超出区块 Gas 上限。
contract ShareExchange is IShareExchange, AccessManaged, ReentrancyGuard {
    using EnumerableSet for EnumerableSet.UintSet;

    uint64 public constant MAX_OPEN_DURATION = 30 days;
    uint64 public constant MAX_ROFR_NOTICE = 30 days;
    uint256 public constant MAX_ACTIVE_ORDERS = 20;
    uint256 public constant MAX_ACTIVE_SUBSCRIPTIONS = 50;

    IIdentityRegistry public immutable registry;
    IShareToken public immutable shareToken;
    INavOracle public immutable oracle;

    address public settlement;
    bool public tradingPaused;
    bool private _rofrEnabled;
    uint64 private _rofrNotice;

    uint256 public orderCount;
    mapping(uint256 orderId => Order) private _orders;
    mapping(uint256 orderId => OrderStatus) private _status;
    mapping(uint256 orderId => RofrParty[]) private _parties;
    /// @dev 下标 + 1;0 表示没有认购资格
    mapping(uint256 orderId => mapping(bytes32 investorId => uint256)) private _partyIndex;
    mapping(uint256 orderId => uint256) private _responses;
    mapping(uint256 orderId => uint256) private _subscribers;
    mapping(bytes32 investorId => EnumerableSet.UintSet) private _activeOrders;
    mapping(bytes32 investorId => EnumerableSet.UintSet) private _activeSubscriptions;

    event TradingPaused(address indexed by);
    event TradingResumed(address indexed by);
    event OrderOpened(uint256 indexed orderId, uint256 remaining, uint64 expiresAt);

    error TradingIsPaused();

    constructor(
        address authority_,
        IIdentityRegistry registry_,
        IShareToken shareToken_,
        INavOracle oracle_,
        address settlement_,
        bool rofrEnabled,
        uint64 rofrNotice
    ) AccessManaged(authority_) {
        if (address(registry_) == address(0) || address(shareToken_) == address(0) || address(oracle_) == address(0)) {
            revert ZeroValue();
        }
        registry = registry_;
        shareToken = shareToken_;
        oracle = oracle_;
        _setSettlement(settlement_);
        _setRofrConfig(rofrEnabled, rofrNotice);
    }

    modifier whenTrading() {
        if (tradingPaused) revert TradingIsPaused();
        _;
    }

    // ---------------------------------------------------------------- 挂单与撤单

    function createOrder(uint256 amount, uint256 price, bytes32 designatedBuyer, uint64 openDuration, bool allOrNone)
        external
        nonReentrant
        whenTrading
        returns (uint256 orderId)
    {
        if (amount == 0) revert InvalidQuantity(amount);
        if (openDuration == 0 || openDuration > MAX_OPEN_DURATION) revert InvalidDuration(openDuration);
        bytes32 seller = registry.investorIdOf(msg.sender);
        if (designatedBuyer != bytes32(0) && designatedBuyer == seller) revert SelfTrade(seller);
        if (_activeOrders[seller].length() >= MAX_ACTIVE_ORDERS) revert TooManyActiveOrders(seller);

        oracle.sync(); // 先落库到期版本,使记录的版本号确定
        oracle.requirePriceInBand(price); // 第一次价格校验

        orderId = ++orderCount;
        uint64 rofrEndsAt = _rofrEnabled ? uint64(block.timestamp) + _rofrNotice : 0;
        uint64 expiresAt = (_rofrEnabled ? rofrEndsAt : uint64(block.timestamp)) + openDuration;
        _orders[orderId] = Order({
            seller: msg.sender,
            designatedBuyer: designatedBuyer,
            amount: amount,
            remaining: amount,
            price: price,
            priceVersion: oracle.currentVersion(),
            rofrEndsAt: rofrEndsAt,
            expiresAt: expiresAt,
            allOrNone: allOrNone,
            settlement: settlement
        });
        _status[orderId] = _rofrEnabled ? OrderStatus.Rofr : OrderStatus.Open;
        _activeOrders[seller].add(orderId);
        if (_rofrEnabled) _recordParties(orderId, seller);
        emit OrderCreated(orderId, msg.sender, designatedBuyer, amount, price, rofrEndsAt, expiresAt, allOrNone);

        shareToken.lockShares(_shareLock(orderId), msg.sender, amount); // 资格、冻结与可用余额在此校验
    }

    /// @notice 卖方任一未停用的钱包都可撤单;暂停期间也可撤
    function cancelOrder(uint256 orderId) external nonReentrant {
        OrderStatus status = _status[orderId];
        if (status != OrderStatus.Rofr && status != OrderStatus.Open) revert OrderNotActive(orderId, status);
        bytes32 seller = registry.investorIdOf(_orders[orderId].seller);
        if (registry.investorIdOf(msg.sender) != seller || !registry.canSend(msg.sender)) revert NotSeller(orderId);
        // 已到期或越界的挂单不受此限,撤销时退回全部认购款
        if (_subscribers[orderId] != 0 && orderStatus(orderId) == OrderStatus.Rofr) {
            revert RofrHasSubscriptions(orderId);
        }
        _close(orderId, OrderStatus.Cancelled);
    }

    function cancelAllOf(bytes32 investorId) external restricted nonReentrant {
        uint256[] memory subscriptions = _activeSubscriptions[investorId].values();
        for (uint256 i; i < subscriptions.length; ++i) {
            uint256 index = _partyIndex[subscriptions[i]][investorId] - 1;
            _cancelSubscription(subscriptions[i], _parties[subscriptions[i]][index]);
        }
        uint256[] memory orders = _activeOrders[investorId].values();
        for (uint256 i; i < orders.length; ++i) {
            _close(orders[i], OrderStatus.Cancelled);
        }
    }

    function closeInvalidOrders(uint256[] calldata orderIds) external nonReentrant {
        for (uint256 i; i < orderIds.length; ++i) {
            uint256 orderId = orderIds[i];
            OrderStatus stored = _status[orderId];
            if (stored != OrderStatus.Rofr && stored != OrderStatus.Open) revert OrderNotActive(orderId, stored);
            OrderStatus live = orderStatus(orderId);
            if (live == stored) revert OrderStillValid(orderId);
            _close(orderId, live);
        }
    }

    // ---------------------------------------------------------------- 成交

    function fillOrder(uint256 orderId, uint256 amount) external nonReentrant whenTrading {
        OrderStatus status = orderStatus(orderId); // 含到期与历史越界
        if (status == OrderStatus.Rofr) revert RofrActive(orderId);
        if (status != OrderStatus.Open) revert OrderNotActive(orderId, status);
        Order storage o = _orders[orderId];
        oracle.requirePriceInBand(o.price); // 第二次价格校验

        bytes32 buyer = registry.investorIdOf(msg.sender);
        bytes32 seller = registry.investorIdOf(o.seller);
        if (buyer == bytes32(0)) revert BuyerNotEligible(msg.sender);
        if (buyer == seller) revert SelfTrade(buyer);
        if (o.designatedBuyer != bytes32(0) && o.designatedBuyer != buyer) revert NotDesignatedBuyer(orderId);
        if (amount == 0 || amount > o.remaining) revert InvalidQuantity(amount);
        if (o.allOrNone && amount != o.remaining) revert PartialFillNotAllowed(orderId);

        uint256 payment = amount * o.price;
        o.remaining -= amount;
        if (o.remaining == 0) _finish(orderId, OrderStatus.Filled);
        emit OrderFilled(orderId, msg.sender, oracle.currentVersion(), amount, o.price, payment);

        ISettlement(o.settlement).pay(buyer, seller, payment, bytes32(orderId));
        shareToken.settleLocked(_shareLock(orderId), msg.sender, amount); // 白名单、冻结与 50 人名额在此校验
    }

    // ---------------------------------------------------------------- 优先认购

    /// @notice 每名老股东对每张挂单只能表态一次
    function subscribeRofr(uint256 orderId, uint256 amount) external nonReentrant whenTrading {
        OrderStatus status = orderStatus(orderId);
        Order storage o = _orders[orderId];
        if (status != OrderStatus.Rofr || block.timestamp >= o.rofrEndsAt) revert OrderNotActive(orderId, status);
        bytes32 investorId = registry.investorIdOf(msg.sender);
        uint256 index = _partyIndex[orderId][investorId];
        if (index == 0) revert NotRofrParty(orderId, msg.sender);
        if (!registry.canSend(msg.sender)) revert BuyerNotEligible(msg.sender);
        RofrParty storage party = _parties[orderId][index - 1];
        if (party.responded) revert AlreadyResponded(orderId, investorId);
        party.responded = true;
        ++_responses[orderId];

        if (amount == 0) {
            emit RofrDeclined(orderId, investorId);
            return;
        }
        if (amount > o.amount) revert InvalidQuantity(amount);
        if (!registry.canReceive(msg.sender) || shareToken.isInvestorFrozen(investorId)) {
            revert BuyerNotEligible(msg.sender);
        }
        if (_activeSubscriptions[investorId].length() >= MAX_ACTIVE_SUBSCRIPTIONS) {
            revert TooManyActiveOrders(investorId);
        }
        party.wallet = msg.sender;
        party.subscribed = amount;
        ++_subscribers[orderId];
        _activeSubscriptions[investorId].add(orderId);
        emit RofrSubscribed(orderId, investorId, msg.sender, amount);
        ISettlement(o.settlement).lockFunds(_fundsLock(orderId, investorId), investorId, amount * o.price);
    }

    /// @dev 分配时不再合格的认购者(冻结、资格失效、已无持仓、欠款)全额退款,不影响其他人
    function allocateRofr(uint256 orderId) external nonReentrant whenTrading {
        OrderStatus status = orderStatus(orderId);
        if (status != OrderStatus.Rofr) revert OrderNotActive(orderId, status);
        Order storage o = _orders[orderId];
        if (block.timestamp < o.rofrEndsAt) {
            if (_responses[orderId] < _parties[orderId].length) revert RofrNotEnded(orderId);
            // 全员表态,通知期提前结束;公开成交时长不变
            o.expiresAt = uint64(block.timestamp) + (o.expiresAt - o.rofrEndsAt);
            o.rofrEndsAt = uint64(block.timestamp);
        }

        uint256[] memory allocation = _allocation(orderId, o);
        uint256 total = _sum(allocation);
        if (total != 0) oracle.requirePriceInBand(o.price);

        o.remaining -= total;
        if (o.remaining == 0) {
            _finish(orderId, OrderStatus.Filled);
        } else {
            _status[orderId] = OrderStatus.Open;
            emit OrderOpened(orderId, o.remaining, o.expiresAt);
        }
        _settleAllocation(orderId, o, allocation);
    }

    function _settleAllocation(uint256 orderId, Order storage o, uint256[] memory allocation) private {
        bytes32 seller = registry.investorIdOf(o.seller);
        uint256 version = oracle.currentVersion();
        _subscribers[orderId] = 0;
        for (uint256 i; i < allocation.length; ++i) {
            RofrParty storage party = _parties[orderId][i];
            uint256 subscribed = party.subscribed;
            if (subscribed == 0) continue;
            uint256 amount = allocation[i];
            party.subscribed = amount; // 保留实际分配数量供查询
            _activeSubscriptions[party.investorId].remove(orderId);
            if (subscribed != amount) {
                ISettlement(o.settlement)
                    .releaseFunds(_fundsLock(orderId, party.investorId), (subscribed - amount) * o.price);
            }
            emit RofrAllocated(orderId, party.investorId, amount);
            if (amount == 0) continue;
            uint256 payment = amount * o.price;
            emit OrderFilled(orderId, party.wallet, version, amount, o.price, payment);
            ISettlement(o.settlement)
                .payLocked(_fundsLock(orderId, party.investorId), seller, payment, bytes32(orderId));
            shareToken.settleLocked(_shareLock(orderId), party.wallet, amount);
        }
    }

    /// @dev 说明书 T-12:不超额则全部满足;超额按通知期开始时的持仓比例逐轮向下取整,
    ///      每人不超过认购量,零头按持仓从多到少各给 1 枚,持仓相同时按股东编号从小到大
    function _allocation(uint256 orderId, Order storage o) private view returns (uint256[] memory result) {
        uint256 n = _parties[orderId].length;
        result = new uint256[](n);
        uint256[] memory want = new uint256[](n);
        uint256[] memory weight = new uint256[](n);
        bytes32[] memory ids = new bytes32[](n);
        uint256 demand;
        for (uint256 i; i < n; ++i) {
            RofrParty storage party = _parties[orderId][i];
            if (party.subscribed == 0 || !_isEligible(o, party)) continue;
            want[i] = party.subscribed;
            weight[i] = party.holding;
            ids[i] = party.investorId;
            demand += party.subscribed;
        }
        if (o.allOrNone && demand < o.amount) return result;
        if (demand <= o.amount) return want;

        uint256 left = o.amount;
        while (left != 0) {
            uint256 weightSum;
            for (uint256 i; i < n; ++i) {
                if (want[i] > result[i]) weightSum += weight[i];
            }
            uint256 given;
            for (uint256 i; i < n; ++i) {
                uint256 room = want[i] - result[i];
                if (room == 0) continue;
                uint256 share = left * weight[i] / weightSum;
                if (share > room) share = room;
                result[i] += share;
                given += share;
            }
            left -= given;
            if (given == 0) {
                _giveRemainder(result, want, weight, ids, left);
                left = 0;
            }
        }
    }

    /// @dev 走到这里时 left 小于仍有需求的人数,每人最多得 1 枚
    function _giveRemainder(
        uint256[] memory result,
        uint256[] memory want,
        uint256[] memory weight,
        bytes32[] memory ids,
        uint256 left
    ) private pure {
        bool[] memory served = new bool[](result.length);
        for (; left != 0; --left) {
            uint256 best = type(uint256).max;
            for (uint256 i; i < result.length; ++i) {
                if (served[i] || want[i] == result[i]) continue;
                if (
                    best == type(uint256).max || weight[i] > weight[best]
                        || (weight[i] == weight[best] && ids[i] < ids[best])
                ) best = i;
            }
            served[best] = true;
            ++result[best];
        }
    }

    function _isEligible(Order storage o, RofrParty storage party) private view returns (bool) {
        return registry.canReceive(party.wallet) && !shareToken.isInvestorFrozen(party.investorId)
            && shareToken.balanceOfInvestor(party.investorId) != 0
            && !ISettlement(o.settlement).isBlocked(party.investorId);
    }

    function _cancelSubscription(uint256 orderId, RofrParty storage party) private {
        Order storage o = _orders[orderId];
        uint256 amount = party.subscribed;
        party.subscribed = 0;
        --_subscribers[orderId];
        _activeSubscriptions[party.investorId].remove(orderId);
        ISettlement(o.settlement).releaseFunds(_fundsLock(orderId, party.investorId), amount * o.price);
    }

    function _recordParties(uint256 orderId, bytes32 seller) private {
        bytes32[] memory ids = shareToken.holders();
        for (uint256 i; i < ids.length; ++i) {
            if (ids[i] == seller) continue;
            _parties[orderId].push(RofrParty(ids[i], shareToken.balanceOfInvestor(ids[i]), address(0), 0, false));
            _partyIndex[orderId][ids[i]] = _parties[orderId].length;
        }
    }

    // ---------------------------------------------------------------- 治理

    function setRofrConfig(bool enabled, uint64 noticePeriod) external restricted {
        _setRofrConfig(enabled, noticePeriod);
    }

    function setSettlement(address newSettlement) external restricted {
        _setSettlement(newSettlement);
    }

    function pauseTrading() external restricted {
        tradingPaused = true;
        emit TradingPaused(msg.sender);
    }

    function resumeTrading() external restricted {
        tradingPaused = false;
        emit TradingResumed(msg.sender);
    }

    // ---------------------------------------------------------------- 查询

    function orderStatus(uint256 orderId) public view returns (OrderStatus) {
        OrderStatus status = _status[orderId];
        if (status != OrderStatus.Rofr && status != OrderStatus.Open) return status;
        Order storage o = _orders[orderId];
        if (!oracle.isPriceValidSince(o.price, o.priceVersion)) return OrderStatus.ExpiredOutOfBand;
        if (block.timestamp >= o.expiresAt) return OrderStatus.Expired;
        return status;
    }

    function getOrder(uint256 orderId) external view returns (Order memory) {
        return _orders[orderId];
    }

    function quotePayment(uint256 orderId, uint256 amount) external view returns (uint256) {
        return amount * _orders[orderId].price;
    }

    function activeOrdersOf(bytes32 investorId) external view returns (uint256[] memory) {
        return _activeOrders[investorId].values();
    }

    function rofrParties(uint256 orderId) external view returns (RofrParty[] memory) {
        return _parties[orderId];
    }

    function rofrResponseOf(uint256 orderId, bytes32 investorId)
        external
        view
        returns (bool responded, uint256 amount, address wallet)
    {
        uint256 index = _partyIndex[orderId][investorId];
        if (index == 0) return (false, 0, address(0));
        RofrParty storage party = _parties[orderId][index - 1];
        return (party.responded, party.subscribed, party.wallet);
    }

    function rofrConfig() external view returns (bool enabled, uint64 noticePeriod) {
        return (_rofrEnabled, _rofrNotice);
    }

    // ---------------------------------------------------------------- 内部

    /// @dev 写入终态,解锁未成交股份,退回全部未分配认购
    function _close(uint256 orderId, OrderStatus status) private {
        Order storage o = _orders[orderId];
        if (_subscribers[orderId] != 0) {
            for (uint256 i; i < _parties[orderId].length; ++i) {
                RofrParty storage party = _parties[orderId][i];
                if (party.subscribed != 0) _cancelSubscription(orderId, party);
            }
        }
        uint256 unlocked = o.remaining;
        o.remaining = 0;
        _status[orderId] = status;
        _activeOrders[registry.investorIdOf(o.seller)].remove(orderId);
        emit OrderClosed(orderId, status, unlocked);
        shareToken.unlockShares(_shareLock(orderId), unlocked);
    }

    function _finish(uint256 orderId, OrderStatus status) private {
        _status[orderId] = status;
        _activeOrders[registry.investorIdOf(_orders[orderId].seller)].remove(orderId);
        emit OrderClosed(orderId, status, 0);
    }

    function _shareLock(uint256 orderId) private view returns (bytes32) {
        return keccak256(abi.encode(address(this), orderId));
    }

    function _fundsLock(uint256 orderId, bytes32 investorId) private view returns (bytes32) {
        return keccak256(abi.encode(address(this), orderId, investorId));
    }

    function _sum(uint256[] memory values) private pure returns (uint256 total) {
        for (uint256 i; i < values.length; ++i) {
            total += values[i];
        }
    }

    function _setSettlement(address newSettlement) private {
        if (newSettlement == address(0)) revert ZeroValue();
        emit SettlementChanged(settlement, newSettlement);
        settlement = newSettlement;
    }

    function _setRofrConfig(bool enabled, uint64 noticePeriod) private {
        if (noticePeriod == 0 || noticePeriod > MAX_ROFR_NOTICE) revert InvalidDuration(noticePeriod);
        _rofrEnabled = enabled;
        _rofrNotice = noticePeriod;
        emit RofrConfigChanged(enabled, noticePeriod);
    }
}
