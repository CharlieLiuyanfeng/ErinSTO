// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.24;

import {Test} from "forge-std/Test.sol";
import {ICaseController} from "../src/interfaces/ICaseController.sol";
import {ICashVoucher} from "../src/interfaces/ICashVoucher.sol";
import {IDividendDistributor} from "../src/interfaces/IDividendDistributor.sol";
import {IIdentityRegistry} from "../src/interfaces/IIdentityRegistry.sol";
import {INavOracle} from "../src/interfaces/INavOracle.sol";
import {IShareExchange} from "../src/interfaces/IShareExchange.sol";
import {IShareholderMeeting} from "../src/interfaces/IShareholderMeeting.sol";
import {IShareToken} from "../src/interfaces/IShareToken.sol";
import {StoDeployment} from "../script/StoDeployment.sol";
import {Base} from "./Base.t.sol";

/// @dev 随机调用全部业务入口。业务失败不算错误,但任何 Panic(溢出、越界等)都算。
///      每次操作后用独立公式重算价格区间,并检查现金总额只在允许的操作里变化。
contract Handler is Base {
    uint256 internal constant PEOPLE = 70;

    bool public panicked;
    bool public illegalTrade;
    bool public frozenTraded;
    bool public frozeWithoutReview;
    bool public cashLeak;
    bool public ordersLeft; // 限制卖出后仍留有挂单
    bool public unsignedIssue; // 没有认购人本人签名却扣款成功
    bool public unapprovedChange; // 没有条款一致的已通过决议却改变了股本
    uint256 public approvedSupply; // 按已执行决议独立累计的总股本
    mapping(address wallet => uint256) private _keys;
    mapping(uint256 orderId => bool) public wasOut;
    mapping(bytes32 action => uint256) public hits;

    address[] internal _wallets; // 出现过的全部钱包,含已停用的
    bytes32[] internal _pendingCases;
    bytes32[] internal _pledges;
    bytes32[] internal _refs;
    uint256 private _walletSeq;

    constructor() {
        _deploy();
        _genesisN(49);
        approvedSupply = SUPPLY;
        _publishNav(NAV_TOTAL);
        for (uint256 i = 1; i <= PEOPLE; ++i) {
            _register(i);
            _wallets.push(w(i));
            _deposit(id(i), 1_000_000_000);
        }
        _deposit(COMPANY, 100_000_000_000);
        _enableRofr();
    }

    // ---- 供不变量读取

    function deployed() external view returns (StoDeployment.Deployed memory) {
        return d;
    }

    function wallets() external view returns (address[] memory) {
        return _wallets;
    }

    function people() external pure returns (uint256) {
        return PEOPLE;
    }

    function _isOut(uint256 orderId) private view returns (bool) {
        INavOracle.PriceVersion memory v = oracle.getVersion(oracle.currentVersion());
        uint256 band = oracle.bandBps();
        uint256 price = exchange.getOrder(orderId).price * 1e8;
        return price < v.navPerToken * (1e4 - band) || price > v.navPerToken * (1e4 + band);
    }

    // ---- 执行工具

    /// @param cashMoves 该操作是否允许改变凭证总额
    function _run(bytes32 name, address who, address target, bytes memory data, bool cashMoves)
        private
        returns (bool ok, bytes memory ret)
    {
        uint256 cash = voucher.totalVouchers();
        vm.prank(who);
        (ok, ret) = target.call(data);
        if (ok) ++hits[name];
        else if (bytes4(ret) == bytes4(keccak256("Panic(uint256)"))) panicked = true;
        if (!cashMoves && voucher.totalVouchers() != cash) cashLeak = true;
        uint256 n = exchange.orderCount();
        for (uint256 i = n > 60 ? n - 60 : 1; i <= n; ++i) {
            if (exchange.getOrder(i).remaining != 0 && !wasOut[i] && _isOut(i)) wasOut[i] = true;
        }
    }

    function _wallet(bytes32 investor, uint256 seed) private view returns (address) {
        address[] memory list = registry.walletsOf(investor);
        return list[seed % list.length];
    }

    function _holderWallet(uint256 seed) private view returns (address) {
        bytes32[] memory list = token.holders();
        return _wallet(list[seed % list.length], seed >> 32);
    }

    function _anyWallet(uint256 seed) private view returns (address) {
        return _wallet(id(1 + seed % PEOPLE), seed >> 32);
    }

    /// @dev 四分之一概率取全部可用股份,促使名额释放
    function _shares(address wallet, uint256 seed) private view returns (uint256) {
        uint256 available = token.availableOf(wallet);
        return seed % 4 == 0 ? available : bound(seed, 0, available);
    }

    function _liveOrder(uint256 seed, IShareExchange.OrderStatus wanted) private view returns (uint256) {
        uint256 n = exchange.orderCount();
        if (n == 0) return 0;
        for (uint256 k; k < n && k < 60; ++k) {
            uint256 o = 1 + (seed % n + k) % n;
            if (exchange.orderStatus(o) == wanted) return o;
        }
        return 1 + seed % n;
    }

    // ---- 交易

    function createOrder(uint256 s, uint256 a, uint256 price, uint256 duration) external {
        if (a % 8 != 0) _reopenMarket();
        address seller = _holderWallet(s);
        {
            INavOracle.PriceVersion memory v = oracle.getVersion(oracle.currentVersion());
            price = bound(price, v.minPrice * 98 / 100, v.maxPrice * 102 / 100);
        }
        a = _shares(seller, a);
        duration = bound(duration, 1 days, 30 days);
        bytes memory data = abi.encodeCall(exchange.createOrder, (a, price, 0, uint64(duration), s % 6 == 0));
        (bool ok, bytes memory ret) = _run("create", seller, address(exchange), data, false);
        if (ok && _isOut(abi.decode(ret, (uint256)))) illegalTrade = true;
    }

    /// @dev 多数情况下先结束公示、完成除息、更新过期净值,否则大半挂单都因市场关闭而失败
    function _reopenMarket() private {
        if (exchange.tradingPaused()) {
            _run("resume", p.governance, address(exchange), abi.encodeCall(exchange.resumeTrading, ()), false);
        }
        if (oracle.state() == INavOracle.NavState.AwaitingExDividend) {
            for (uint256 x = distributor.distributionCount(); x != 0; --x) {
                bytes memory data = abi.encodeCall(distributor.finalizeSnapshot, (x));
                _run("snapshot", outsider, address(distributor), data, false);
            }
        }
        if (oracle.state() == INavOracle.NavState.PendingNotice) skip(24 hours);
        if (oracle.state() == INavOracle.NavState.Unusable || oracle.state() == INavOracle.NavState.Expired) {
            publishNav(100, true);
        }
    }

    function fillOrder(uint256 i, uint256 b, uint256 a) public {
        uint256 o = _liveOrder(i, IShareExchange.OrderStatus.Open);
        if (o == 0) return;
        address buyer = b % 2 == 0 ? _anyWallet(b >> 1) : _holderWallet(b >> 1);
        IShareExchange.Order memory order = exchange.getOrder(o);
        uint256 amount = a % 2 == 0 ? order.remaining : bound(a, 0, order.remaining);
        bool bad = _mustNotTrade(o);
        bool blocked = _isFrozen(buyer) || _isFrozen(order.maker);
        (bool ok, bytes memory ret) =
            _run("fill", buyer, address(exchange), abi.encodeCall(exchange.fillOrder, (o, amount)), false);
        if (ok) {
            if (bad) illegalTrade = true;
            if (blocked) frozenTraded = true;
        } else if (bytes4(ret) == IShareToken.TransferRejected.selector) {
            if (uint256(_firstWord(ret)) == uint256(IShareToken.TransferCode.HolderCapExceeded)) {
                ++hits["capRejected"];
            }
        }
    }

    // ---- 买单

    function createBid(uint256 s, uint256 a, uint256 price, uint256 duration) external {
        if (a % 8 != 0) _reopenMarket();
        address buyer = s % 3 == 0 ? _holderWallet(s >> 2) : _anyWallet(s >> 2);
        {
            INavOracle.PriceVersion memory v = oracle.getVersion(oracle.currentVersion());
            price = bound(price, v.minPrice * 98 / 100, v.maxPrice * 102 / 100);
        }
        a = a % 32 == 1 ? a : bound(a, 0, 30_000); // 偶尔用极大的数量
        duration = bound(duration, 1 days, 30 days);
        bytes memory data = abi.encodeCall(exchange.createBid, (a, price, uint64(duration), s % 6 == 0));
        (bool ok, bytes memory ret) = _run("createBid", buyer, address(exchange), data, false);
        if (ok && _isOut(abi.decode(ret, (uint256)))) illegalTrade = true;
    }

    function sellToBid(uint256 i, uint256 b, uint256 a) external {
        uint256 n = exchange.orderCount();
        uint256 o;
        for (uint256 k; k < n && k < 60 && o == 0; ++k) {
            uint256 x = 1 + (i % n + k) % n;
            if (
                exchange.getOrder(x).side == IShareExchange.Side.Buy
                    && exchange.orderStatus(x) == IShareExchange.OrderStatus.Open
            ) o = x;
        }
        if (o == 0) return;
        address seller = _holderWallet(b);
        IShareExchange.Order memory order = exchange.getOrder(o);
        uint256 available = token.availableOf(seller);
        uint256 most = available < order.remaining ? available : order.remaining;
        uint256 amount = a % 2 == 0 ? most : bound(a, 0, order.remaining);
        bool bad = _mustNotTrade(o);
        bool blocked = _isFrozen(seller) || _isFrozen(order.maker);
        (bool ok,) = _run("sellToBid", seller, address(exchange), abi.encodeCall(exchange.sellToBid, (o, amount)), false);
        if (!ok) return;
        if (bad) illegalTrade = true;
        if (blocked) frozenTraded = true;
    }

    function _mustNotTrade(uint256 o) private view returns (bool) {
        return wasOut[o] || _isOut(o) || oracle.state() != INavOracle.NavState.Active;
    }

    function _isFrozen(address wallet) private view returns (bool) {
        return token.isInvestorFrozen(registry.investorIdOf(wallet));
    }

    /// @dev 错误数据里的第一个参数
    function _firstWord(bytes memory data) private pure returns (bytes32 word) {
        assembly ("memory-safe") {
            word := mload(add(data, 36))
        }
    }

    function fillOrderAgain(uint256 i, uint256 b, uint256 a) external {
        fillOrder(i, b, a);
    }

    function subscribe(uint256 i, uint256 b, uint256 a) external {
        uint256 o = _liveOrder(i, IShareExchange.OrderStatus.Rofr);
        if (o == 0) return;
        uint256 amount = bound(a, 0, exchange.getOrder(o).amount);
        for (uint256 k; k < 3; ++k) {
            address who = _holderWallet(b >> (k * 8));
            _run("subscribe", who, address(exchange), abi.encodeCall(exchange.subscribeRofr, (o, amount)), false);
        }
    }

    function allocate(uint256 i) external {
        uint256 o = _liveOrder(i, IShareExchange.OrderStatus.Rofr);
        if (o == 0) return;
        bool subscribed;
        IShareExchange.RofrParty[] memory parties = exchange.rofrParties(o);
        for (uint256 k; k < parties.length; ++k) {
            if (parties[k].subscribed != 0) subscribed = true;
        }
        uint64 end = exchange.getOrder(o).rofrEndsAt;
        if (exchange.orderStatus(o) == IShareExchange.OrderStatus.Rofr && block.timestamp < end) vm.warp(end);
        bool bad = _mustNotTrade(o);
        IShareExchange.Order memory order = exchange.getOrder(o);
        uint256 before = order.remaining;
        bool bidderFrozen = order.bidId != 0 && token.isInvestorFrozen(order.designatedBuyer);
        uint256 held = token.balanceOfInvestor(order.designatedBuyer);
        (bool ok,) = _run("allocate", outsider, address(exchange), abi.encodeCall(exchange.allocateRofr, (o)), false);
        if (ok && exchange.getOrder(o).remaining != before) {
            ++hits["allocatedShares"];
            if (bad) illegalTrade = true;
            if (order.bidId != 0) {
                bool bought = token.balanceOfInvestor(order.designatedBuyer) > held;
                if (bought) ++hits["bidderBought"];
                if (bought && bidderFrozen) frozenTraded = true;
            }
        }
    }

    function cancelOrder(uint256 i) external {
        uint256 o = _liveOrder(i, IShareExchange.OrderStatus.Open);
        if (o == 0) return;
        address seller = exchange.getOrder(o).maker;
        _run("cancelOrder", seller, address(exchange), abi.encodeCall(exchange.cancelOrder, (o)), false);
    }

    function closeInvalid(uint256 i, bool expired) external {
        uint256 o =
            _liveOrder(i, expired ? IShareExchange.OrderStatus.Expired : IShareExchange.OrderStatus.ExpiredOutOfBand);
        if (o == 0) return;
        _run("closeInvalid", outsider, address(exchange), abi.encodeCall(exchange.closeInvalidOrders, (_ids(o))), false);
    }

    function toggleRofr(bool on) external {
        _run("rofr", p.governance, address(exchange), abi.encodeCall(exchange.setRofrConfig, (on, 2 days)), false);
    }

    function pauseTrading(uint256 dt) external {
        _run("pause", p.compliance, address(exchange), abi.encodeCall(exchange.pauseTrading, ()), false);
        skip(bound(dt, 1 hours, 3 days));
    }

    /// @dev 限制后多数随即恢复,否则可参与的人越来越少
    function restrict(uint256 a, uint256 status) external {
        bytes32 investor = id(1 + a % PEOPLE);
        IIdentityRegistry.InvestorStatus s = IIdentityRegistry.InvestorStatus(bound(status, 2, 4));
        bytes memory data = abi.encodeCall(cases.proposeRestrictStatus, (investor, s, WHY));
        (bool ok, bytes memory ret) = _run("proposeRestrict", p.compliance, address(cases), data, false);
        if (ok) {
            data = abi.encodeCall(cases.approveReview, (abi.decode(ret, (bytes32))));
            (ok,) = _run("restrict", c.auditor, address(cases), data, false);
            if (ok && s != IIdentityRegistry.InvestorStatus.Revoked && exchange.activeOrdersOf(investor).length != 0) {
                ordersLeft = true;
            }
        }
        if (a % 8 != 0) {
            _run("restore", p.compliance, address(cases), abi.encodeCall(cases.restoreStatus, (investor)), false);
        }
    }

    // ---- NAV

    function publishNav(uint256 factor, bool wait) public {
        INavOracle.PriceVersion memory v = oracle.getVersion(oracle.currentVersion());
        uint256 total = v.navPerToken * token.totalSupply() / 1e6 * 100;
        total = total * bound(factor, 90, 112) / 100;
        INavOracle.NavReport memory r = _report(total);
        bytes memory sig = _sign(r);
        (bool ok, bytes memory ret) =
            _run("submitNav", p.navSubmitter, address(oracle), abi.encodeCall(oracle.submitNav, (r, sig)), false);
        if (!ok) return;
        uint256 navId = abi.decode(ret, (uint256));
        _run("nav", p.navReviewer, address(oracle), abi.encodeCall(oracle.reviewNav, (navId, true)), false);
        if (wait) skip(24 hours);
    }

    function changeBand(uint256 bps) external {
        bps = bound(bps, 700, 5000);
        _run("band", p.governance, address(oracle), abi.encodeCall(oracle.scheduleBand, (uint16(bps))), false);
    }

    function passTime(uint256 dt) external {
        skip(bound(dt, 1 hours, 3 days));
    }

    // ---- 资金

    function deposit(uint256 a, uint256 amount) external {
        uint256 before = voucher.totalVouchers();
        amount = bound(amount, 1, 1_000_000);
        _refs.push(_deposit(id(1 + a % PEOPLE), amount));
        if (voucher.totalVouchers() != before + amount) cashLeak = true;
        ++hits["deposit"];
    }

    function reverseDeposit(uint256 i) external {
        if (_refs.length == 0) return;
        bytes32 ref = _refs[i % _refs.length];
        ICashVoucher.Deposit memory dep = voucher.getDeposit(ref);
        uint256 before = voucher.totalVouchers();
        uint256 debt = voucher.debtOf(dep.account);
        (bool ok,) =
            _run("reverse", p.governance, address(voucher), abi.encodeCall(voucher.reverseDeposit, (ref)), true);
        // 销毁额 + 新增欠款 = 冲正金额
        uint256 expected = ok ? before - (dep.amount - (voucher.debtOf(dep.account) - debt)) : before;
        if (voucher.totalVouchers() != expected) cashLeak = true;
    }

    function withdraw(uint256 a, uint256 amount, uint256 mode) external {
        address who = _anyWallet(a);
        amount = bound(amount, 1, voucher.availableOf(registry.investorIdOf(who)) / 4 + 1);
        (bool ok, bytes memory ret) =
            _run("withdraw", who, address(voucher), abi.encodeCall(voucher.requestWithdrawal, (amount)), false);
        if (!ok || mode % 3 == 0) return; // 留下一部分未完成的提现
        uint256 r = abi.decode(ret, (uint256));
        uint256 before = voucher.totalVouchers();
        if (mode % 3 == 1) {
            (ok,) = _run(
                "withdrawDone",
                p.treasuryReviewer,
                address(voucher),
                abi.encodeCall(voucher.completeWithdrawal, (r, _nextRef())),
                true
            );
            if (ok && voucher.totalVouchers() != before - amount) cashLeak = true;
        } else {
            _run(
                "withdrawFail", p.treasuryReviewer, address(voucher), abi.encodeCall(voucher.failWithdrawal, (r)), false
            );
        }
    }

    // ---- 分红

    function dividend(uint256 perShare, uint256 mode) external {
        uint256 total = token.totalSupply() * bound(perShare, 1, 200) / 10 + mode % 997;
        uint64 recordAt = uint64(block.timestamp + 1 hours);
        (bool ok, bytes memory ret) = _run(
            "approveDividend",
            p.governance,
            address(distributor),
            abi.encodeCall(distributor.approveDistribution, (total, recordAt, keccak256(abi.encode(total, recordAt)))),
            false
        );
        if (!ok) return;
        uint256 x = abi.decode(ret, (uint256));
        if (mode % 5 != 0) vm.warp(recordAt); // 偶尔把定案留给之后的调用
        if (mode % 5 > 1) dividendStep(x - 1, mode);
    }

    /// @dev 推进一期分红:定案、注资、领取或撤销
    function dividendStep(uint256 i, uint256 mode) public {
        uint256 n = distributor.distributionCount();
        if (n == 0) return;
        uint256 x = 1 + i % n;
        _run("snapshot", outsider, address(distributor), abi.encodeCall(distributor.finalizeSnapshot, (x)), false);
        if (mode % 11 == 0) {
            _run("cancelDividend", p.governance, address(distributor), abi.encodeCall(distributor.cancel, (x)), false);
        }
        IDividendDistributor.Distribution memory dist = distributor.getDistribution(x);
        uint256 carry = distributor.carry();
        uint256 need = dist.total > carry ? dist.total - carry : 0;
        _run("fund", p.treasurer, address(distributor), abi.encodeCall(distributor.fund, (x, need)), false);
        bytes32[] memory batch = new bytes32[](10);
        for (uint256 k; k < 10; ++k) {
            batch[k] = id(1 + (mode % PEOPLE + k * 7) % PEOPLE);
        }
        _run("payBatch", p.treasurer, address(distributor), abi.encodeCall(distributor.payBatch, (x, batch)), false);
        _run("claim", _anyWallet(mode >> 8), address(distributor), abi.encodeCall(distributor.claim, (x)), false);
    }

    // ---- 案件

    /// @dev 多数提交随即复核,其余留在待处理列表,由 decide 在其他操作之后再处理
    function freeze(uint256 a, uint256 amount) external {
        bool whole = amount % 3 == 0;
        address wallet = _holderWallet(a);
        bytes32 investor = whole ? id(1 + a % PEOPLE) : registry.investorIdOf(wallet);
        amount = whole ? 0 : bound(amount, 1, token.balanceOf(wallet) + 1);
        bool frozen = token.isInvestorFrozen(investor);
        uint256 available = token.availableOf(wallet);
        bytes memory data = abi.encodeCall(cases.proposeFreeze, (investor, whole ? address(0) : wallet, amount, WHY));
        (bool ok, bytes memory ret) = _run("proposeFreeze", p.compliance, address(cases), data, false);
        if (token.isInvestorFrozen(investor) != frozen || token.availableOf(wallet) != available) {
            frozeWithoutReview = true;
        }
        if (!ok) return;
        _pendingCases.push(abi.decode(ret, (bytes32)));
        if (a % 4 != 0) decide(_pendingCases.length - 1, 0);
    }

    function propose(uint256 kind, uint256 a, uint256 b, uint256 amount) external {
        kind %= 7;
        if (kind == 6 && _pledges.length == 0) return;
        bytes memory data = _proposal(kind, a, b, amount);
        (bool ok, bytes memory ret) = _run("propose", p.compliance, address(cases), data, false);
        if (!ok) return;
        bytes32 caseId = abi.decode(ret, (bytes32));
        _pendingCases.push(caseId);
        if (kind == 5) _pledges.push(caseId);
        if (b % 4 != 0) decide(_pendingCases.length - 1, b);
    }

    function _freshWallet() private returns (address fresh) {
        fresh = vm.addr(500_000 + ++_walletSeq);
        _keys[fresh] = 500_000 + _walletSeq;
        _wallets.push(fresh);
    }

    function _proposal(uint256 kind, uint256 a, uint256 b, uint256 amount) private returns (bytes memory) {
        address wallet = _holderWallet(a);
        if (kind == 0) {
            return abi.encodeCall(cases.proposeBindWallet, (registry.investorIdOf(wallet), _freshWallet(), WHY));
        }
        if (kind == 1) return abi.encodeCall(cases.proposeReplaceWallet, (wallet, _freshWallet(), WHY));
        if (kind == 2) return _forcedProposal(wallet, b, amount);
        if (kind < 5) {
            bytes32 investor = id(1 + a % PEOPLE);
            for (uint256 k; k < PEOPLE && !token.isInvestorFrozen(investor); ++k) {
                investor = id(1 + (a % PEOPLE + k) % PEOPLE);
            }
            return abi.encodeCall(cases.proposeUnfreeze, (investor, kind == 3 ? address(0) : wallet, 0, WHY));
        }
        if (kind == 5) {
            amount = bound(amount, 1, token.balanceOf(wallet) / 3 + 1);
            return abi.encodeCall(cases.proposePledge, (wallet, amount, keccak256("bank"), WHY));
        }
        bytes32 pledge = _pledges[a % _pledges.length];
        (, uint256 pledged,) = token.pledgeOf(pledge);
        return abi.encodeCall(cases.proposeReleasePledge, (pledge, bound(amount, 0, pledged), WHY));
    }

    function _forcedProposal(address wallet, uint256 b, uint256 amount) private view returns (bytes memory) {
        address[] memory to = new address[](2);
        uint256[] memory v = new uint256[](2);
        (to[0], to[1]) = (_anyWallet(b), _holderWallet(b >> 8));
        uint256 all = token.balanceOf(wallet);
        v[0] = amount % 2 == 0 ? all / 2 : bound(amount, 0, all);
        v[1] = amount % 2 == 0 ? all - v[0] : bound(b, 0, all - v[0]);
        return abi.encodeCall(cases.proposeForcedTransfer, (wallet, to, v, WHY));
    }

    function decide(uint256 i, uint256 mode) public {
        if (_pendingCases.length == 0) return;
        bytes32 caseId = _pendingCases[i % _pendingCases.length];
        if (mode % 8 == 1) {
            _run("reject", p.compliance, address(cases), abi.encodeCall(cases.rejectCase, (caseId)), false);
            return;
        }
        ICaseController.CaseKind kind = cases.getCase(caseId).kind;
        if (kind == ICaseController.CaseKind.Freeze) {
            bytes memory review = abi.encodeCall(cases.approveReview, (caseId));
            _run("freeze", c.auditor, address(cases), review, false);
            return;
        }
        (bool ok,) = _run("execute", p.governance, address(cases), abi.encodeCall(cases.executeCase, (caseId)), false);
        if (ok) ++hits[keccak256(abi.encode("kind", kind))];
    }

    // ---- 股东会与公司行为

    /// @dev 每次开一个会。股东随机投票,多数情况下最大股东同意。之后按决议执行,或故意偏离决议条款
    function corporateAction(uint256 kind, uint256 a, uint256 amount) external {
        INavOracle.PriceVersion memory v = oracle.getVersion(oracle.currentVersion());
        kind %= 20;
        if (kind < 8) {
            _issue(a, amount, v.minPrice + 1);
        } else if (kind < 16) {
            _buyback(1 + a % 49, amount, v.maxPrice, a);
        } else if (kind < 19) {
            _reduce(a);
        } else if (token.totalSupply() < 4_000_000) {
            bytes32 r = _decide(IShareholderMeeting.Matter.Split, abi.encode(2), a);
            bytes memory data = abi.encodeCall(corporate.split, (a % 8 == 1 ? 3 : 2, r));
            _change("split", data, r, a % 8 == 1, token.totalSupply() * 2);
        }
    }

    /// @return r 决议编号,不论是否通过
    function _decide(IShareholderMeeting.Matter matter, bytes memory params, uint256 seed) private returns (bytes32 r) {
        uint256 m = _convene(matter, params);
        vm.warp(meeting.getMeeting(m).startsAt);
        bytes32[] memory all = token.holders();
        uint256 best;
        for (uint256 i = 1; i < all.length; ++i) {
            if (meeting.weightOf(m, all[i]) > meeting.weightOf(m, all[best])) best = i;
        }
        for (uint256 i; i < all.length; ++i) {
            uint256 choice = uint256(keccak256(abi.encode(seed, i))) % 8;
            if (i == best) choice = seed % 6 == 0 ? 2 : 1;
            else if (choice > 3) continue; // 一半人不投
            if (choice == 0) continue;
            IShareholderMeeting.Choice[] memory votes = new IShareholderMeeting.Choice[](1);
            votes[0] = IShareholderMeeting.Choice(choice);
            bytes memory data = abi.encodeCall(meeting.castVotes, (m, all[i], votes));
            _run("vote", _wallet(all[i], seed), address(meeting), data, false);
        }
        vm.warp(meeting.getMeeting(m).endsAt);
        _run("finalize", outsider, address(meeting), abi.encodeCall(meeting.finalize, (m)), false);
        r = meeting.resolutionIdOf(m, 0);
        if (meeting.resolutionState(r) == IShareholderMeeting.ResolutionState.Passed) ++hits["passed"];
        else ++hits["rejected"];
    }

    /// @param deviates 执行内容故意与决议不同
    /// @param supplyAfter 按决议执行后应有的总股本
    function _change(bytes32 name, bytes memory data, bytes32 r, bool deviates, uint256 supplyAfter) private {
        bool passed = meeting.resolutionState(r) == IShareholderMeeting.ResolutionState.Passed;
        (bool ok,) = _run(name, p.governance, address(corporate), data, false);
        if (!ok) return;
        if (deviates || !passed) unapprovedChange = true;
        approvedSupply = supplyAfter;
        (ok,) = _run("replay", p.governance, address(corporate), data, false); // 决议只能用一次
        if (ok) unapprovedChange = true;
    }

    function _issue(uint256 a, uint256 amount, uint256 price) private {
        address[] memory to = new address[](2);
        uint256[] memory n = new uint256[](2);
        (to[0], to[1]) = (_anyWallet(a), _anyWallet(a >> 64));
        (n[0], n[1]) = (bound(amount, 1, 200), bound(a, 1, 200));
        bool same = registry.investorIdOf(to[0]) == registry.investorIdOf(to[1]);
        bytes32[] memory ids = new bytes32[](same ? 1 : 2);
        uint256[] memory allotments = new uint256[](ids.length);
        (ids[0], allotments[0]) = (registry.investorIdOf(to[0]), same ? n[0] + n[1] : n[0]);
        if (!same) (ids[1], allotments[1]) = (registry.investorIdOf(to[1]), n[1]);
        bytes32 r = _decide(IShareholderMeeting.Matter.CapitalIncrease, abi.encode(price, ids, allotments), a);
        bool deviates = a % 8 == 1;
        if (deviates) ++n[1]; // 比决议多发一枚
        bytes[] memory sigs = new bytes[](2);
        // 八分之一概率用另一人的签名冒充第二名认购人
        bool forged = a % 8 == 0 && to[0] != to[1];
        sigs[0] = _signSubscription(to[0], to[0], n[0], price, r);
        sigs[1] = _signSubscription(forged ? to[0] : to[1], to[1], n[1], price, r);
        bytes memory data = abi.encodeCall(corporate.issueForCash, (to, n, price, r, sigs));
        uint256 before = hits["issue"];
        _change("issue", data, r, deviates, token.totalSupply() + n[0] + n[1]);
        if (hits["issue"] != before && forged) unsignedIssue = true;
    }

    function _signSubscription(address signer, address wallet, uint256 amount, uint256 price, bytes32 why)
        private
        returns (bytes memory)
    {
        (uint8 v, bytes32 r, bytes32 s) =
            vm.sign(_keyOf(signer), corporate.subscriptionDigest(wallet, amount, price, why));
        return abi.encodePacked(r, s, v);
    }

    function _keyOf(address wallet) private returns (uint256 key) {
        key = _keys[wallet];
        for (uint256 i = 1; key == 0; ++i) {
            if (w(i) == wallet) key = 100_000 + i;
            else if (w2(i) == wallet) key = 200_000 + i;
        }
        _keys[wallet] = key;
    }

    function _buyback(uint256 i, uint256 amount, uint256 price, uint256 a) private {
        amount = bound(amount, 1, token.balanceOf(w(i)) + 1);
        bytes32 r = _decide(IShareholderMeeting.Matter.Buyback, abi.encode(id(i), amount, price), a);
        bool deviates = a % 8 == 1 && amount > 1;
        if (deviates) --amount;
        (uint8 v, bytes32 x, bytes32 s) = vm.sign(100_000 + i, corporate.buybackDigest(w(i), amount, price, r));
        bytes memory data = abi.encodeCall(corporate.buyback, (w(i), amount, price, r, abi.encodePacked(x, s, v)));
        _change("buyback", data, r, deviates, token.totalSupply() - amount);
    }

    /// @dev 每人减少约 1%,从其第一个够扣的钱包注销
    function _reduce(uint256 a) private {
        bytes32[] memory list = token.holders();
        address[] memory from = new address[](list.length);
        uint256[] memory n = new uint256[](list.length);
        uint256 used;
        uint256 total;
        for (uint256 i; i < list.length; ++i) {
            uint256 cut = token.balanceOfInvestor(list[i]) / 100;
            address[] memory own = registry.walletsOf(list[i]);
            for (uint256 k; k < own.length && cut != 0; ++k) {
                if (token.balanceOf(own[k]) < cut) continue;
                (from[used], n[used++]) = (own[k], cut);
                total += cut;
                cut = 0;
            }
        }
        assembly ("memory-safe") {
            mstore(from, used)
            mstore(n, used)
        }
        if (total == 0) return;
        bool deviates = a % 8 == 1;
        bytes memory terms = abi.encode(deviates ? total + 1 : total, 1);
        bytes32 r = _decide(IShareholderMeeting.Matter.CapitalReduction, terms, a);
        bytes memory data = abi.encodeCall(corporate.reduceCapital, (from, n, 1, r));
        _change("reduce", data, r, deviates, token.totalSupply() - total);
    }
}

