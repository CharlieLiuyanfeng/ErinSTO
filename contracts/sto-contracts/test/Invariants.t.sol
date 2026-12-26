// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.24;

import {CommonBase} from "forge-std/Base.sol";
import {StdUtils} from "forge-std/StdUtils.sol";
import {Base} from "./Base.t.sol";
import {EquityToken} from "../src/EquityToken.sol";
import {IdentityRegistry} from "../src/IdentityRegistry.sol";
import {NavOracle} from "../src/NavOracle.sol";
import {ShareMarket} from "../src/ShareMarket.sol";
import {MockVoucher} from "./mocks/Mocks.sol";

/// @dev 随机调用全部入口。失败的业务调用用 try/catch 吞掉(只在测试里),并记录成功次数,
///      以便确认随机序列真的走到了每条路径。
contract Handler is CommonBase, StdUtils {
    uint256 public constant ACTORS = 110;
    uint256 internal constant SUPPLY = 1_000_000;

    IdentityRegistry internal registry;
    EquityToken internal equity;
    NavOracle internal oracle;
    ShareMarket internal market;
    address internal gov;
    address internal compliance;
    address internal submitter;
    address internal reviewer;

    /// @dev 独立记录的已生效 NAV 与 X%,不从被测合约读取区间
    uint256 public ghostNav;
    uint256 public ghostBand = 1000;
    uint256 public ghostPendingNav; // 公示中的 NAV,0 表示没有
    uint256 public ghostPendingUntil;
    mapping(uint256 id => bool) public ghostWasOut; // 挂单是否曾经越界
    bool public illegalTrade;
    bool public frozenMoved;
    mapping(bytes32 => uint256) public hits;

    constructor(IdentityRegistry r, EquityToken e, NavOracle o, ShareMarket m, address[4] memory roles, uint256 nav) {
        (registry, equity, oracle, market) = (r, e, o, m);
        (gov, compliance, submitter, reviewer) = (roles[0], roles[1], roles[2], roles[3]);
        ghostNav = nav;
    }

    function actor(uint256 seed) public pure returns (address) {
        return address(uint160(0x10001 + seed % ACTORS));
    }

    /// @dev 转出方和卖方从当前持有人里选,否则大多数调用因余额为 0 而无效
    function _holder(uint256 seed) private view returns (address) {
        address[] memory h = equity.holders();
        return h[seed % h.length];
    }

    function _amount(address a, uint256 seed) private view returns (uint256) {
        uint256 b = equity.availableBalanceOf(a);
        // 四分之一概率取全部余额,促使名额释放和占用
        return seed % 4 == 0 ? b : bound(seed, 0, b);
    }

    function transfer(uint256 f, uint256 t, uint256 a) external {
        address from = _holder(f);
        address to = actor(t);
        bool blocked = equity.frozen(from) || equity.frozen(to);
        uint256 amount = _amount(from, a);
        vm.prank(from);
        try equity.transfer(to, amount) {
            if (blocked) frozenMoved = true;
            ++hits["transfer"];
        } catch (bytes memory e) {
            _noteCap(e);
        }
    }

    function createOrder(uint256 s, uint256 a, uint256 p, uint32 ttl) external {
        address seller = _holder(s);
        // 价格范围比合法区间宽约四分之一,多数合法、少数越界
        uint256 spread = ghostNav * ghostBand / 8_000;
        uint256 price = bound(p, ghostNav - spread, ghostNav + spread) / 1e4 * 1e4;
        uint256 amount = _amount(seller, a);
        vm.prank(seller);
        try market.createOrder(amount, price, uint64(block.timestamp + bound(ttl, 1 days, 30 days)), address(0)) {
            if (!_legal(price) || ghostPendingNav != 0) illegalTrade = true;
            ++hits["create"];
        } catch {}
    }

    function fillOrder(uint256 i, uint256 b, uint256 a) external {
        uint256 n = market.orderCount();
        if (n == 0) return;
        // 从随机位置起找一张未关闭的挂单;找不到就用起点,覆盖"已关闭"的情况
        uint256 id = i % n;
        for (uint256 k; k < n && market.order(id).status != ShareMarket.Status.Open; ++k) {
            id = (id + 1) % n;
        }
        ShareMarket.Order memory o = market.order(id);
        address buyer = b % 2 == 0 ? actor(b >> 1) : _holder(b >> 1);
        bool blocked = equity.frozen(buyer) || equity.frozen(o.seller);
        uint256 amount = a % 2 == 0 ? o.remaining : bound(a, 0, o.remaining);
        vm.prank(buyer);
        try market.fillOrder(id, amount) {
            if (!_legal(o.price) || ghostWasOut[id] || ghostPendingNav != 0) illegalTrade = true;
            if (blocked) frozenMoved = true;
            ++hits["fill"];
        } catch (bytes memory e) {
            _noteCap(e);
            if (bytes4(e) == ShareMarket.OrderOutOfBand.selector) ++hits["fillOutOfBand"];
            if (bytes4(e) == NavOracle.NavPending.selector) ++hits["fillHalted"];
        }
    }

    function cancelOrder(uint256 i, bool byCompliance) external {
        uint256 n = market.orderCount();
        if (n == 0) return;
        uint256 id = i % n;
        vm.prank(byCompliance ? compliance : market.order(id).seller);
        try market.cancelOrder(id) {
            ++hits["cancel"];
        } catch {}
    }

    function expireOrders(uint256 i) external {
        uint256 n = market.orderCount();
        if (n == 0) return;
        uint256[] memory ids = new uint256[](2);
        ids[0] = i % n;
        ids[1] = ids[0]; // 重复编号也不能重复解锁
        hits["expire"] += market.expireOrders(ids);
    }

    /// @dev 四分之一的情况停在公示期,让后续调用遇到"暂停成交"
    function publishNav(uint256 p, uint256 w) external {
        if (ghostPendingNav != 0) return settleNotice();
        uint256 nav = bound(p, 9e6, 11e6);
        vm.prank(submitter);
        uint256 id = oracle.proposeNav(keccak256(abi.encode(p)), 202612, nav * SUPPLY, nav, 0);
        vm.prank(reviewer);
        oracle.approveNav(id);
        ghostPendingNav = nav;
        ghostPendingUntil = block.timestamp + oracle.noticePeriod();
        ++hits["nav"];
        if (w % 4 != 0) settleNotice();
    }

    function settleNotice() public {
        if (ghostPendingNav == 0) return;
        vm.warp(ghostPendingUntil);
        ghostNav = ghostPendingNav;
        ghostPendingNav = 0;
        _markOut();
    }

    function setBand(uint256 b) external {
        if (ghostPendingNav != 0) return;
        uint256 bps = bound(b, 500, 2000);
        vm.prank(gov);
        oracle.setBandBps(uint16(bps));
        vm.warp(block.timestamp + oracle.noticePeriod());
        ghostBand = bps;
        _markOut();
    }

    function _markOut() private {
        for (uint256 id; id < market.orderCount(); ++id) {
            if (!_legal(market.order(id).price)) ghostWasOut[id] = true;
        }
    }

    function setMaxHolders(uint256 m) external {
        uint256 v = bound(m, equity.activeHolderCount(), 50);
        vm.prank(gov);
        equity.setMaxHolders(v);
    }

    function setReplacement(bool v) external {
        vm.prank(gov);
        equity.setReplacementAllowed(v);
    }

    /// @dev 冻结与解冻机会均等,但只动前 10 个地址,避免整体停滞
    function setFrozen(uint256 a, bool v) external {
        vm.prank(compliance);
        try equity.setFrozen(actor(a % 10), v) {
            ++hits["freeze"];
        } catch {}
    }

    function recover(uint256 a, uint256 b) external {
        address old = _holder(a);
        address fresh = actor(b);
        vm.prank(compliance);
        try equity.proposeRecovery(old, fresh, "x") returns (uint256 id) {
            vm.prank(gov);
            try equity.executeForcedRequest(id) {
                ++hits["recover"];
            } catch {
                // 恢复没有完成时解冻,避免无效提案冻结全部账户
                vm.prank(compliance);
                equity.setFrozen(old, false);
            }
        } catch {}
    }

    /// @dev 第 i 和 i+55 个地址属于同一投资人,直接选中成对地址以保证恢复路径被走到
    function recoverPair(uint256 a) external {
        uint256 i = a % 55;
        this.recover(i, i + 55);
    }

    function forcedTransfer(uint256 f, uint256 t, uint256 a) external {
        address from = _holder(f);
        uint256 amount = _amount(from, a);
        vm.prank(compliance);
        try equity.proposeForcedTransfer(from, actor(t), amount, "x") returns (uint256 id) {
            vm.prank(gov);
            try equity.executeForcedRequest(id) {
                ++hits["forced"];
            } catch (bytes memory e) {
                _noteCap(e);
            }
        } catch {}
    }

    function _legal(uint256 price) private view returns (bool) {
        uint256 diff = price > ghostNav ? price - ghostNav : ghostNav - price;
        return diff * 10_000 <= ghostNav * ghostBand;
    }

    function _noteCap(bytes memory e) private {
        if (bytes4(e) != EquityToken.TransferRejected.selector) return;
        uint8 reason;
        assembly {
            reason := mload(add(e, 0x24))
        }
        if (reason == uint8(EquityToken.Reason.HolderCapReached)) ++hits["capRejected"];
    }
}

