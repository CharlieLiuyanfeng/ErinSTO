// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.24;

import {Market} from "./Base.t.sol";
import {ICaseController} from "../src/interfaces/ICaseController.sol";
import {ICorporateActions} from "../src/interfaces/ICorporateActions.sol";
import {IIdentityRegistry} from "../src/interfaces/IIdentityRegistry.sol";
import {INavOracle} from "../src/interfaces/INavOracle.sol";
import {IShareExchange} from "../src/interfaces/IShareExchange.sol";
import {IShareholderMeeting} from "../src/interfaces/IShareholderMeeting.sol";
import {IShareToken} from "../src/interfaces/IShareToken.sol";

contract CaseControllerTest is Market {
    address internal fresh = vm.addr(400_001);

    function setUp() public {
        _open(50);
        _newcomer(60);
        _newcomer(61);
    }

    function _execute(bytes32 caseId) internal {
        vm.prank(p.governance);
        cases.executeCase(caseId);
    }

    function _proposeForced(uint256 from, address[] memory to, uint256[] memory amounts) internal returns (bytes32) {
        vm.prank(p.compliance);
        return cases.proposeForcedTransfer(w(from), to, amounts, WHY);
    }

    function _pair(address a, address b) internal pure returns (address[] memory v) {
        v = new address[](2);
        (v[0], v[1]) = (a, b);
    }

    function _amounts(uint256 a, uint256 b) internal pure returns (uint256[] memory v) {
        v = new uint256[](2);
        (v[0], v[1]) = (a, b);
    }

    function test_TC_H15_replaceWallet_movesEverything() public {
        vm.prank(p.compliance);
        bytes32 pledgeCase = cases.proposePledge(w(1), 300, keccak256("bank"), WHY);
        _execute(pledgeCase);
        _freezeAmount(1, 200);
        uint256 o = _order(1, 100, PAR);

        vm.prank(p.compliance);
        bytes32 caseId = cases.proposeReplaceWallet(w(1), fresh, WHY);
        // 提议后旧钱包立即停用,原挂单也不能成交
        _expectReject(IShareToken.TransferCode.SenderNotEligible, w(1), w(2), 1);
        _fill(2, o, 1);
        _execute(caseId);

        assertEq(token.balanceOf(w(1)), 0);
        assertEq(token.balanceOf(fresh), 1000);
        assertEq(token.holderCount(), 50);
        assertEq(token.totalSupply(), SUPPLY);
        (uint256 locked, uint256 pledged, uint256 frozen) = token.encumbrancesOf(fresh);
        assertEq(locked, 0);
        assertEq(pledged, 300);
        assertEq(frozen, 200);
        assertEq(uint8(exchange.orderStatus(o)), uint8(IShareExchange.OrderStatus.Cancelled));
        assertFalse(registry.canReceive(w(1)));
        vm.prank(p.compliance);
        bytes32 release = cases.proposeReleasePledge(pledgeCase, 300, WHY);
        _execute(release);
        assertEq(token.availableOf(fresh), 800);
    }

    function test_replaceWallet_worksWithFiveWallets_andReject() public {
        for (uint256 i; i < 4; ++i) {
            vm.prank(p.compliance);
            bytes32 b = cases.proposeBindWallet(id(1), vm.addr(300_000 + i), WHY);
            _execute(b);
        }
        vm.prank(p.compliance);
        bytes32 caseId = cases.proposeReplaceWallet(w(1), fresh, WHY);
        vm.prank(p.compliance);
        vm.expectRevert(abi.encodeWithSelector(ICaseController.WalletUnderReplacement.selector, w(1)));
        cases.proposeReplaceWallet(w(1), fresh, WHY);
        vm.prank(p.compliance);
        cases.rejectCase(caseId);
        assertTrue(registry.canSend(w(1))); // 驳回后恢复
        vm.prank(p.compliance);
        caseId = cases.proposeReplaceWallet(w(1), fresh, WHY);
        _execute(caseId);
        assertEq(registry.walletsOf(id(1)).length, 5);
    }

    function test_TC_H16_newWalletOfAnotherHolder() public {
        vm.prank(p.compliance);
        bytes32 caseId = cases.proposeReplaceWallet(w(1), w(2), WHY);
        vm.expectRevert(abi.encodeWithSelector(IIdentityRegistry.WalletAlreadyBound.selector, w(2)));
        _execute(caseId);
    }

    function test_TC_H19_forcedPartialToNewcomerAtCap() public {
        address[] memory to = new address[](1);
        uint256[] memory v = new uint256[](1);
        (to[0], v[0]) = (w(60), 1);
        bytes32 caseId = _proposeForced(1, to, v);
        _expectReject(IShareToken.TransferCode.HolderCapExceeded, address(0), address(0), 0);
        _execute(caseId);
    }

    function test_TC_G09_G10_G11_estate() public {
        _freeze(1);
        _restrict(1, IIdentityRegistry.InvestorStatus.Estate);
        bytes32 two = _proposeForced(1, _pair(w(60), w(61)), _amounts(500, 500));
        _expectReject(IShareToken.TransferCode.HolderCapExceeded, address(0), address(0), 0);
        _execute(two);
        assertEq(token.balanceOf(w(1)), 1000);
        // 新人在前、现有股东在后:中途会短暂多一人,按净结果应当成功
        _execute(_proposeForced(1, _pair(w(60), w(2)), _amounts(500, 500)));
        assertEq(token.holderCount(), 50);
        assertEq(token.balanceOf(w(60)), 500);
    }

    function test_TC_G12_pledge() public {
        vm.prank(p.compliance);
        bytes32 caseId = cases.proposePledge(w(1), 600, keccak256("bank"), WHY);
        _execute(caseId);
        _expectReject(IShareToken.TransferCode.InsufficientAvailable, w(1), address(0), 401);
        _order(1, 401, PAR);
        _order(1, 400, PAR);
        // 质押部分不能被强制划转
        address[] memory to = new address[](1);
        uint256[] memory v = new uint256[](1);
        (to[0], v[0]) = (w(2), 401);
        bytes32 forced = _proposeForced(1, to, v);
        _expectReject(IShareToken.TransferCode.InsufficientAvailable, w(1), w(2), 401);
        _execute(forced);
    }

    function test_TC_G13_freezeCancelsOrdersForGood() public {
        uint256 o = _order(1, 500, PAR);
        _freeze(1);
        assertEq(uint8(exchange.orderStatus(o)), uint8(IShareExchange.OrderStatus.Cancelled));
        _expectReject(IShareToken.TransferCode.SenderFrozen, w(1), address(0), 1);
        _order(1, 1, PAR);
        uint256 o2 = _order(2, 1, PAR);
        _expectReject(IShareToken.TransferCode.ReceiverFrozen, w(2), w(1), 1);
        _fill(1, o2, 1);
        vm.prank(p.compliance);
        bytes32 caseId = cases.proposeUnfreeze(id(1), address(0), 0, WHY);
        _execute(caseId);
        assertEq(uint8(exchange.orderStatus(o)), uint8(IShareExchange.OrderStatus.Cancelled));
        _order(1, 1, PAR);
    }

    function test_TC_G14_partialFreeze() public {
        _order(1, 900, PAR);
        _freezeAmount(1, 300);
        assertEq(token.availableOf(w(1)), 700);
        vm.startPrank(p.compliance);
        vm.expectRevert(ICaseController.InvalidCase.selector); // 不能用冻结来调低
        cases.proposeFreeze(id(1), w(1), 100, WHY);
        bytes32 caseId = cases.proposeUnfreeze(id(1), w(1), 100, WHY);
        vm.stopPrank();
        _execute(caseId);
        assertEq(token.availableOf(w(1)), 900);
    }

    function test_forcedTransferConsumesFrozen() public {
        _freezeAmount(1, 1000);
        address[] memory to = new address[](1);
        uint256[] memory v = new uint256[](1);
        (to[0], v[0]) = (w(2), 400);
        _execute(_proposeForced(1, to, v));
        (,, uint256 frozen) = token.encumbrancesOf(w(1));
        assertEq(frozen, 600);
    }

    function test_TC_G16_complianceCannotExecute_orSelfApprove() public {
        address[] memory to = new address[](1);
        uint256[] memory v = new uint256[](1);
        (to[0], v[0]) = (w(2), 1);
        bytes32 caseId = _proposeForced(1, to, v);
        _expectUnauthorized(p.compliance);
        vm.prank(p.compliance);
        cases.executeCase(caseId);
        _expectUnauthorized(p.compliance);
        vm.prank(p.compliance);
        token.forcedTransfer(w(1), to, v, caseId);
        _expectUnauthorized(p.governance); // 治理也不能绕过案件流程
        vm.prank(p.governance);
        token.forcedTransfer(w(1), to, v, caseId);
    }

    function test_caseTiming() public {
        vm.prank(p.governance);
        cases.setCaseTiming(1 days, 2 days);
        vm.prank(p.compliance);
        bytes32 caseId = cases.proposeBindWallet(id(1), fresh, WHY);
        vm.expectRevert(abi.encodeWithSelector(ICaseController.TooEarly.selector, uint64(block.timestamp + 1 days)));
        _execute(caseId);
        skip(3 days);
        vm.expectRevert(
            abi.encodeWithSelector(
                ICaseController.CaseNotExecutable.selector, caseId, ICaseController.CaseStatus.Expired
            )
        );
        _execute(caseId);
    }

    /// 复核前股东的挂单、成交和出金都不受影响;复核后才撤单并冻结
    function test_freezeHasNoEffectBeforeReview() public {
        uint256 o = _order(1, 500, PAR);
        bytes32 whole = _proposeFreeze(1, address(0), 0);
        bytes32 part = _proposeFreeze(1, w(1), 300);
        assertFalse(token.isInvestorFrozen(id(1)));
        assertEq(token.availableOf(w(1)), 500);
        _fill(2, o, 100);
        _order(1, 10, PAR);
        vm.prank(w(1));
        voucher.requestWithdrawal(1);

        _review(part);
        assertEq(uint8(exchange.orderStatus(o)), uint8(IShareExchange.OrderStatus.Cancelled));
        assertEq(token.availableOf(w(1)), 600);
        vm.expectEmit(address(cases));
        emit ICaseController.FreezeApproved(whole, id(1), address(0), 0);
        _review(whole);
        assertTrue(token.isInvestorFrozen(id(1)));
        assertEq(token.balanceOf(w(1)), 900); // 冻结不改变持股
    }

    /// 除合规官提交、审计方复核外,没有别的路径能冻结
    function test_freezeNeedsBothRoles() public {
        bytes32 caseId = _proposeFreeze(1, address(0), 0);
        address[4] memory others = [p.compliance, p.governance, p.treasurer, outsider];
        for (uint256 i; i < others.length; ++i) {
            _expectUnauthorized(others[i]);
            vm.prank(others[i]);
            cases.approveReview(caseId);
            _expectUnauthorized(others[i]);
            vm.prank(others[i]);
            token.setInvestorFrozen(id(1), true);
            _expectUnauthorized(others[i]);
            vm.prank(others[i]);
            token.setFrozenAmount(w(1), 1);
            _expectUnauthorized(others[i]);
            vm.prank(others[i]);
            registry.setInvestorStatus(id(1), IIdentityRegistry.InvestorStatus.Suspended);
        }
        // 治理不能用执行案件的入口代替审计方
        vm.expectRevert(abi.encodeWithSelector(ICaseController.WrongApprover.selector, caseId));
        _execute(caseId);
        // 审计方不能自己提交,也不能批准其他案件
        vm.startPrank(c.auditor);
        _expectUnauthorized(c.auditor);
        cases.proposeFreeze(id(2), address(0), 0, WHY);
        _expectUnauthorized(c.auditor);
        cases.executeCase(caseId);
        vm.stopPrank();
        vm.prank(p.compliance);
        bytes32 bind = cases.proposeBindWallet(id(1), fresh, WHY);
        vm.expectRevert(abi.encodeWithSelector(ICaseController.WrongApprover.selector, bind));
        _review(bind);
        vm.expectRevert(abi.encodeWithSelector(ICaseController.WrongApprover.selector, bind));
        vm.prank(c.auditor);
        cases.rejectReview(bind);
        assertFalse(token.isInvestorFrozen(id(1)));
    }

    function test_freezeRejectedWithdrawnOrExpiredNeverApplies() public {
        bytes32 rejected = _proposeFreeze(1, address(0), 0);
        vm.prank(c.auditor);
        cases.rejectReview(rejected);
        _expectClosed(rejected, ICaseController.CaseStatus.Rejected);
        bytes32 withdrawn = _proposeFreeze(1, address(0), 0);
        vm.prank(p.compliance);
        cases.rejectCase(withdrawn);
        _expectClosed(withdrawn, ICaseController.CaseStatus.Rejected);
        bytes32 expired = _proposeFreeze(1, address(0), 0);
        skip(30 days);
        _expectClosed(expired, ICaseController.CaseStatus.Expired);
        assertFalse(token.isInvestorFrozen(id(1)));
        bytes32 done = _proposeFreeze(1, address(0), 0);
        _review(done);
        _expectClosed(done, ICaseController.CaseStatus.Executed);
    }

    function _expectClosed(bytes32 caseId, ICaseController.CaseStatus status) internal {
        vm.expectRevert(abi.encodeWithSelector(ICaseController.CaseNotExecutable.selector, caseId, status));
        _review(caseId);
    }

    function test_freezeInputsAndRecheckAtReview() public {
        vm.startPrank(p.compliance);
        vm.expectRevert(ICaseController.EvidenceRequired.selector);
        cases.proposeFreeze(id(1), address(0), 0, 0);
        vm.expectRevert(ICaseController.InvalidCase.selector); // 整户冻结不带数量
        cases.proposeFreeze(id(1), address(0), 1, WHY);
        vm.expectRevert(ICaseController.InvalidCase.selector); // 别人的钱包
        cases.proposeFreeze(id(1), w(2), 1, WHY);
        vm.expectRevert(ICaseController.InvalidCase.selector); // 未登记的股东
        cases.proposeFreeze(id(99), address(0), 0, WHY);
        vm.stopPrank();
        // 两份重复的提交只有一份能通过
        bytes32 a = _proposeFreeze(2, address(0), 0);
        bytes32 b = _proposeFreeze(2, address(0), 0);
        _review(a);
        vm.expectRevert(ICaseController.InvalidCase.selector);
        _review(b);
        // 复核前换了钱包:旧提交不能落到已退役的钱包上
        bytes32 part = _proposeFreeze(1, w(1), 100);
        vm.prank(p.compliance);
        bytes32 replace = cases.proposeReplaceWallet(w(1), fresh, WHY);
        _execute(replace);
        vm.expectRevert(ICaseController.InvalidCase.selector);
        _review(part);
    }

    /// 限制资格与冻结效果相同,走同一流程;恢复正常不需要复核
    /// 缩短 KYC 有效期会挡住买入和优先认购,合规官不能单独做
    function test_shorteningKycNeedsReview() public {
        uint64 soon = uint64(block.timestamp + 1 days);
        vm.startPrank(p.compliance);
        vm.expectRevert(abi.encodeWithSelector(IIdentityRegistry.KycExpiryShortened.selector, id(1), 0, soon));
        registry.updateKyc(id(1), soon, WHY); // 原来不过期
        _expectUnauthorized(p.compliance);
        registry.shortenKyc(id(1), soon, WHY);
        vm.expectRevert(ICaseController.InvalidCase.selector);
        cases.proposeShortenKyc(id(1), 0, WHY, WHY); // 没有缩短
        vm.expectRevert(ICaseController.InvalidCase.selector);
        cases.proposeShortenKyc(id(1), soon, 0, WHY);
        vm.expectRevert(ICaseController.EvidenceRequired.selector);
        cases.proposeShortenKyc(id(1), soon, WHY, 0);
        bytes32 caseId = cases.proposeShortenKyc(id(1), soon, WHY, WHY);
        _expectUnauthorized(p.compliance);
        cases.approveReview(caseId);
        vm.stopPrank();
        assertEq(registry.getInvestor(id(1)).kycExpiry, 0); // 复核前不变
        vm.expectRevert(abi.encodeWithSelector(ICaseController.WrongApprover.selector, caseId));
        _execute(caseId);
        _review(caseId);
        assertEq(registry.getInvestor(id(1)).kycExpiry, soon);
        assertTrue(registry.canReceive(w(1)));

        vm.startPrank(p.compliance);
        vm.expectRevert(abi.encodeWithSelector(IIdentityRegistry.KycExpiryShortened.selector, id(1), soon, soon - 1));
        registry.updateKyc(id(1), soon - 1, WHY);
        registry.updateKyc(id(1), soon, NAME); // 只换档案哈希
        registry.updateKyc(id(1), soon + 1, WHY);
        skip(2 days);
        assertFalse(registry.canReceive(w(1)));
        registry.updateKyc(id(1), uint64(block.timestamp + 1), WHY); // 已过期的续期
        registry.updateKyc(id(1), 0, WHY);
        vm.stopPrank();
        assertTrue(registry.canReceive(w(1)));
    }

    function test_shortenKycRecheckedAtReview() public {
        uint64 t = uint64(block.timestamp);
        _shortenKyc(1, t + 20 days);
        vm.prank(p.compliance);
        bytes32 caseId = cases.proposeShortenKyc(id(1), t + 10 days, WHY, WHY);
        _shortenKyc(1, t + 5 days); // 另一份先获批准,原提交不再是缩短
        vm.expectRevert(ICaseController.InvalidCase.selector);
        _review(caseId);
        assertEq(registry.getInvestor(id(1)).kycExpiry, t + 5 days);
    }

    function test_restrictStatusNeedsReview() public {
        vm.startPrank(p.compliance);
        vm.expectRevert(ICaseController.InvalidCase.selector);
        cases.proposeRestrictStatus(id(1), IIdentityRegistry.InvestorStatus.Active, WHY);
        bytes32 caseId = cases.proposeRestrictStatus(id(1), IIdentityRegistry.InvestorStatus.Suspended, WHY);
        vm.stopPrank();
        assertTrue(registry.canSend(w(1)));
        _review(caseId);
        assertFalse(registry.canSend(w(1)));
        _freeze(1);
        vm.prank(p.compliance);
        cases.restoreStatus(id(1));
        assertTrue(registry.canSend(w(1)));
        assertTrue(token.isInvestorFrozen(id(1))); // 恢复资格不等于解冻
    }

    /// 限制卖出时撤单并退回其他股东的认购款;移出白名单的仍可卖出,卖单保留
    function test_restrictStatusCancelsOrders() public {
        _enableRofr();
        uint256 a = _order(1, 10, PAR);
        uint256 b = _order(3, 10, PAR);
        uint256 e = _order(4, 10, PAR);
        uint256 cash = voucher.availableOf(id(2));
        vm.startPrank(w(2));
        exchange.subscribeRofr(a, 10);
        exchange.subscribeRofr(b, 10);
        exchange.subscribeRofr(e, 10);
        vm.stopPrank();
        _restrict(1, IIdentityRegistry.InvestorStatus.Suspended);
        _restrict(3, IIdentityRegistry.InvestorStatus.Estate);
        assertEq(uint8(exchange.orderStatus(a)), uint8(IShareExchange.OrderStatus.Cancelled));
        assertEq(uint8(exchange.orderStatus(b)), uint8(IShareExchange.OrderStatus.Cancelled));
        assertEq(voucher.availableOf(id(2)), cash - 10 * PAR);
        (uint256 locked,,) = token.encumbrancesOf(w(1));
        assertEq(locked, 0);

        _restrict(4, IIdentityRegistry.InvestorStatus.Revoked);
        skip(7 days);
        exchange.allocateRofr(e);
        assertEq(uint8(exchange.orderStatus(e)), uint8(IShareExchange.OrderStatus.Filled));
    }

    /// 被限制的人自己的认购也一并撤销,不影响同一挂单的其他认购者
    function test_restrictStatusReleasesOwnSubscription() public {
        _enableRofr();
        uint256 o = _order(1, 10, PAR);
        uint256 cash = voucher.availableOf(id(2));
        vm.prank(w(2));
        exchange.subscribeRofr(o, 10);
        vm.prank(w(3));
        exchange.subscribeRofr(o, 10);
        _restrict(2, IIdentityRegistry.InvestorStatus.Suspended);
        assertEq(voucher.availableOf(id(2)), cash);
        skip(7 days);
        uint256 held = token.balanceOf(w(3));
        exchange.allocateRofr(o);
        assertEq(token.balanceOf(w(3)), held + 10);
    }

    /// 冻结要在一个区块内完成:最坏情况是卖方挂满 20 张单、每张都有 49 人认购
    function test_gas_freezeWorstCase() public {
        _enableRofr();
        for (uint256 k; k < 20; ++k) {
            uint256 o = _order(1, 1, PAR);
            for (uint256 i = 2; i <= 50; ++i) {
                vm.prank(w(i));
                exchange.subscribeRofr(o, 1);
            }
        }
        bytes32 caseId = _proposeFreeze(1, address(0), 0);
        vm.prank(c.auditor);
        uint256 g = gasleft();
        cases.approveReview(caseId);
        g -= gasleft();
        emit log_named_uint("freeze worst-case gas", g);
        assertEq(token.totalLocked(), 0);
        assertLt(g, 60_000_000);
    }
}

