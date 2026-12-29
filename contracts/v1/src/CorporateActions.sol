// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.24;

import {AccessManaged} from "@openzeppelin/contracts/access/manager/AccessManaged.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {SignatureChecker} from "@openzeppelin/contracts/utils/cryptography/SignatureChecker.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {ICorporateActions} from "./interfaces/ICorporateActions.sol";
import {IIdentityRegistry} from "./interfaces/IIdentityRegistry.sol";
import {INavOracle} from "./interfaces/INavOracle.sol";
import {ISettlement} from "./interfaces/ISettlement.sol";
import {IShareholderMeeting} from "./interfaces/IShareholderMeeting.sol";
import {IShareExchange} from "./interfaces/IShareExchange.sol";
import {IShareToken} from "./interfaces/IShareToken.sol";

/// @title 公司行为(不可升级,未经审计)
/// @notice 每次都在同一笔交易内完成付款、股本变化和 NAV 重算。
///         每次都须消费一份已通过的股东会决议,对象、数量和价格与表决内容一致,否则整笔回滚。
/// @dev resolutionId 由 ShareholderMeeting 生成。
///      顺序固定:先 oracle.sync(用旧股本落库到期版本),再改股本,最后 applyAdjustment。
contract CorporateActions is ICorporateActions, AccessManaged, EIP712, ReentrancyGuard {
    bytes32 private constant BUYBACK_TYPEHASH =
        keccak256("Buyback(address wallet,uint256 amount,uint256 price,bytes32 resolutionId)");

    bytes32 private constant SUBSCRIPTION_TYPEHASH =
        keccak256("Subscription(address wallet,uint256 amount,uint256 price,bytes32 resolutionId)");

    IIdentityRegistry public immutable registry;
    IShareToken public immutable shareToken;
    INavOracle public immutable oracle;
    ISettlement public immutable settlement;
    IShareExchange public immutable exchange;
    IShareholderMeeting public immutable meeting;

    uint256 public actionCount;
    mapping(bytes32 digest => bool) private _consentUsed;

    constructor(
        address authority_,
        IIdentityRegistry registry_,
        IShareToken shareToken_,
        INavOracle oracle_,
        ISettlement settlement_,
        IShareExchange exchange_,
        IShareholderMeeting meeting_
    ) AccessManaged(authority_) EIP712("STO CorporateActions", "1") {
        if (
            address(registry_) == address(0) || address(shareToken_) == address(0) || address(oracle_) == address(0)
                || address(settlement_) == address(0) || address(exchange_) == address(0)
                || address(meeting_) == address(0)
        ) revert ZeroValue();
        registry = registry_;
        shareToken = shareToken_;
        oracle = oracle_;
        settlement = settlement_;
        exchange = exchange_;
        meeting = meeting_;
    }

    /// @dev 从认购人账户扣款,所以每一笔都须有本人签名,治理不能代为认购
    function issueForCash(
        address[] calldata wallets,
        uint256[] calldata amounts,
        uint256 price,
        bytes32 resolutionId,
        bytes[] calldata subscriberConsents
    ) external restricted nonReentrant {
        oracle.sync();
        if (wallets.length != amounts.length || wallets.length != subscriberConsents.length) revert LengthMismatch();
        bytes32[] memory ids = new bytes32[](wallets.length);
        for (uint256 i; i < wallets.length; ++i) {
            ids[i] = registry.investorIdOf(wallets[i]);
        }
        meeting.consumeIncrease(resolutionId, ids, amounts, price);
        uint256 supplyBefore = shareToken.totalSupply();
        bytes32 company = settlement.companyAccount();
        for (uint256 i; i < wallets.length; ++i) {
            _useConsent(
                wallets[i], subscriptionDigest(wallets[i], amounts[i], price, resolutionId), subscriberConsents[i]
            );
            settlement.pay(ids[i], company, amounts[i] * price, resolutionId);
        }
        shareToken.issue(wallets, amounts, resolutionId); // 白名单与人数在此校验
        uint256 shares = shareToken.totalSupply() - supplyBefore;
        emit CapitalIncreased(resolutionId, shares, shares * price);
        _adjust(INavOracle.AdjustmentKind.Issue, shares * price);
    }

    function buyback(
        address wallet,
        uint256 amount,
        uint256 price,
        bytes32 resolutionId,
        bytes calldata sellerConsent
    ) external restricted nonReentrant {
        oracle.sync();
        // NAV 过期时按决议价(C-09);其余状态都须在有效区间内
        if (oracle.state() != INavOracle.NavState.Expired) oracle.requirePriceInBand(price);
        if (amount >= shareToken.totalSupply()) revert InvalidSupply();
        bytes32 investorId = registry.investorIdOf(wallet);
        meeting.consumeBuyback(resolutionId, investorId, amount, price);
        if (!registry.canSend(wallet) || shareToken.isInvestorFrozen(investorId)) revert SellerNotEligible(wallet);
        _useConsent(wallet, buybackDigest(wallet, amount, price, resolutionId), sellerConsent);
        emit SharesBoughtBack(resolutionId, wallet, amount, price);

        settlement.pay(settlement.companyAccount(), investorId, amount * price, resolutionId);
        address[] memory wallets = new address[](1);
        uint256[] memory amounts = new uint256[](1);
        (wallets[0], amounts[0]) = (wallet, amount);
        shareToken.cancelShares(wallets, amounts, resolutionId); // 只能注销可用余额
        _adjust(INavOracle.AdjustmentKind.Buyback, amount * price);
    }

    /// @dev 每名股东的注销数须是精确比例的向下或向上取整值。最大余数的归属由链下按 G-04 计算,合约不复算。
    function reduceCapital(
        address[] calldata wallets,
        uint256[] calldata amounts,
        uint256 paidPerShare,
        bytes32 resolutionId
    ) external restricted nonReentrant {
        oracle.sync();
        bytes32[] memory ids = _cancelAllOrders();
        uint256 supplyBefore = shareToken.totalSupply();
        uint256[] memory balances = new uint256[](ids.length);
        for (uint256 i; i < ids.length; ++i) {
            balances[i] = shareToken.balanceOfInvestor(ids[i]);
        }
        shareToken.cancelShares(wallets, amounts, resolutionId);
        uint256 reduced = supplyBefore - shareToken.totalSupply();
        if (reduced == 0 || reduced == supplyBefore) revert InvalidSupply();
        meeting.consumeReduction(resolutionId, reduced, paidPerShare);
        emit CapitalReduced(resolutionId, reduced, reduced * paidPerShare);

        bytes32 company = settlement.companyAccount();
        for (uint256 i; i < ids.length; ++i) {
            uint256 payment = _checkReduction(ids[i], balances[i], reduced, supplyBefore) * paidPerShare;
            if (payment != 0) settlement.pay(company, ids[i], payment, resolutionId);
        }
        _adjust(INavOracle.AdjustmentKind.CapitalReduction, reduced * paidPerShare);
    }

    function _checkReduction(bytes32 investorId, uint256 balanceBefore, uint256 reduced, uint256 supplyBefore)
        private
        view
        returns (uint256 cancelled)
    {
        uint256 left = shareToken.balanceOfInvestor(investorId);
        if (left == 0) revert WouldZeroHolder(registry.walletsOf(investorId)[0]);
        cancelled = balanceBefore - left;
        uint256 exact = balanceBefore * reduced; // 精确注销数 × 原股本
        uint256 actual = cancelled * supplyBefore;
        uint256 diff = actual > exact ? actual - exact : exact - actual;
        if (diff >= supplyBefore) revert NotProportional(investorId, cancelled);
    }

    function split(uint256 factor, bytes32 resolutionId) external restricted nonReentrant {
        oracle.sync();
        meeting.consumeSplit(resolutionId, factor);
        _cancelAllOrders();
        emit StockSplit(resolutionId, factor);
        shareToken.split(factor, resolutionId);
        _adjust(INavOracle.AdjustmentKind.Split, factor);
    }

    function subscriptionDigest(address wallet, uint256 amount, uint256 price, bytes32 resolutionId)
        public
        view
        returns (bytes32)
    {
        return _hashTypedDataV4(keccak256(abi.encode(SUBSCRIPTION_TYPEHASH, wallet, amount, price, resolutionId)));
    }

    function buybackDigest(address wallet, uint256 amount, uint256 price, bytes32 resolutionId)
        public
        view
        returns (bytes32)
    {
        return _hashTypedDataV4(keccak256(abi.encode(BUYBACK_TYPEHASH, wallet, amount, price, resolutionId)));
    }

    // ---------------------------------------------------------------- 内部

    /// @dev 核对本人签名并作废,同一份同意书只能用一次
    function _useConsent(address wallet, bytes32 digest, bytes calldata consent) private {
        if (_consentUsed[digest]) revert ConsentAlreadyUsed(digest);
        if (!SignatureChecker.isValidSignatureNow(wallet, digest, consent)) revert InvalidConsent();
        _consentUsed[digest] = true;
    }

    function _cancelAllOrders() private returns (bytes32[] memory ids) {
        ids = shareToken.holders();
        for (uint256 i; i < ids.length; ++i) {
            exchange.cancelAllOf(ids[i]);
        }
        exchange.voidOpenBids(); // 未持股的人挂的买单不在上面的名单里
    }

    function _adjust(INavOracle.AdjustmentKind kind, uint256 amount) private {
        oracle.applyAdjustment(keccak256(abi.encode(address(this), ++actionCount)), kind, amount);
    }
}