abstract contract InvariantsBase is Base {
    Handler internal handler;

    function _mode() internal pure virtual returns (EquityToken.CountMode);

    function setUp() public {
        _deploy(_mode(), new MockVoucher());
        // 110 个地址、55 名投资人,每人两个地址。两种口径下都多于 50,能触及上限
        for (uint256 i; i < 110; ++i) {
            _register(holder(i + 1), bytes32(i % 55 + 1));
        }
        _genesis(48);
        _publishNav(NAV);
        for (uint256 i; i < 110; ++i) {
            _fund(holder(i + 1));
        }
        _enableDirect();
        handler = new Handler(registry, equity, oracle, market, [gov, compliance, submitter, reviewer], NAV);
        targetContract(address(handler));
    }

    function invariant_holderCap() public view {
        assertLe(equity.activeHolderCount(), equity.maxHolders());
        assertLe(equity.maxHolders(), 50);
    }

    /// 从余额独立清点人数,与合约计数对比
    function invariant_countMatchesBalances() public view {
        uint256 addresses;
        uint256 investors;
        uint256 sum;
        for (uint256 i = 1; i <= 55; ++i) {
            uint256 a = equity.balanceOf(holder(i));
            uint256 b = equity.balanceOf(holder(i + 55));
            sum += a + b;
            if (a > 0) ++addresses;
            if (b > 0) ++addresses;
            if (a + b > 0) ++investors;
        }
        assertEq(sum, equity.totalSupply());
        assertEq(sum, SUPPLY);
        assertEq(equity.holders().length, addresses);
        assertEq(equity.activeHolderCount(), _mode() == EquityToken.CountMode.ByAddress ? addresses : investors);
    }

    /// 锁定数量等于未关闭挂单的剩余数量之和,且不超过余额
    function invariant_locksMatchOpenOrders() public view {
        uint256[110] memory locked;
        for (uint256 id; id < market.orderCount(); ++id) {
            ShareMarket.Order memory o = market.order(id);
            if (o.status == ShareMarket.Status.Open) locked[uint160(o.seller) - 0x10001] += o.remaining;
        }
        for (uint256 i; i < 110; ++i) {
            address a = holder(i + 1);
            assertEq(equity.lockedBalance(a), locked[i]);
            assertLe(locked[i], equity.balanceOf(a));
        }
    }

    function invariant_noTradeOutOfBandOrDuringNotice() public view {
        assertFalse(handler.illegalTrade());
    }

    function invariant_frozenSharesNeverMoveNormally() public view {
        assertFalse(handler.frozenMoved());
    }

    function invariant_marketHoldsNothing() public view {
        assertEq(equity.balanceOf(address(market)), 0);
        assertEq(usd.balanceOf(address(market)), 0);
    }
}

contract InvariantsByAddress is InvariantsBase {
    function _mode() internal pure override returns (EquityToken.CountMode) {
        return EquityToken.CountMode.ByAddress;
    }
}

contract InvariantsByInvestor is InvariantsBase {
    function _mode() internal pure override returns (EquityToken.CountMode) {
        return EquityToken.CountMode.ByInvestor;
    }
}
