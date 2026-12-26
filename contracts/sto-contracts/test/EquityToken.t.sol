// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.24;

import {IAccessControl} from "@openzeppelin/contracts/access/IAccessControl.sol";
import {Base} from "./Base.t.sol";
import {EquityToken} from "../src/EquityToken.sol";
import {IdentityRegistry} from "../src/IdentityRegistry.sol";
import {MockVoucher} from "./mocks/Mocks.sol";

contract EquityTokenTest is Base {
    address internal newcomer = holder(1000);

    function setUp() public {
        _deploy(EquityToken.CountMode.ByAddress, new MockVoucher());
        _register(newcomer);
    }

    // ------------------------------------------------ 发行

    function test_genesis_mintsFixedSupplyOnce() public {
        _genesis(50);
        assertEq(equity.totalSupply(), SUPPLY);
        assertEq(equity.activeHolderCount(), 50);
        assertEq(equity.holders().length, 50);
        address[] memory a = new address[](0);
        uint256[] memory v = new uint256[](0);
        vm.prank(gov);
        vm.expectRevert(EquityToken.GenesisAlreadyDone.selector);
        equity.genesisMint(a, v);
    }

    function test_genesis_revertsWith51Holders() public {
        address[] memory a = new address[](51);
        uint256[] memory v = new uint256[](51);
        for (uint256 i; i < 51; ++i) {
            a[i] = holder(i + 1);
            v[i] = i == 50 ? SUPPLY - 50 : 1;
            _register(a[i]);
        }
        _expectReject(EquityToken.Reason.HolderCapReached, address(0), a[50], v[50]);
        vm.prank(gov);
        equity.genesisMint(a, v);
    }

    function test_genesis_revertsOnWrongTotalOrUnverified() public {
        address[] memory a = new address[](1);
        uint256[] memory v = new uint256[](1);
        a[0] = newcomer;
        v[0] = SUPPLY - 1;
        vm.prank(gov);
        vm.expectRevert(abi.encodeWithSelector(EquityToken.GenesisSupplyMismatch.selector, SUPPLY, SUPPLY - 1));
        equity.genesisMint(a, v);

        a[0] = outsider;
        _expectReject(EquityToken.Reason.RecipientNotVerified, address(0), outsider, SUPPLY - 1);
        vm.prank(gov);
        equity.genesisMint(a, v);
    }

    function test_genesis_rejectsDuplicateHolder() public {
        address[] memory a = new address[](2);
        uint256[] memory v = new uint256[](2);
        (a[0], a[1]) = (newcomer, newcomer);
        (v[0], v[1]) = (1, SUPPLY - 1);
        vm.prank(gov);
        vm.expectRevert(abi.encodeWithSelector(EquityToken.DuplicateHolder.selector, newcomer));
        equity.genesisMint(a, v);
    }

    // ------------------------------------------------ 直接转账与名额

    function test_directTransfer_disabledByDefault_exceptOwnWallets() public {
        _genesis(2);
        address second = _registerReplacementFor(holder(1));
        vm.prank(holder(1));
        equity.transfer(second, 1);
        assertEq(equity.balanceOf(second), 1);
        _expectReject(EquityToken.Reason.DirectTransferDisabled, holder(1), holder(2), 1);
        vm.prank(holder(1));
        equity.transfer(holder(2), 1);
    }

    function test_transfer_updatesCountOnZeroCrossings() public {
        _genesis(3);
        _enableDirect();
        vm.startPrank(holder(1));
        equity.transfer(newcomer, 400);
        assertEq(equity.activeHolderCount(), 4);
        equity.transfer(newcomer, 600);
        assertEq(equity.activeHolderCount(), 3);
        vm.stopPrank();
        assertEq(equity.balanceOf(newcomer), 1000);
    }

    function test_selfAndZeroTransfer_doNotChangeCount() public {
        _genesis(50);
        _enableDirect();
        vm.startPrank(holder(1));
        equity.transfer(holder(1), 1000);
        equity.transfer(newcomer, 0);
        vm.stopPrank();
        assertEq(equity.activeHolderCount(), 50);
        assertEq(equity.balanceOf(holder(1)), 1000);
        assertEq(equity.holders().length, 50);
    }

    function test_cap_51stRejected_thenReleasedSlotReused() public {
        _genesis(50);
        _enableDirect();
        _expectReject(EquityToken.Reason.HolderCapReached, holder(1), newcomer, 1);
        vm.prank(holder(1));
        equity.transfer(newcomer, 1);

        vm.prank(holder(1));
        equity.transfer(holder(2), 1000); // 清仓,释放名额
        assertEq(equity.activeHolderCount(), 49);

        vm.prank(holder(2));
        equity.transfer(newcomer, 1);
        assertEq(equity.activeHolderCount(), 50);
    }

    function test_cap_fullExitToNewcomer_dependsOnSwitch() public {
        _genesis(50);
        _enableDirect();
        vm.prank(gov);
        equity.setReplacementAllowed(false);
        _expectReject(EquityToken.Reason.HolderCapReached, holder(1), newcomer, 1000);
        vm.prank(holder(1));
        equity.transfer(newcomer, 1000);

        vm.prank(gov);
        equity.setReplacementAllowed(true);
        _expectReject(EquityToken.Reason.HolderCapReached, holder(1), newcomer, 999); // 没有清仓,仍拒绝
        vm.prank(holder(1));
        equity.transfer(newcomer, 999);
        vm.prank(holder(1));
        equity.transfer(newcomer, 1000);
        assertEq(equity.activeHolderCount(), 50);
        assertEq(equity.holders().length, 50);
    }

    function test_transferFrom_usesSameChecks() public {
        _genesis(50);
        _enableDirect();
        vm.prank(holder(1));
        equity.approve(outsider, 1000);
        _expectReject(EquityToken.Reason.HolderCapReached, holder(1), newcomer, 1);
        vm.prank(outsider);
        equity.transferFrom(holder(1), newcomer, 1);
        vm.prank(outsider);
        equity.transferFrom(holder(1), holder(2), 1);
        assertEq(equity.balanceOf(holder(2)), 1001);
    }

    function test_whitelist_blocksRecipient_butLapsedHolderCanSell() public {
        _genesis(2);
        _enableDirect();
        _expectReject(EquityToken.Reason.RecipientNotVerified, holder(1), outsider, 1);
        vm.prank(holder(1));
        equity.transfer(outsider, 1);

        vm.prank(compliance);
        registry.setVerified(holder(1), false);
        vm.prank(holder(1));
        equity.transfer(holder(2), 1);
        _expectReject(EquityToken.Reason.RecipientNotVerified, holder(2), holder(1), 1);
        vm.prank(holder(2));
        equity.transfer(holder(1), 1);
    }

    function test_registry_investorCannotBeRebound() public {
        vm.startPrank(compliance);
        vm.expectRevert(abi.encodeWithSelector(IdentityRegistry.AlreadyRegistered.selector, newcomer));
        registry.register(newcomer, WHY);
        vm.expectRevert(abi.encodeWithSelector(IdentityRegistry.NotRegistered.selector, outsider));
        registry.setVerified(outsider, true);
    }

    function test_freeze_blocksBothDirections_andUnfreezeRestores() public {
        _genesis(2);
        _enableDirect();
        vm.prank(compliance);
        equity.setFrozen(holder(1), true);
        assertEq(equity.activeHolderCount(), 2); // 冻结不影响人数

        _expectReject(EquityToken.Reason.SenderFrozen, holder(1), holder(2), 1);
        vm.prank(holder(1));
        equity.transfer(holder(2), 1);
        _expectReject(EquityToken.Reason.RecipientFrozen, holder(2), holder(1), 1);
        vm.prank(holder(2));
        equity.transfer(holder(1), 1);

        vm.prank(compliance);
        equity.setFrozen(holder(1), false);
        vm.prank(holder(1));
        equity.transfer(holder(2), 1);
    }

    // ------------------------------------------------ 恢复与强制划转

    function _registerReplacementFor(address old) internal returns (address fresh) {
        fresh = holder(2000);
        _register(fresh, registry.investorOf(old));
    }

    function test_recovery_atFullCap_keepsCountAndRetiresOld() public {
        _genesis(50);
        address fresh = _registerReplacementFor(holder(1));
        vm.prank(compliance);
        uint256 id = equity.proposeRecovery(holder(1), fresh, WHY);
        assertTrue(equity.frozen(holder(1)));
        vm.prank(gov);
        equity.executeForcedRequest(id);

        assertEq(equity.balanceOf(holder(1)), 0);
        assertEq(equity.balanceOf(fresh), 1000);
        assertEq(equity.activeHolderCount(), 50);
        assertEq(equity.totalSupply(), SUPPLY);

        vm.startPrank(compliance);
        vm.expectRevert(abi.encodeWithSelector(EquityToken.AccountRetired.selector, holder(1)));
        equity.setFrozen(holder(1), false);
        vm.expectRevert(abi.encodeWithSelector(EquityToken.AccountRetired.selector, holder(1)));
        equity.proposeRecovery(holder(1), fresh, WHY);
        vm.stopPrank();

        vm.prank(gov);
        vm.expectRevert(abi.encodeWithSelector(EquityToken.RequestNotPending.selector, id));
        equity.executeForcedRequest(id);
    }

    function test_recovery_requiresSameInvestorAndTwoParties() public {
        _genesis(2);
        vm.prank(compliance);
        vm.expectRevert(abi.encodeWithSelector(EquityToken.InvestorMismatch.selector, holder(1), newcomer));
        equity.proposeRecovery(holder(1), newcomer, WHY);

        address fresh = _registerReplacementFor(holder(1));
        bytes32 role = equity.COMPLIANCE_AGENT_ROLE();
        vm.startPrank(gov);
        equity.grantRole(role, gov);
        uint256 id = equity.proposeRecovery(holder(1), fresh, WHY);
        vm.expectRevert(EquityToken.SelfApproval.selector); // 同一账户即使兼有两个角色也不能自批
        equity.executeForcedRequest(id);
        vm.stopPrank();
    }

    function test_recovery_waitsForOpenOrdersToBeCancelled() public {
        _genesis(2);
        _publishNav(NAV);
        uint256 orderId = _order(holder(1), 300, NAV);
        address fresh = _registerReplacementFor(holder(1));
        vm.prank(compliance);
        uint256 id = equity.proposeRecovery(holder(1), fresh, WHY);

        vm.prank(gov);
        vm.expectRevert(abi.encodeWithSelector(EquityToken.OpenOrdersExist.selector, holder(1), 300));
        equity.executeForcedRequest(id);

        vm.prank(compliance);
        market.cancelOrder(orderId);
        vm.prank(gov);
        equity.executeForcedRequest(id);
        assertEq(equity.balanceOf(fresh), 1000);
    }

    function test_forcedTransfer_worksFromFrozen_butCapAndWhitelistStillApply() public {
        _genesis(50);
        vm.startPrank(compliance);
        equity.setFrozen(holder(1), true);
        uint256 partialId = equity.proposeForcedTransfer(holder(1), newcomer, 1, WHY);
        uint256 badId = equity.proposeForcedTransfer(holder(1), outsider, 1000, WHY);
        uint256 fullId = equity.proposeForcedTransfer(holder(1), newcomer, 1000, WHY);
        vm.stopPrank();

        vm.startPrank(gov);
        _expectReject(EquityToken.Reason.HolderCapReached, holder(1), newcomer, 1);
        equity.executeForcedRequest(partialId);
        _expectReject(EquityToken.Reason.RecipientNotVerified, holder(1), outsider, 1000);
        equity.executeForcedRequest(badId);
        equity.executeForcedRequest(fullId); // 清仓划转,人数不变
        vm.stopPrank();
        assertEq(equity.activeHolderCount(), 50);
        assertEq(equity.balanceOf(newcomer), 1000);
    }

    function test_cancelForcedRequest() public {
        _genesis(2);
        vm.prank(compliance);
        uint256 id = equity.proposeForcedTransfer(holder(1), holder(2), 1, WHY);
        vm.prank(outsider);
        vm.expectRevert();
        equity.cancelForcedRequest(id);
        vm.prank(gov);
        equity.cancelForcedRequest(id);
        assertEq(uint8(equity.forcedRequest(id).status), uint8(EquityToken.RequestStatus.Cancelled));
        vm.prank(gov);
        vm.expectRevert(abi.encodeWithSelector(EquityToken.RequestNotPending.selector, id));
        equity.executeForcedRequest(id);
    }

    // ------------------------------------------------ 参数与权限

    function test_setMaxHolders_bounds() public {
        _genesis(10);
        vm.startPrank(gov);
        vm.expectRevert(abi.encodeWithSelector(EquityToken.MaxHoldersOutOfRange.selector, 51));
        equity.setMaxHolders(51);
        vm.expectRevert(abi.encodeWithSelector(EquityToken.MaxHoldersOutOfRange.selector, 9));
        equity.setMaxHolders(9);
        equity.setMaxHolders(10);
        equity.setDirectTransferEnabled(true);
        vm.stopPrank();
        _expectReject(EquityToken.Reason.HolderCapReached, holder(1), newcomer, 1);
        vm.prank(holder(1));
        equity.transfer(newcomer, 1);
    }

    function _expectMissingRole(address who, bytes32 role) internal {
        vm.expectRevert(abi.encodeWithSelector(IAccessControl.AccessControlUnauthorizedAccount.selector, who, role));
    }

    function test_unauthorizedCallersRejected() public {
        _genesis(2);
        bytes32 g = equity.GOVERNANCE_ROLE();
        bytes32 c = equity.COMPLIANCE_AGENT_ROLE();
        bytes32 m = equity.MARKET_ROLE();

        vm.startPrank(compliance); // 合规官不能动治理参数
        _expectMissingRole(compliance, g);
        equity.setMaxHolders(40);
        _expectMissingRole(compliance, g);
        equity.setDirectTransferEnabled(true);
        _expectMissingRole(compliance, g);
        equity.setReplacementAllowed(true);
        _expectMissingRole(compliance, g);
        equity.executeForcedRequest(0);
        _expectMissingRole(compliance, m);
        equity.settleShares(holder(1), holder(2), 1);
        vm.stopPrank();

        vm.startPrank(gov); // 治理不能单方面冻结、发起划转或动用挂单股份
        _expectMissingRole(gov, c);
        equity.setFrozen(holder(1), true);
        _expectMissingRole(gov, c);
        equity.proposeForcedTransfer(holder(1), holder(2), 1, WHY);
        _expectMissingRole(gov, m);
        equity.lockShares(holder(1), 1);
        _expectMissingRole(gov, m);
        equity.unlockShares(holder(1), 1);
        _expectMissingRole(gov, c);
        registry.register(outsider, WHY);
        vm.stopPrank();
    }

    function test_canTransfer_matchesActualBehaviour() public {
        _genesis(50);
        _enableDirect();
        (bool ok, EquityToken.Reason r) = equity.canTransfer(EquityToken.Path.Direct, holder(1), holder(2), 1);
        assertTrue(ok);
        (ok, r) = equity.canTransfer(EquityToken.Path.Direct, holder(1), newcomer, 1);
        assertFalse(ok);
        assertEq(uint8(r), uint8(EquityToken.Reason.HolderCapReached));
        (ok, r) = equity.canTransfer(EquityToken.Path.Direct, holder(1), address(0), 1);
        assertEq(uint8(r), uint8(EquityToken.Reason.MintOrBurnNotAllowed));
    }

    // ------------------------------------------------ 模糊测试

    /// 任意转账序列后,人数等于独立清点的有余额地址数
    function testFuzz_transferSequence_countMatchesRecount(uint256 seed, uint8 initial) public {
        uint256 n = bound(initial, 1, 50);
        _genesis(n);
        _enableDirect();
        for (uint256 i = n + 1; i <= 55; ++i) {
            _register(holder(i));
        }
        for (uint256 step; step < 40; ++step) {
            seed = uint256(keccak256(abi.encode(seed)));
            address from = holder(bound(seed, 1, 55));
            address to = holder(bound(seed >> 64, 1, 55));
            uint256 bal = equity.balanceOf(from);
            uint256 amount = seed >> 255 == 1 ? bal : bound(seed >> 128, 0, bal);

            uint256 expected = equity.activeHolderCount();
            bool opens = amount > 0 && equity.balanceOf(to) == 0;
            bool rejected = opens && expected == 50 && amount != bal;
            if (rejected) _expectReject(EquityToken.Reason.HolderCapReached, from, to, amount);
            vm.prank(from);
            equity.transfer(to, amount);
        }
        uint256 count;
        uint256 sum;
        for (uint256 i = 1; i <= 55; ++i) {
            uint256 b = equity.balanceOf(holder(i));
            if (b > 0) ++count;
            sum += b;
        }
        assertEq(count, equity.activeHolderCount());
        assertEq(count, equity.holders().length);
        assertEq(sum, SUPPLY);
        assertLe(count, 50);
    }

    function testFuzz_transfer_neverExceedsAvailable(uint256 locked, uint256 amount) public {
        _genesis(2);
        _enableDirect();
        _publishNav(NAV);
        locked = bound(locked, 1, 1000);
        amount = bound(amount, 0, 5000);
        _order(holder(1), locked, NAV);
        if (amount > 1000 - locked) {
            _expectReject(EquityToken.Reason.InsufficientAvailable, holder(1), holder(2), amount);
        }
        vm.prank(holder(1));
        equity.transfer(holder(2), amount);
        assertGe(equity.balanceOf(holder(1)), equity.lockedBalance(holder(1)));
    }
}