contract InvariantsTest is Test {
    Handler internal h;
    StoDeployment.Deployed internal d;
    bytes32 internal constant COMPANY = bytes32((uint256(0xffffffff) << 224) | 1);

    function setUp() public {
        h = new Handler();
        d = h.deployed();
        bytes4[] memory s = new bytes4[](24);
        s[22] = Handler.pauseTrading.selector;
        s[23] = Handler.restrict.selector;
        s[0] = s[1] = s[2] = Handler.createOrder.selector;
        s[3] = s[4] = s[5] = Handler.fillOrder.selector;
        s[6] = Handler.fillOrderAgain.selector;
        s[7] = Handler.subscribe.selector;
        s[8] = Handler.allocate.selector;
        s[9] = Handler.cancelOrder.selector;
        s[10] = Handler.closeInvalid.selector;
        s[11] = Handler.toggleRofr.selector;
        s[12] = Handler.publishNav.selector;
        s[13] = Handler.changeBand.selector;
        s[14] = Handler.passTime.selector;
        s[15] = Handler.deposit.selector;
        s[16] = Handler.withdraw.selector;
        s[17] = Handler.dividend.selector;
        s[18] = Handler.dividendStep.selector;
        s[19] = Handler.freeze.selector;
        s[20] = Handler.propose.selector;
        s[21] = Handler.corporateAction.selector;
        targetSelector(FuzzSelector(address(h), s));
        bytes4[] memory more = new bytes4[](5);
        more[0] = Handler.reverseDeposit.selector;
        more[1] = Handler.decide.selector;
        more[2] = Handler.createBid.selector;
        more[3] = more[4] = Handler.sellToBid.selector;
        targetSelector(FuzzSelector(address(h), more));
        targetContract(address(h));
    }

    function invariant_holderCap() public view {
        uint256 n;
        for (uint256 i = 1; i <= h.people(); ++i) {
            if (d.token.balanceOfInvestor(bytes32(i)) != 0) ++n;
        }
        assertEq(d.token.holderCount(), n);
        assertEq(d.token.holders().length, n);
        assertLe(n, d.token.maxHolders());
        assertLe(d.token.maxHolders(), 50);
    }

    /// 总股本只按已通过的决议变化;每项议案的票数合计等于已投表决权,且不超过登记时点的总股本
    function invariant_resolutions() public view {
        assertFalse(h.unapprovedChange());
        assertEq(d.token.totalSupply(), h.approvedSupply());
        for (uint256 i = 1; i <= d.meeting.meetingCount(); ++i) {
            IShareholderMeeting.Meeting memory m = d.meeting.getMeeting(i);
            IShareholderMeeting.Motion memory x = d.meeting.getMotion(i, 0);
            uint256 total = d.token.totalSupplyAt(uint48(m.startsAt - 1));
            assertEq(x.forVotes + x.againstVotes + x.abstainVotes, m.votedWeight);
            assertLe(m.votedWeight, total);
            assertEq(x.passed, m.finalized && x.forVotes >= (2 * total + 2) / 3);
            if (x.executed) assertTrue(x.passed);
        }
    }

    function invariant_supplyAndEncumbrances() public view {
        address[] memory all = h.wallets();
        uint256 sum;
        uint256 lockedSum;
        for (uint256 i; i < all.length; ++i) {
            uint256 balance = d.token.balanceOf(all[i]);
            (uint256 locked, uint256 pledged,) = d.token.encumbrancesOf(all[i]);
            assertLe(locked + pledged, balance);
            sum += balance;
            lockedSum += locked;
        }
        assertEq(sum, d.token.totalSupply());
        assertEq(lockedSum, d.token.totalLocked());
        uint256 byPerson;
        uint256 open;
        for (uint256 i = 1; i <= h.people(); ++i) {
            byPerson += d.token.balanceOfInvestor(bytes32(i));
            uint256[] memory orders = d.exchange.activeOrdersOf(bytes32(i));
            for (uint256 k; k < orders.length; ++k) {
                IShareExchange.Order memory o = d.exchange.getOrder(orders[k]);
                if (o.side == IShareExchange.Side.Sell) open += o.remaining;
            }
        }
        assertEq(byPerson, sum);
        assertEq(open, lockedSum); // 有效卖单剩余 = 锁定股份
    }

    /// 全部账户之和 = 凭证总额;锁定资金 = 未完成提现 + 未分配认购 + 未结束买单 + 待交割的响应
    function invariant_cash() public view {
        uint256 sum;
        uint256 locked;
        uint256 expectedLocked;
        for (uint256 i = 1; i <= h.people(); ++i) {
            (uint256 t, uint256 l) = d.voucher.balanceOf(bytes32(i));
            assertLe(l, t);
            sum += t;
            locked += l;
            uint256[] memory orders = d.exchange.activeOrdersOf(bytes32(i));
            for (uint256 k; k < orders.length; ++k) {
                expectedLocked += _subscribedFunds(orders[k]) + _bidFunds(orders[k]);
            }
        }
        for (uint256 i = 1; i <= d.voucher.withdrawalCount(); ++i) {
            ICashVoucher.Withdrawal memory r = d.voucher.getWithdrawal(i);
            if (r.status == ICashVoucher.WithdrawalStatus.Pending) expectedLocked += r.amount;
        }
        assertEq(locked, expectedLocked);
        (uint256 company,) = d.voucher.balanceOf(COMPANY);
        sum += company + d.distributor.carry();
        for (uint256 x = 1; x <= d.distributor.distributionCount(); ++x) {
            (uint256 t,) = d.voucher.balanceOf(d.distributor.poolAccount(x));
            sum += t;
        }
        assertEq(sum, d.voucher.totalVouchers());
        assertFalse(h.cashLeak());
        assertFalse(h.unsignedIssue());
        assertFalse(h.ordersLeft());
    }

    /// @dev 买单剩余部分,或响应买单后仍在通知期的卖单,都锁着买方资金
    function _bidFunds(uint256 orderId) private view returns (uint256) {
        IShareExchange.Order memory o = d.exchange.getOrder(orderId);
        return o.side == IShareExchange.Side.Buy || o.bidId != 0 ? o.remaining * o.price : 0;
    }

    /// @dev 已分配的挂单不再锁资金:此时 remaining < amount,或状态已不是 Rofr
    function _subscribedFunds(uint256 orderId) private view returns (uint256 total) {
        IShareExchange.RofrParty[] memory parties = d.exchange.rofrParties(orderId);
        IShareExchange.Order memory o = d.exchange.getOrder(orderId);
        if (o.remaining != o.amount) return 0;
        for (uint256 i; i < parties.length; ++i) {
            total += parties[i].subscribed * o.price;
        }
    }

    function invariant_dividends() public view {
        for (uint256 x = 1; x <= d.distributor.distributionCount(); ++x) {
            IDividendDistributor.Distribution memory dist = d.distributor.getDistribution(x);
            if (dist.status != IDividendDistributor.DistributionStatus.Open) continue;
            uint256 claimable;
            uint256 entitled;
            for (uint256 i = 1; i <= h.people(); ++i) {
                claimable += d.distributor.claimable(x, bytes32(i));
                entitled += d.token.balanceOfInvestorAt(bytes32(i), uint48(dist.recordAt - 1));
            }
            assertEq(entitled, dist.totalShares);
            assertEq(dist.paid + claimable + d.distributor.remainderOf(x), dist.total);
            (uint256 pool,) = d.voucher.balanceOf(d.distributor.poolAccount(x));
            assertEq(pool, claimable);
        }
    }

    function invariant_tradesLegal_noPanic() public view {
        assertFalse(h.illegalTrade());
        assertFalse(h.frozenTraded());
        assertFalse(h.frozeWithoutReview());
        assertFalse(h.panicked());
    }

    function afterInvariant() public {
        string[29] memory names = [
            "pause",
            "restrict",
            "issue",
            "create",
            "fill",
            "capRejected",
            "subscribe",
            "allocate",
            "allocatedShares",
            "closeInvalid",
            "nav",
            "withdrawDone",
            "reverse",
            "snapshot",
            "payBatch",
            "claim",
            "execute",
            "buyback",
            "reduce",
            "proposeFreeze",
            "freeze",
            "createBid",
            "sellToBid",
            "bidderBought",
            "split",
            "vote",
            "passed",
            "rejected",
            "replay"
        ];
        string memory line;
        for (uint256 i; i < names.length; ++i) {
            line = string.concat(line, names[i], "=", vm.toString(h.hits(bytes32(bytes(names[i])))), " ");
        }
        vm.writeLine("cache/hits.log", line);
    }
}