contract CorporateActionsTest is Market {
    function setUp() public {
        _open(3);
        _deposit(COMPANY, 1_000_000_000);
    }

    function _nav() internal view returns (INavOracle.PriceVersion memory) {
        return oracle.getVersion(oracle.currentVersion());
    }

    function _issue(uint256 firstId, uint256 n, uint256 each, uint256 price) internal {
        address[] memory wallets = new address[](n);
        bytes32[] memory ids = new bytes32[](n);
        uint256[] memory amounts = new uint256[](n);
        bytes[] memory sigs = new bytes[](n);
        for (uint256 i; i < n; ++i) {
            (wallets[i], ids[i], amounts[i]) = (w(firstId + i), id(firstId + i), each);
        }
        bytes32 r = _passIncrease(ids, amounts, price);
        for (uint256 i; i < n; ++i) {
            sigs[i] = _subscription(firstId + i, each, price, r);
        }
        vm.prank(p.governance);
        corporate.issueForCash(wallets, amounts, price, r, sigs);
    }

    /// @dev 只给一名投资人额度的增资决议
    function _passOne(uint256 i, uint256 amount, uint256 price) internal returns (bytes32) {
        bytes32[] memory ids = new bytes32[](1);
        uint256[] memory amounts = new uint256[](1);
        (ids[0], amounts[0]) = (id(i), amount);
        return _passIncrease(ids, amounts, price);
    }

    function _consent(uint256 i, uint256 amount, uint256 price, bytes32 r) internal view returns (bytes memory) {
        (uint8 v, bytes32 a, bytes32 b) = vm.sign(100_000 + i, corporate.buybackDigest(w(i), amount, price, r));
        return abi.encodePacked(a, b, v);
    }

    function _buyback(uint256 i, uint256 amount, uint256 price) internal {
        bytes32 r = _passBuyback(i, amount, price);
        bytes memory sig = _consent(i, amount, price, r);
        vm.prank(p.governance);
        corporate.buyback(w(i), amount, price, r, sig);
    }

    function test_TC_G01_G02_issue() public {
        _deposit(id(1), 1_000_000_000);
        uint256 snap = vm.snapshotState();
        _issue(1, 1, 100_000, 1000);
        assertEq(token.totalSupply(), 1_100_000);
        assertEq(_nav().navPerToken, 10_000_000);
        vm.revertToState(snap);
        _issue(1, 1, 100_000, 800);
        assertEq(_nav().navPerToken, 9_818_181);
        assertEq(_nav().minPrice, 884);
        assertEq(_nav().maxPrice, 1079);
    }

    function _issueOne(address wallet, uint256 amount, uint256 price, bytes32 why, bytes[] memory sigs) internal {
        address[] memory wallets = new address[](1);
        uint256[] memory amounts = new uint256[](1);
        (wallets[0], amounts[0]) = (wallet, amount);
        vm.prank(p.governance);
        corporate.issueForCash(wallets, amounts, price, why, sigs);
    }

    /// 没有认购人本人对股数、价格和决议的签名,治理不能扣款
    function test_issueNeedsEachSubscribersSignature() public {
        uint256 cash = voucher.availableOf(id(1));
        bytes32 r = _passOne(1, 200, PAR);
        bytes32 r2 = _passOne(1, 200, PAR); // 条款相同的另一份决议
        bytes[] memory sigs = new bytes[](1);
        vm.expectRevert(ICorporateActions.InvalidConsent.selector);
        _issueOne(w(1), 100, PAR, r, sigs);
        sigs[0] = _subscription(2, 100, PAR, r); // 别人的签名
        vm.expectRevert(ICorporateActions.InvalidConsent.selector);
        _issueOne(w(1), 100, PAR, r, sigs);
        sigs[0] = _consent(1, 100, PAR, r); // 回购同意书不能当作认购
        vm.expectRevert(ICorporateActions.InvalidConsent.selector);
        _issueOne(w(1), 100, PAR, r, sigs);

        sigs[0] = _subscription(1, 100, PAR, r);
        vm.expectRevert(ICorporateActions.InvalidConsent.selector);
        _issueOne(w(1), 101, PAR, r, sigs);
        vm.expectRevert(ICorporateActions.InvalidConsent.selector);
        _issueOne(w(1), 100, PAR, r2, sigs);
        assertEq(voucher.availableOf(id(1)), cash);

        _issueOne(w(1), 100, PAR, r, sigs);
        assertEq(voucher.availableOf(id(1)), cash - 100 * PAR);
        vm.expectRevert(
            abi.encodeWithSelector(
                IShareholderMeeting.ResolutionNotUsable.selector, r, IShareholderMeeting.ResolutionState.Executed
            )
        );
        _issueOne(w(1), 100, PAR, r, sigs);
    }

    function test_issueLengthsMustMatch() public {
        vm.expectRevert(ICorporateActions.LengthMismatch.selector);
        _issueOne(w(1), 1, PAR, WHY, new bytes[](0));
        vm.expectRevert(ICorporateActions.LengthMismatch.selector);
        _issueOne(w(1), 1, PAR, WHY, new bytes[](2));
    }

    function testFuzz_issueSignatureBindsTerms(uint256 amount, uint256 price, uint256 signed) public {
        amount = bound(amount, 1, 1_000);
        price = bound(price, 1, 10_000);
        signed = bound(signed, 1, 1_000);
        bytes32 r = _passOne(1, 1_000, price);
        bytes[] memory sigs = new bytes[](1);
        sigs[0] = _subscription(1, signed, price, r);
        uint256 cash = voucher.availableOf(id(1));
        if (signed != amount) vm.expectRevert(ICorporateActions.InvalidConsent.selector);
        _issueOne(w(1), amount, price, r, sigs);
        assertEq(voucher.availableOf(id(1)), signed == amount ? cash - amount * price : cash);
    }

    /// 股东会给每个人的额度就是上限;价格必须一致;没有额度的人不能参加
    function testFuzz_issueWithinApprovedTerms(uint256 allotted, uint256 amount, uint256 price, uint256 who) public {
        allotted = bound(allotted, 1, 1_000);
        amount = bound(amount, 1, 1_100);
        price = bound(price, PAR - 1, PAR + 1);
        who = bound(who, 1, 2);
        bytes32 r = _passOne(1, allotted, PAR);
        bytes[] memory sigs = new bytes[](1);
        sigs[0] = _subscription(who, amount, price, r);
        uint256 supply = token.totalSupply();
        bool ok = who == 1 && price == PAR && amount <= allotted;
        if (!ok) vm.expectRevert(abi.encodeWithSelector(IShareholderMeeting.ResolutionMismatch.selector, r));
        _issueOne(w(who), amount, price, r, sigs);
        assertEq(token.totalSupply(), ok ? supply + amount : supply);
    }

    /// 同一人用两个钱包认购,合计不能超过额度
    function test_issueAllotmentSharedAcrossWallets() public {
        _bindSecond(1);
        bytes32 r = _passOne(1, 100, PAR);
        address[] memory wallets = new address[](2);
        uint256[] memory amounts = new uint256[](2);
        (wallets[0], wallets[1], amounts[0], amounts[1]) = (w(1), w2(1), 60, 41);
        vm.prank(p.governance);
        vm.expectRevert(abi.encodeWithSelector(IShareholderMeeting.ResolutionMismatch.selector, r));
        corporate.issueForCash(wallets, amounts, PAR, r, new bytes[](2));
        amounts[1] = 40;
        bytes[] memory sigs = new bytes[](2);
        sigs[0] = _subscription(1, 60, PAR, r);
        (uint8 v, bytes32 a, bytes32 b) = vm.sign(200_001, corporate.subscriptionDigest(w2(1), 40, PAR, r));
        sigs[1] = abi.encodePacked(a, b, v);
        vm.prank(p.governance);
        corporate.issueForCash(wallets, amounts, PAR, r, sigs);
        assertEq(token.balanceOfInvestor(id(1)), 1100);
    }

    /// 四种股本变动都不能没有决议,也不能借用别的事项的决议
    function test_everyActionNeedsMatchingResolution() public {
        bytes32 general = _pass(IShareholderMeeting.Matter.General, "");
        bytes32[2] memory bad = [WHY, general];
        address[] memory wallets = new address[](1);
        uint256[] memory amounts = new uint256[](1);
        (wallets[0], amounts[0]) = (w(1), 1);
        for (uint256 i; i < 2; ++i) {
            bytes memory err = i == 0
                ? abi.encodeWithSelector(
                    IShareholderMeeting.ResolutionNotUsable.selector, WHY, IShareholderMeeting.ResolutionState.Unknown
                )
                : abi.encodeWithSelector(IShareholderMeeting.ResolutionMismatch.selector, general);
            vm.startPrank(p.governance);
            vm.expectRevert(err);
            corporate.issueForCash(wallets, amounts, PAR, bad[i], new bytes[](1));
            vm.expectRevert(err);
            corporate.buyback(w(1), 1, PAR, bad[i], "");
            vm.expectRevert(err);
            corporate.reduceCapital(wallets, amounts, 1, bad[i]);
            vm.expectRevert(err);
            corporate.split(2, bad[i]);
            vm.stopPrank();
        }
        assertEq(token.totalSupply(), SUPPLY);
    }

    function test_buybackReductionSplitTermsAreExact() public {
        bytes32 r = _passBuyback(1, 10, PAR);
        bytes memory err = abi.encodeWithSelector(IShareholderMeeting.ResolutionMismatch.selector, r);
        vm.startPrank(p.governance);
        vm.expectRevert(err);
        corporate.buyback(w(2), 10, PAR, r, "");
        vm.expectRevert(err);
        corporate.buyback(w(1), 9, PAR, r, "");
        vm.expectRevert(err);
        corporate.buyback(w(1), 10, PAR + 1, r, "");
        vm.stopPrank();
        r = _pass(IShareholderMeeting.Matter.CapitalReduction, abi.encode(100_000, 100));
        uint256[] memory amounts = _three(100, 100, 99_801);
        vm.expectRevert(abi.encodeWithSelector(IShareholderMeeting.ResolutionMismatch.selector, r));
        _reduceWith(amounts, 100, r);
        amounts[2] = 99_800;
        vm.expectRevert(abi.encodeWithSelector(IShareholderMeeting.ResolutionMismatch.selector, r));
        _reduceWith(amounts, 101, r);
        _reduceWith(amounts, 100, r);
        r = _pass(IShareholderMeeting.Matter.Split, abi.encode(2));
        vm.prank(p.governance);
        vm.expectRevert(abi.encodeWithSelector(IShareholderMeeting.ResolutionMismatch.selector, r));
        corporate.split(3, r);
    }

    /// 拆股改变了每枚的含义,之前通过的股本决议不能再用
    function test_splitVoidsEarlierCapitalResolutions() public {
        bytes32 r = _passBuyback(1, 10, PAR);
        bytes32 general = _pass(IShareholderMeeting.Matter.General, "");
        bytes32 s = _pass(IShareholderMeeting.Matter.Split, abi.encode(2));
        vm.startPrank(p.governance);
        corporate.split(2, s);
        vm.expectRevert(
            abi.encodeWithSelector(
                IShareholderMeeting.ResolutionNotUsable.selector, r, IShareholderMeeting.ResolutionState.Voided
            )
        );
        corporate.buyback(w(1), 10, 500, r, "");
        vm.stopPrank();
        assertEq(uint8(meeting.resolutionState(general)), uint8(IShareholderMeeting.ResolutionState.Passed));
        _buyback(1, 10, 500);
    }

    function test_TC_G03_batchCap() public {
        _open(48);
        for (uint256 i = 60; i < 63; ++i) {
            _newcomer(i);
        }
        address[] memory wallets = new address[](3);
        uint256[] memory amounts = new uint256[](3);
        bytes[] memory sigs = new bytes[](3);
        bytes32[] memory ids = new bytes32[](3);
        for (uint256 i; i < 3; ++i) {
            (wallets[i], ids[i], amounts[i]) = (w(60 + i), id(60 + i), 1);
        }
        bytes32 r = _passIncrease(ids, amounts, PAR);
        for (uint256 i; i < 3; ++i) {
            sigs[i] = _subscription(60 + i, 1, PAR, r);
        }
        _expectReject(IShareToken.TransferCode.HolderCapExceeded, address(0), address(0), 0);
        vm.prank(p.governance);
        corporate.issueForCash(wallets, amounts, PAR, r, sigs);
        _issue(60, 2, 1, PAR);
        assertEq(token.holderCount(), 50);
    }

    function _reduce(uint256[] memory amounts) internal {
        _reduceWith(amounts, 100, _passReduction(amounts));
    }

    function _passReduction(uint256[] memory amounts) internal returns (bytes32) {
        uint256 total;
        for (uint256 i; i < amounts.length; ++i) {
            total += amounts[i];
        }
        return _pass(IShareholderMeeting.Matter.CapitalReduction, abi.encode(total, 100));
    }

    function _reduceWith(uint256[] memory amounts, uint256 paid, bytes32 r) internal {
        address[] memory wallets = new address[](amounts.length);
        for (uint256 i; i < amounts.length; ++i) {
            wallets[i] = w(i + 1);
        }
        vm.prank(p.governance);
        corporate.reduceCapital(wallets, amounts, paid, r);
    }

    function test_TC_G04_proportionalReduction() public {
        _deploy();
        _genesis(_three(333_333, 333_333, 333_334));
        _publishNav(NAV_TOTAL);
        _deposit(COMPANY, 100_000_000);
        _order(1, 333_333, PAR); // 自动撤销
        uint256 snap = vm.snapshotState();
        _reduce(_three(33_333, 33_333, 33_334));
        assertEq(token.balanceOf(w(1)), 300_000);
        assertEq(token.balanceOf(w(3)), 300_000);
        assertEq(_balance(id(1)), 3_333_300);
        vm.revertToState(snap);
        bytes32 r = _passReduction(_three(1, 66_665, 33_334));
        vm.expectRevert(abi.encodeWithSelector(ICorporateActions.NotProportional.selector, id(1), 1));
        _reduceWith(_three(1, 66_665, 33_334), 100, r);
    }

    function test_TC_G05_wouldZeroHolder() public {
        _deploy();
        uint256[] memory amounts = new uint256[](2);
        (amounts[0], amounts[1]) = (999_999, 1);
        _genesis(amounts);
        _publishNav(NAV_TOTAL);
        _deposit(COMPANY, 1_000_000_000);
        (amounts[0], amounts[1]) = (899_999, 1);
        bytes32 r = _passReduction(amounts);
        vm.expectRevert(abi.encodeWithSelector(ICorporateActions.WouldZeroHolder.selector, w(2)));
        _reduceWith(amounts, 100, r);
    }

    function test_TC_G06_G07_buyback() public {
        _deploy();
        _genesis(_three(50_000, 450_000, 500_000));
        _publishNav(NAV_TOTAL);
        _deposit(COMPANY, 1_000_000_000);
        _buyback(1, 50_000, 900);
        assertEq(token.holderCount(), 2);
        assertEq(token.totalSupply(), 950_000);
        assertEq(_nav().navPerToken, 10_052_631);
        assertEq(_nav().minPrice, 905);
        assertEq(_nav().maxPrice, 1105);
        assertEq(_balance(id(1)), 45_000_000);
        bytes32 r = _passBuyback(2, 950_000, 1000);
        bytes memory sig = _consent(2, 950_000, 1000, r);
        vm.prank(p.governance);
        vm.expectRevert(ICorporateActions.InvalidSupply.selector);
        corporate.buyback(w(2), 950_000, 1000, r, sig);
    }

    function test_TC_G08_buybackWhenExpired_andConsent() public {
        bytes32 r = _passBuyback(1, 10, 500);
        bytes memory sig = _consent(1, 10, 500, r);
        bytes memory other = _consent(1, 11, 500, r);
        vm.startPrank(p.governance);
        vm.expectRevert(abi.encodeWithSelector(INavOracle.PriceOutOfBand.selector, 500, 900, 1100));
        corporate.buyback(w(1), 10, 500, r, sig);
        skip(180 days);
        vm.expectRevert(ICorporateActions.InvalidConsent.selector);
        corporate.buyback(w(1), 10, 500, r, other);
        corporate.buyback(w(1), 10, 500, r, sig);
        vm.expectPartialRevert(IShareholderMeeting.ResolutionNotUsable.selector);
        corporate.buyback(w(1), 10, 500, r, sig);
        vm.stopPrank();
        vm.expectRevert(abi.encodeWithSelector(INavOracle.TradingUnavailable.selector, INavOracle.NavState.Expired));
        _order(1, 1, PAR);
    }

    function test_TC_G15_split() public {
        bytes32 r = _pass(IShareholderMeeting.Matter.Split, abi.encode(2));
        uint256 o = _order(1, 100, PAR);
        _freezeAmount(2, 10);
        vm.prank(p.compliance);
        bytes32 pledgeCase = cases.proposePledge(w(2), 20, keccak256("bank"), WHY);
        vm.startPrank(p.governance);
        cases.executeCase(pledgeCase);
        corporate.split(2, r);
        vm.stopPrank();
        assertEq(token.totalSupply(), 2_000_000);
        assertEq(token.balanceOfInvestor(id(1)), 2000);
        assertEq(_nav().navPerToken, 5_000_000);
        assertEq(_nav().minPrice, 450);
        assertEq(_nav().maxPrice, 550);
        assertEq(uint8(exchange.orderStatus(o)), uint8(IShareExchange.OrderStatus.Cancelled));
        (, uint256 pledged, uint256 frozen) = token.encumbrancesOf(w(2));
        assertEq(pledged, 40);
        assertEq(frozen, 20);
        (, uint256 amount,) = token.pledgeOf(pledgeCase);
        assertEq(amount, 40);
    }

    /// 名册按人计票,挂单和质押不影响表决权
    function test_TC_G17_votingRoll() public {
        _bindSecond(1);
        vm.prank(w(1));
        token.transfer(w2(1), 100);
        _order(1, 400, PAR);
        vm.prank(p.compliance);
        bytes32 caseId = cases.proposePledge(w(1), 300, keccak256("bank"), WHY);
        vm.prank(p.governance);
        cases.executeCase(caseId);
        skip(1);
        uint48 at = uint48(block.timestamp - 1);
        bytes32[] memory roll = token.holdersAt(at);
        assertEq(roll.length, 3);
        assertEq(token.balanceOfInvestorAt(id(1), at), 1000);
    }

    function test_companyWithdrawal() public {
        _expectUnauthorized(p.treasurer);
        vm.prank(p.treasurer);
        voucher.requestCompanyWithdrawal(1);
        vm.prank(p.governance);
        uint256 r = voucher.requestCompanyWithdrawal(1000);
        vm.prank(p.treasuryReviewer);
        voucher.completeWithdrawal(r, "x");
        assertEq(_balance(COMPANY), 1_000_000_000 - 1000);
    }
}
