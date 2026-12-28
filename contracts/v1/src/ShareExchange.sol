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
///         3. 有效卖单的剩余数量 = 股权代币里对应的锁定数量
///         4. 有效买单的剩余数量 × 单价,加上由它产生、尚未交割的卖单金额 = 结算层里该买单锁定的资金
/// @dev 本合约不持有股份或资金。数量限制防止有人用大量小额挂单使冻结或换钱包超出区块 Gas 上限。
contract ShareExchange is IShareExchange, AccessManaged, ReentrancyGuard {
    using EnumerableSet for EnumerableSet.UintSet;

    uint64 public constant MAX_OPEN_DURATION = 30 days;
    uint64 public constant MAX_ROFR_NOTICE = 30 days;
    uint256 public constant MAX_ACTIVE_ORDERS = 20;
    uint256 public constant MAX_ACTIVE_SUBSCRIPTIONS = 50;
    /// @dev 响应买单的卖单在通知期结束后须在此期限内交割,超过即失效并退回双方
    uint64 public constant BID_SETTLE_WINDOW = 7 days;
    /// @dev 暂停交易期间,挂单和通知期的计时停止;每张挂单最多顺延这么久,之后照常到期,避免资金一直锁定
    uint64 public constant MAX_PAUSE_EXTENSION = 30 days;

    IIdentityRegistry public immutable registry;
    IShareToken public immutable shareToken;
    INavOracle public immutable oracle;

    address public settlement;
    bool public tradingPaused;
    uint64 private _pausedAt;
    uint64 private _pausedBefore; // 以往各次暂停的总时长
    bool private _rofrEnabled;
    uint64 private _rofrNotice;

    uint256 public orderCount;
    mapping(uint256 orderId => Order) private _orders;
    mapping(uint256 orderId => OrderStatus) private _status;
    mapping(uint256 orderId => RofrParty[]) private _parties;
    /// @dev 下标 + 1;0 表示没有认购资格
    mapping(uint256 orderId => mapping(bytes32 investorId => uint256)) private _partyIndex;
    /// @dev 起算挂单期限时的 _pausedBefore,与现值之差就是应顺延的时长
    mapping(uint256 orderId => uint64) private _pausedAtStart;
    mapping(uint256 orderId => uint256) private _responses;
    mapping(uint256 orderId => uint256) private _subscribers;
    mapping(bytes32 investorId => EnumerableSet.UintSet) private _activeOrders;
    mapping(bytes32 investorId => EnumerableSet.UintSet) private _activeSubscriptions;
    /// @notice 编号不大于此值的未结束买单已作废
    uint256 public voidedBidsUpTo;
    /// @dev 该股东作为买单挂单人时,编号不大于此值的待交割卖单不再卖给他(冻结、换钱包后不恢复)
    mapping(bytes32 investorId => uint256) private _purchasesVoidedUpTo;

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
        _checkNewOrder(seller, price); // 第一次价格校验
        Order memory o;
        o.designatedBuyer = designatedBuyer;
        (o.amount, o.price, o.allOrNone, o.settlement) = (amount, price, allOrNone, settlement);
        orderId = _openSale(o, seller, openDuration);
    }

    /// @notice 资金在挂单时全额锁定。优先购买在有股东响应时才开始
    function createBid(uint256 amount, uint256 price, uint64 openDuration, bool allOrNone)
        external
        nonReentrant
        whenTrading
        returns (uint256 orderId)
    {
        if (amount == 0 || amount > shareToken.totalSupply()) revert InvalidQuantity(amount);
        if (openDuration == 0 || openDuration > MAX_OPEN_DURATION) revert InvalidDuration(openDuration);
        bytes32 buyer = registry.investorIdOf(msg.sender);
        if (!registry.canSend(msg.sender) || !registry.canReceive(msg.sender) || shareToken.isInvestorFrozen(buyer)) {
            revert BuyerNotEligible(msg.sender);
        }
        _checkNewOrder(buyer, price); // 第一次价格校验

        orderId = ++orderCount;
        Order storage o = _orders[orderId];
        (o.maker, o.side, o.settlement) = (msg.sender, Side.Buy, settlement);
        (o.amount, o.remaining, o.price, o.allOrNone) = (amount, amount, price, allOrNone);
        o.priceVersion = oracle.currentVersion();
        o.expiresAt = uint64(block.timestamp) + openDuration;
        _pausedAtStart[orderId] = _pausedBefore;
        _status[orderId] = OrderStatus.Open;
        _activeOrders[buyer].add(orderId);
        emit BidCreated(orderId, msg.sender, amount, price, o.expiresAt, allOrNone);

        ISettlement(o.settlement).lockFunds(_fundsLock(orderId, buyer), buyer, amount * price); // 可用余额与欠款在此校验
    }

    /// @notice 挂单人任一未停用的钱包都可撤单;暂停期间也可撤
    function cancelOrder(uint256 orderId) external nonReentrant {
        OrderStatus status = _status[orderId];
        if (status != OrderStatus.Rofr && status != OrderStatus.Open) revert OrderNotActive(orderId, status);
        bytes32 maker = registry.investorIdOf(_orders[orderId].maker);
        if (registry.investorIdOf(msg.sender) != maker || !registry.canSend(msg.sender)) revert NotSeller(orderId);
        // 已到期或越界的挂单不受此限,撤销时退回全部认购款
        if (orderStatus(orderId) == OrderStatus.Rofr) {
            if (_orders[orderId].bidId != 0) revert SaleCommitted(orderId); // 买方资金已为这笔交易锁定
            if (_subscribers[orderId] != 0) revert RofrHasSubscriptions(orderId);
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
        // 他的买单已有股东响应的部分,只作标记:其他股东的优先认购照常分配,剩余在分配时退回双方
        _purchasesVoidedUpTo[investorId] = orderCount;
    }

    function voidOpenBids() external restricted {
        voidedBidsUpTo = orderCount;
        emit OpenBidsVoided(orderCount);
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
        if (o.side != Side.Sell) revert WrongSide(orderId);
        oracle.requirePriceInBand(o.price); // 第二次价格校验

        bytes32 buyer = registry.investorIdOf(msg.sender);
        bytes32 seller = registry.investorIdOf(o.maker);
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

    function sellToBid(uint256 bidId, uint256 amount) external nonReentrant whenTrading returns (uint256 saleId) {
        OrderStatus status = orderStatus(bidId); // 含到期、历史越界与作废
        if (status != OrderStatus.Open) revert OrderNotActive(bidId, status);
        Order storage bid = _orders[bidId];
        if (bid.side != Side.Buy) revert WrongSide(bidId);
        bytes32 seller = registry.investorIdOf(msg.sender);
        bytes32 buyer = registry.investorIdOf(bid.maker);
        if (seller == buyer) revert SelfTrade(seller);
        if (amount == 0 || amount > bid.remaining) revert InvalidQuantity(amount);
        if (bid.allOrNone && amount != bid.remaining) revert PartialFillNotAllowed(bidId);
        _checkNewOrder(seller, bid.price); // 第二次价格校验
        if (ISettlement(bid.settlement).isBlocked(buyer)) revert BuyerNotEligible(bid.maker);

        bid.remaining -= amount;
        if (bid.remaining == 0) _finish(bidId, OrderStatus.Filled);
        Order memory o;
        (o.designatedBuyer, o.bidId, o.settlement) = (buyer, bidId, bid.settlement);
        (o.amount, o.price, o.allOrNone) = (amount, bid.price, bid.allOrNone);
        emit BidAccepted(bidId, orderCount + 1, msg.sender, amount);
        saleId = _openSale(o, seller, BID_SETTLE_WINDOW);

        // 买方资格、冻结与 50 人名额:先查一次,不让注定不能交割的股份白白锁定
        IShareToken.TransferCode code = shareToken.checkSettlement(_shareLock(saleId), bid.maker, amount);
        if (code != IShareToken.TransferCode.Ok) {
            revert IShareToken.TransferRejected(code, msg.sender, bid.maker, amount);
        }
        if (_status[saleId] == OrderStatus.Open) _deliverToBidder(saleId, _orders[saleId]);
    }

    /// @dev 把响应买单的卖单剩余部分卖给买方。买方已不合格或名额已满时退回双方,不影响已分配的优先认购
    function _deliverToBidder(uint256 saleId, Order storage o) private {
        uint256 amount = o.remaining;
        if (amount == 0) return _finish(saleId, OrderStatus.Filled);
        bytes32 buyer = o.designatedBuyer;
        address wallet = _orders[o.bidId].maker;
        if (!_canBidderBuy(saleId, o, amount)) return _close(saleId, OrderStatus.Cancelled);

        uint256 payment = amount * o.price;
        o.remaining = 0;
        _finish(saleId, OrderStatus.Filled);
        emit OrderFilled(saleId, wallet, oracle.currentVersion(), amount, o.price, payment);
        ISettlement(o.settlement)
            .payLocked(_fundsLock(o.bidId, buyer), registry.investorIdOf(o.maker), payment, bytes32(saleId));
        shareToken.settleLocked(_shareLock(saleId), wallet, amount); // 白名单、冻结与 50 人名额在此校验
    }

    /// @dev 代币暂停时返回 true,由 settleLocked 回滚,恢复后可重试
    function _canBidderBuy(uint256 saleId, Order storage o, uint256 amount) private view returns (bool) {
        bytes32 buyer = o.designatedBuyer;
        if (saleId <= _purchasesVoidedUpTo[buyer] || ISettlement(o.settlement).isBlocked(buyer)) return false;
        IShareToken.TransferCode code =
            shareToken.checkSettlement(_shareLock(saleId), _orders[o.bidId].maker, amount);
        return code == IShareToken.TransferCode.Ok || code == IShareToken.TransferCode.Paused;
    }

    // ---------------------------------------------------------------- 优先认购

    /// @notice 每名老股东对每张挂单只能表态一次
    function subscribeRofr(uint256 orderId, uint256 amount) external nonReentrant whenTrading {
        OrderStatus status = orderStatus(orderId);
        Order storage o = _orders[orderId];
        if (status != OrderStatus.Rofr || block.timestamp >= o.rofrEndsAt + _extension(orderId)) {
            revert OrderNotActive(orderId, status);
        }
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
        if (block.timestamp < o.rofrEndsAt + _extension(orderId)) {
            if (_responses[orderId] < _parties[orderId].length) revert RofrNotEnded(orderId);
            // 全员表态,通知期提前结束;公开成交时长不变
            o.expiresAt = uint64(block.timestamp) + (o.expiresAt - o.rofrEndsAt);
            o.rofrEndsAt = uint64(block.timestamp);
            _pausedAtStart[orderId] = _pausedBefore; // 期限已按现在重算
        }

        uint256[] memory allocation = _allocation(orderId, o);
        uint256 total = _sum(allocation);
        if (total != 0) oracle.requirePriceInBand(o.price);

        o.remaining -= total;
        if (o.bidId != 0) {
            oracle.requirePriceInBand(o.price); // 剩余部分在同一笔交易里卖给买方,没有人认购时也要校验
            // 被优先认购的部分不再卖给买方,资金随即解冻
            if (total != 0) {
                ISettlement(o.settlement).releaseFunds(_fundsLock(o.bidId, o.designatedBuyer), total * o.price);
            }
            _settleAllocation(orderId, o, allocation);
            _deliverToBidder(orderId, o);
            return;
        }
        if (o.remaining == 0) {
            _finish(orderId, OrderStatus.Filled);
        } else {
            _status[orderId] = OrderStatus.Open;
            emit OrderOpened(orderId, o.remaining, o.expiresAt);
        }
        _settleAllocation(orderId, o, allocation);
    }

    function _settleAllocation(uint256 orderId, Order storage o, uint256[] memory allocation) private {
        bytes32 seller = registry.investorIdOf(o.maker);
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
    ///      每人不超过认购量,零头按持仓从多到少各给 1 枚,持仓相同时按股东编号从小到大。
    ///      买单的挂单人也是老股东时,视为认购全部数量参与分配,结果不含他的部分,由 _deliverToBidder 一并交割
    function _allocation(uint256 orderId, Order storage o) private view returns (uint256[] memory result) {
        uint256 n = _parties[orderId].length;
        result = new uint256[](n);
        uint256[] memory want = new uint256[](n);
        uint256[] memory weight = new uint256[](n);
        bytes32[] memory ids = new bytes32[](n);
        uint256 demand;
        uint256 bidder = type(uint256).max;
        for (uint256 i; i < n; ++i) {
            RofrParty storage party = _parties[orderId][i];
            uint256 wanted = party.subscribed;
            if (o.bidId != 0 && party.investorId == o.designatedBuyer) {
                // 须全部成交的买单不与他人分割:其他股东合起来买下全部,否则全部归买方
                if (o.allOrNone || orderId <= _purchasesVoidedUpTo[party.investorId]) continue;
                (wanted, bidder) = (o.amount, i);
            }
            if (wanted == 0 || !_isEligible(o, party)) continue;
            want[i] = wanted;
            weight[i] = party.holding;
            ids[i] = party.investorId;
            demand += wanted;
        }
        if (o.allOrNone && demand < o.amount) return result;
        if (demand <= o.amount) result = want;
        else _proRata(result, want, weight, ids, o.amount);
        if (bidder != type(uint256).max) result[bidder] = 0;
    }

    function _proRata(
        uint256[] memory result,
        uint256[] memory want,
        uint256[] memory weight,
        bytes32[] memory ids,
        uint256 left
    ) private pure {
        uint256 n = result.length;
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
        bytes32 bidder = _orders[orderId].bidId == 0 ? bytes32(0) : _orders[orderId].designatedBuyer;
        for (uint256 i; i < ids.length; ++i) {
            if (ids[i] == seller) continue;
            _parties[orderId].push(RofrParty(ids[i], shareToken.balanceOfInvestor(ids[i]), address(0), 0, false));
            _partyIndex[orderId][ids[i]] = _parties[orderId].length;
            if (ids[i] == bidder) {
                RofrParty storage party = _parties[orderId][_parties[orderId].length - 1];
                (party.wallet, party.responded) = (_orders[_orders[orderId].bidId].maker, true);
                ++_responses[orderId];
            }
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
        if (!tradingPaused) _pausedAt = uint64(block.timestamp);
        tradingPaused = true;
        emit TradingPaused(msg.sender);
    }

    function resumeTrading() external restricted {
        if (tradingPaused) _pausedBefore += uint64(block.timestamp) - _pausedAt;
        tradingPaused = false;
        emit TradingResumed(msg.sender);
    }

    // ---------------------------------------------------------------- 查询

    function orderStatus(uint256 orderId) public view returns (OrderStatus) {
        OrderStatus status = _status[orderId];
        if (status != OrderStatus.Rofr && status != OrderStatus.Open) return status;
        Order storage o = _orders[orderId];
        if (o.side == Side.Buy && orderId <= voidedBidsUpTo) return OrderStatus.Cancelled;
        if (!oracle.isPriceValidSince(o.price, o.priceVersion)) return OrderStatus.ExpiredOutOfBand;
        if (block.timestamp >= o.expiresAt + _extension(orderId)) return OrderStatus.Expired;
        return status;
    }

    function getOrder(uint256 orderId) external view returns (Order memory o) {
        o = _orders[orderId];
        uint64 extension = _extension(orderId);
        if (o.rofrEndsAt != 0) o.rofrEndsAt += extension;
        o.expiresAt += extension;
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

    function _checkNewOrder(bytes32 maker, uint256 price) private {
        if (_activeOrders[maker].length() >= MAX_ACTIVE_ORDERS) revert TooManyActiveOrders(maker);
        oracle.sync(); // 先落库到期版本,使记录的版本号确定
        oracle.requirePriceInBand(price);
    }

    function _extension(uint256 orderId) private view returns (uint64 extension) {
        OrderStatus status = _status[orderId];
        if (status != OrderStatus.Rofr && status != OrderStatus.Open) return 0; // 已结束或不存在的不再变化
        extension = _pausedBefore - _pausedAtStart[orderId];
        if (tradingPaused) extension += uint64(block.timestamp) - _pausedAt;
        if (extension > MAX_PAUSE_EXTENSION) extension = MAX_PAUSE_EXTENSION;
    }

    /// @dev 登记卖单并锁定股份。调用前须先 _checkNewOrder;o 只需填买卖双方约定的内容
    function _openSale(Order memory o, bytes32 seller, uint64 openDuration) private returns (uint256 orderId) {
        orderId = ++orderCount;
        o.maker = msg.sender;
        o.remaining = o.amount;
        o.priceVersion = oracle.currentVersion();
        o.rofrEndsAt = _rofrEnabled ? uint64(block.timestamp) + _rofrNotice : 0;
        o.expiresAt = (_rofrEnabled ? o.rofrEndsAt : uint64(block.timestamp)) + openDuration;
        _orders[orderId] = o;
        _pausedAtStart[orderId] = _pausedBefore;
        _status[orderId] = _rofrEnabled ? OrderStatus.Rofr : OrderStatus.Open;
        _activeOrders[seller].add(orderId);
        if (_rofrEnabled) _recordParties(orderId, seller);
        emit OrderCreated(
            orderId, msg.sender, o.designatedBuyer, o.amount, o.price, o.rofrEndsAt, o.expiresAt, o.allOrNone
        );

        shareToken.lockShares(_shareLock(orderId), msg.sender, o.amount); // 资格、冻结与可用余额在此校验
    }

    /// @dev 写入终态,解锁未成交的股份或资金,退回全部未分配认购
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
        bytes32 maker = registry.investorIdOf(o.maker);
        _activeOrders[maker].remove(orderId);
        emit OrderClosed(orderId, status, unlocked);
        if (o.side == Side.Buy) {
            ISettlement(o.settlement).releaseFunds(_fundsLock(orderId, maker), unlocked * o.price);
            return;
        }
        if (o.bidId != 0) {
            ISettlement(o.settlement).releaseFunds(_fundsLock(o.bidId, o.designatedBuyer), unlocked * o.price);
        }
        shareToken.unlockShares(_shareLock(orderId), unlocked);
    }

    function _finish(uint256 orderId, OrderStatus status) private {
        _status[orderId] = status;
        _activeOrders[registry.investorIdOf(_orders[orderId].maker)].remove(orderId);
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