/// 按投资人计数:同一人的多个地址只占一个名额
contract EquityTokenByInvestorTest is Base {
    address internal secondWallet = holder(3000);
    address internal newcomer = holder(1000);

    function setUp() public {
        _deploy(EquityToken.CountMode.ByInvestor, new MockVoucher());
        _genesis(50);
        _enableDirect();
        _register(secondWallet, registry.investorOf(holder(1)));
        _register(newcomer);
    }

    function test_secondWalletDoesNotUseSlot() public {
        vm.prank(holder(1));
        equity.transfer(secondWallet, 400);
        assertEq(equity.activeHolderCount(), 50);
        assertEq(equity.holders().length, 51);

        // 一个地址清空,另一个仍有余额:名额不释放
        vm.prank(holder(1));
        equity.transfer(holder(2), 600);
        assertEq(equity.activeHolderCount(), 50);
        _expectReject(EquityToken.Reason.HolderCapReached, holder(2), newcomer, 1);
        vm.prank(holder(2));
        equity.transfer(newcomer, 1);

        // 两个地址都清空才释放
        vm.prank(secondWallet);
        equity.transfer(holder(2), 400);
        assertEq(equity.activeHolderCount(), 49);
        vm.prank(holder(2));
        equity.transfer(newcomer, 1);
        assertEq(equity.activeHolderCount(), 50);
    }

    function test_recoveryAtFullCap() public {
        vm.prank(compliance);
        uint256 id = equity.proposeRecovery(holder(1), secondWallet, WHY);
        vm.prank(gov);
        equity.executeForcedRequest(id);
        assertEq(equity.activeHolderCount(), 50);
        assertEq(equity.balanceOf(secondWallet), 1000);
    }
}
