// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.24;

import {AccessControl} from "@openzeppelin/contracts/access/AccessControl.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {EquityToken} from "./EquityToken.sol";
import {NavOracle} from "./NavOracle.sol";

/// @title 内部挂单与券款对付结算(原型,未经审计)
/// @notice 不变量:挂单和成交时价格都在当时的 NAV ±X% 区间内;股份和资金在同一笔交易内交割,否则整体回滚。
/// @dev 本合约不持有任何资产:股份锁在卖方地址,资金由买方直接付给卖方。
contract ShareMarket is AccessControl, Pausable, ReentrancyGuard {
    using SafeERC20 for IERC20;

    enum Status {
        None,
        Open,
        Filled,
        Cancelled,
        Expired,
        ExpiredOutOfBand
    }

    struct Order {
        address seller;
        uint64 expiry;
        Status status;
        address designatedBuyer; // 0 表示公开挂单
        uint256 remaining;
        uint256 price; // 每股价格,结算资产最小单位
        uint256 priceVersion; // 创建时的价格版本
    }

    bytes32 public constant COMPLIANCE_AGENT_ROLE = keccak256("COMPLIANCE_AGENT_ROLE");

    /// @notice 挂单最长有效期(规则说明书假设 A-07)
    uint256 public constant MAX_ORDER_TTL = 30 days;

    EquityToken public immutable equity;
    NavOracle public immutable oracle;
    IERC20 public immutable paymentToken;

    Order[] private _orders;

    event OrderCreated(
        uint256 indexed id,
        address indexed seller,
        address indexed designatedBuyer,
        uint256 amount,
        uint256 price,
        uint64 expiry,
        uint256 priceVersion
    );
    event OrderClosed(uint256 indexed id, Status indexed status, address indexed operator, uint256 unlocked);
    event Trade(
        uint256 indexed id,
        address indexed seller,
        address indexed buyer,
        uint256 amount,
        uint256 price,
        uint256 priceVersion
    );

    error ZeroValue();
    error InvalidExpiry();
    error OrderNotOpen(uint256 id);
    error OrderExpired(uint256 id);
    error OrderOutOfBand(uint256 id);
    error NotSeller();
    error NotDesignatedBuyer();
    error SelfTrade();
    error AmountExceedsRemaining(uint256 requested, uint256 remaining);
    error PaymentMismatch(uint256 expected, uint256 received);

    constructor(EquityToken equity_, NavOracle oracle_, IERC20 paymentToken_, address governance, address compliance) {
        if (address(equity_) == address(0) || address(oracle_) == address(0)) revert ZeroValue();
        if (address(paymentToken_) == address(0) || governance == address(0) || compliance == address(0)) {
            revert ZeroValue();
        }
        equity = equity_;
        oracle = oracle_;
        paymentToken = paymentToken_;
        _grantRole(DEFAULT_ADMIN_ROLE, governance);
        _grantRole(COMPLIANCE_AGENT_ROLE, compliance);
    }

    function createOrder(uint256 amount, uint256 price, uint64 expiry, address designatedBuyer)
        external
        nonReentrant
        whenNotPaused
        returns (uint256 id)
    {
        if (amount == 0) revert ZeroValue();
        if (expiry <= block.timestamp || expiry > block.timestamp + MAX_ORDER_TTL) revert InvalidExpiry();
        if (designatedBuyer != address(0) && _sameInvestor(msg.sender, designatedBuyer)) revert SelfTrade();
        uint256 version = oracle.checkPrice(price); // 第一次价格校验

        id = _orders.length;
        _orders.push(Order(msg.sender, expiry, Status.Open, designatedBuyer, amount, price, version));
        equity.lockShares(msg.sender, amount);
        emit OrderCreated(id, msg.sender, designatedBuyer, amount, price, expiry, version);
    }

    /// @notice 买方承接挂单,可以部分成交
    function fillOrder(uint256 id, uint256 amount) external nonReentrant whenNotPaused {
        Order storage o = _openOrder(id);
        if (block.timestamp >= o.expiry) revert OrderExpired(id);
        if (amount == 0) revert ZeroValue();
        if (amount > o.remaining) revert AmountExceedsRemaining(amount, o.remaining);
        address seller = o.seller;
        if (_sameInvestor(msg.sender, seller)) revert SelfTrade();
        if (o.designatedBuyer != address(0) && o.designatedBuyer != msg.sender) revert NotDesignatedBuyer();
        uint256 price = o.price;
        // 第二次价格校验:挂单以来的每个价格版本都不能越界,且当前 NAV 可用
        if (oracle.wasOutOfBand(price, o.priceVersion)) revert OrderOutOfBand(id);
        uint256 version = oracle.checkPrice(price);

        o.remaining -= amount;
        if (o.remaining == 0) {
            o.status = Status.Filled;
            emit OrderClosed(id, Status.Filled, msg.sender, 0);
        }
        emit Trade(id, seller, msg.sender, amount, price, version);

        equity.settleShares(seller, msg.sender, amount); // 白名单、冻结、50 人名额在此校验

        uint256 cost = amount * price;
        uint256 before = paymentToken.balanceOf(seller);
        paymentToken.safeTransferFrom(msg.sender, seller, cost);
        uint256 received = paymentToken.balanceOf(seller) - before;
        if (received != cost) revert PaymentMismatch(cost, received);
    }

    /// @notice 卖方随时可撤单;合规官可代撤(账户恢复前需要)
    function cancelOrder(uint256 id) external nonReentrant {
        Order storage o = _openOrder(id);
        if (msg.sender != o.seller && !hasRole(COMPLIANCE_AGENT_ROLE, msg.sender)) revert NotSeller();
        _close(id, o, Status.Cancelled);
    }

    /// @notice 把到期或越界的挂单置为失效并解锁股份。任何人可调用,后台应在 NAV 或 X% 变化后批量调用。
    /// @dev 链上合约不能自己触发,所以"自动失效"由后台服务完成;在此之前 fillOrder 也会拒绝成交。
    function expireOrders(uint256[] calldata ids) external nonReentrant returns (uint256 closed) {
        for (uint256 i; i < ids.length; ++i) {
            Status s = effectiveStatus(ids[i]);
            if (s != Status.Expired && s != Status.ExpiredOutOfBand) continue;
            Order storage o = _orders[ids[i]];
            if (o.status != Status.Open) continue;
            _close(ids[i], o, s);
            ++closed;
        }
    }

    /// @notice 考虑到期时间和挂单以来的价格版本后的实际状态。越界过一次就永久失效,NAV 回落也不恢复。
    function effectiveStatus(uint256 id) public view returns (Status) {
        Order storage o = _orders[id];
        if (o.status != Status.Open) return o.status;
        if (block.timestamp >= o.expiry) return Status.Expired;
        return oracle.wasOutOfBand(o.price, o.priceVersion) ? Status.ExpiredOutOfBand : Status.Open;
    }

    function order(uint256 id) external view returns (Order memory) {
        return _orders[id];
    }

    function orderCount() external view returns (uint256) {
        return _orders.length;
    }

    // ---------------------------------------------------------------- 暂停

    /// @notice 合规官或治理可暂停挂单和成交,撤单与失效标记不受影响
    function pause() external {
        if (!hasRole(COMPLIANCE_AGENT_ROLE, msg.sender)) _checkRole(DEFAULT_ADMIN_ROLE);
        _pause();
    }

    /// @notice 只有治理可恢复
    function unpause() external onlyRole(DEFAULT_ADMIN_ROLE) {
        _unpause();
    }

    // ---------------------------------------------------------------- 内部

    function _sameInvestor(address a, address b) private view returns (bool) {
        if (a == b) return true;
        bytes32 investor = equity.registry().investorOf(a);
        return investor != bytes32(0) && investor == equity.registry().investorOf(b);
    }

    function _openOrder(uint256 id) private view returns (Order storage o) {
        if (id >= _orders.length || _orders[id].status != Status.Open) revert OrderNotOpen(id);
        o = _orders[id];
    }

    function _close(uint256 id, Order storage o, Status status) private {
        uint256 unlocked = o.remaining;
        o.status = status;
        o.remaining = 0;
        equity.unlockShares(o.seller, unlocked);
        emit OrderClosed(id, status, msg.sender, unlocked);
    }
}
