// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.24;

/// @title 公司行为:增资、回购、减资、拆股
/// @notice 全部由 GOVERNANCE 执行并附决议哈希。每次都在同一笔交易内更新股本并重算 NAV。
interface ICorporateActions {
    event CapitalIncreased(bytes32 indexed resolutionHash, uint256 shares, uint256 proceeds);
    event SharesBoughtBack(bytes32 indexed resolutionHash, address indexed wallet, uint256 shares, uint256 price);
    event CapitalReduced(bytes32 indexed resolutionHash, uint256 shares, uint256 paidOut);
    event StockSplit(bytes32 indexed resolutionHash, uint256 factor);

    error LengthMismatch();
    error InvalidSupply();
    error WouldZeroHolder(address wallet);
    error InvalidConsent();
    error ConsentAlreadyUsed(bytes32 digest);
    error SellerNotEligible(address wallet);
    error NotProportional(bytes32 investorId, uint256 cancelled);
    error ZeroValue();

    /// @notice 认购款须已在各认购人的结算账户内;发行与收款同一笔完成
    /// @param subscriberConsents 与 wallets 逐一对应,各认购人对(股数、价格、决议)的 EIP-712 签名。没有本人签名不能扣款
    function issueForCash(
        address[] calldata wallets,
        uint256[] calldata amounts,
        uint256 price,
        bytes32 resolutionHash,
        bytes[] calldata subscriberConsents
    ) external;
    /// @notice 付款与注销同一笔完成,公司不持有库存股。NAV 有效时受区间约束,过期时按决议价
    /// @param sellerConsent 卖方对(股数、价格、决议)的 EIP-712 签名
    function buyback(
        address wallet,
        uint256 amount,
        uint256 price,
        bytes32 resolutionHash,
        bytes calldata sellerConsent
    ) external;
    /// @notice 等比减资。各钱包注销数由链下按 G-04 算出,合约复核合计与比例误差
    function reduceCapital(
        address[] calldata wallets,
        uint256[] calldata amounts,
        uint256 paidPerShare,
        bytes32 resolutionHash
    ) external;
    /// @notice 执行时自动撤销所有挂单(减资同样)
    function split(uint256 factor, bytes32 resolutionHash) external;
    /// @notice 增资时认购人需要签名的 EIP-712 摘要
    function subscriptionDigest(address wallet, uint256 amount, uint256 price, bytes32 resolutionHash)
        external
        view
        returns (bytes32);
    /// @notice 回购时卖方需要签名的 EIP-712 摘要
    function buybackDigest(address wallet, uint256 amount, uint256 price, bytes32 resolutionHash)
        external
        view
        returns (bytes32);
}
