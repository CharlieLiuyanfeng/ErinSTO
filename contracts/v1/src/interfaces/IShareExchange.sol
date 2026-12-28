// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.24;

/// @title 内部挂单、优先认购与 DvP 结算
interface IShareExchange {
    /// @dev Rofr、Open 为有效状态,其余为终态
    enum OrderStatus {
        None,
        Rofr,
        Open,
        Filled,
        Cancelled,
        Expired,
        ExpiredOutOfBand
    }

    enum Side {
        Sell,
        Buy
    }

    struct Order {
        address maker; // 挂单人:卖单为卖方钱包,买单为买方钱包
        bytes32 designatedBuyer; // investorId;0 表示公开。响应买单产生的卖单固定为买单的挂单人
        uint256 amount;
        uint256 remaining;
        uint256 price; // 分/枚
        uint256 priceVersion; // 创建时的 INavOracle 版本
        uint64 rofrEndsAt; // 未启用时为 0。getOrder 返回时已计入暂停顺延
        uint64 expiresAt; // 同上
        bool allOrNone;
        address settlement; // 创建时固定,之后换结算层不影响旧单
        Side side;
        uint256 bidId; // 响应买单产生的卖单记录对应的买单编号,其余为 0
    }

    /// @dev 通知期开始时除卖方外的在册股东
    struct RofrParty {
        bytes32 investorId;
        uint256 holding; // 通知期开始时的持仓
        address wallet; // 认购时使用的钱包
        uint256 subscribed;
        bool responded;
    }

    event OrderCreated(
        uint256 indexed orderId,
        address indexed seller,
        bytes32 indexed designatedBuyer,
        uint256 amount,
        uint256 price,
        uint64 rofrEndsAt,
        uint64 expiresAt,
        bool allOrNone
    );
    /// @notice 新买单。响应买单时另发 OrderCreated(新卖单)和 BidAccepted
    event BidCreated(
        uint256 indexed orderId, address indexed buyer, uint256 amount, uint256 price, uint64 expiresAt, bool allOrNone
    );
    event BidAccepted(uint256 indexed bidId, uint256 indexed saleId, address indexed seller, uint256 amount);
    /// @notice 编号不大于 upTo 的未结束买单全部作废
    event OpenBidsVoided(uint256 indexed upTo);
    event OrderFilled(
        uint256 indexed orderId,
        address indexed buyer,
        uint256 indexed priceVersion,
        uint256 amount,
        uint256 price,
        uint256 payment
    );
    /// @param unlockedAmount 解锁的数量。卖单解锁股份;买单解冻的资金为该数量 × 单价
    event OrderClosed(uint256 indexed orderId, OrderStatus status, uint256 unlockedAmount);
    event RofrSubscribed(uint256 indexed orderId, bytes32 indexed investorId, address indexed wallet, uint256 amount);
    event RofrDeclined(uint256 indexed orderId, bytes32 indexed investorId);
    event RofrAllocated(uint256 indexed orderId, bytes32 indexed investorId, uint256 amount);
    event RofrConfigChanged(bool enabled, uint64 noticePeriod);
    event SettlementChanged(address indexed oldSettlement, address indexed newSettlement);

    error OrderNotActive(uint256 orderId, OrderStatus status);
    error OrderStillValid(uint256 orderId);
    error RofrActive(uint256 orderId);
    error RofrHasSubscriptions(uint256 orderId);
    error NotDesignatedBuyer(uint256 orderId);
    error SelfTrade(bytes32 investorId);
    error PartialFillNotAllowed(uint256 orderId);
    error InvalidQuantity(uint256 amount);
    error InvalidDuration(uint64 duration);
    error NotSeller(uint256 orderId);
    error WrongSide(uint256 orderId);
    error SaleCommitted(uint256 orderId);
    error NotRofrParty(uint256 orderId, address wallet);
    error AlreadyResponded(uint256 orderId, bytes32 investorId);
    error RofrNotEnded(uint256 orderId);
    error TooManyActiveOrders(bytes32 investorId);
    error BuyerNotEligible(address wallet);
    error ZeroValue();

    /// @param openDuration 公开成交时长(秒),最长 30 天;启用优先购买时从通知期结束起算
    function createOrder(uint256 amount, uint256 price, bytes32 designatedBuyer, uint64 openDuration, bool allOrNone)
        external
        returns (uint256 orderId);
    /// @notice 挂买单,同时锁定 amount * price 的资金。有效期最长 30 天
    function createBid(uint256 amount, uint256 price, uint64 openDuration, bool allOrNone)
        external
        returns (uint256 orderId);
    /// @notice 股东响应买单,产生一张指定卖给该买方的卖单并锁定股份。
    ///         未启用优先购买时立即交割;启用时先走通知期,由 allocateRofr 把其他股东未认购的部分卖给买方
    function sellToBid(uint256 bidId, uint256 amount) external returns (uint256 saleId);
    /// @notice 挂单人撤单;通知期内已有人认购,或卖单由响应买单产生时不可撤
    function cancelOrder(uint256 orderId) external;
    /// @dev CASE_EXECUTOR 或 CORPORATE_ACTIONS。冻结、限制卖出或换钱包前撤销某人的全部挂单和认购,退回锁定
    function cancelAllOf(bytes32 investorId) external;
    /// @dev ORDER_CANCELLER。拆股、减资时作废全部未结束的买单,不逐笔处理,资金由 closeInvalidOrders 解冻
    function voidOpenBids() external;
    /// @notice 买入卖单,允许部分成交(挂单设为 allOrNone 时除外)。付款、过户、名额和挂单更新在同一笔交易内完成
    function fillOrder(uint256 orderId, uint256 amount) external;

    /// @notice 老股东认购,同时锁定足额资金;amount 为 0 表示放弃
    function subscribeRofr(uint256 orderId, uint256 amount) external;
    /// @notice 通知期结束或全员表态后,任何人可调用;按通知期开始时的持仓比例分配(T-12)
    function allocateRofr(uint256 orderId) external;
    /// @notice 任何人可调用。把到期或曾越界的挂单写入终态并解锁;仍有效的会 revert
    /// @dev 成交失败会回滚全部状态,不能顺带写入终态,因此需要独立入口
    function closeInvalidOrders(uint256[] calldata orderIds) external;

    /// @dev GOVERNANCE。只影响新挂单
    function setRofrConfig(bool enabled, uint64 noticePeriod) external;
    /// @dev GOVERNANCE。只影响新挂单
    function setSettlement(address newSettlement) external;
    /// @dev COMPLIANCE 或 GOVERNANCE 可暂停;仅 GOVERNANCE 可恢复。暂停期间仍可撤单,
    ///      未结束挂单的通知期和有效期停止计时(每张最多顺延 30 天),优先认购不会因暂停而落空
    function pauseTrading() external;
    function resumeTrading() external;

    /// @notice 实时状态,已计入时间与历史价格版本;即使尚未落库也显示为失效
    function orderStatus(uint256 orderId) external view returns (OrderStatus);
    function getOrder(uint256 orderId) external view returns (Order memory);
    function activeOrdersOf(bytes32 investorId) external view returns (uint256[] memory);
    function rofrParties(uint256 orderId) external view returns (RofrParty[] memory);
    /// @notice 编号从 1 开始连续递增
    function orderCount() external view returns (uint256);
    /// @notice 当前的优先购买设置
    function rofrConfig() external view returns (bool enabled, uint64 noticePeriod);
    /// @notice 某股东对某挂单的表态;responded 为 true 且 amount 为 0 表示已放弃,
    ///         或者他就是买单的挂单人(自动参与分配,不用另外表态)
    function rofrResponseOf(uint256 orderId, bytes32 investorId)
        external
        view
        returns (bool responded, uint256 amount, address wallet);
    function settlement() external view returns (address);
    function tradingPaused() external view returns (bool);
    /// @notice amount * price,没有舍入
    function quotePayment(uint256 orderId, uint256 amount) external view returns (uint256);
}
