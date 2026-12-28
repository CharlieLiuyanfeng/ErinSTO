// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.24;

import {Market} from "./Base.t.sol";
import {IIdentityRegistry} from "../src/interfaces/IIdentityRegistry.sol";
import {IShareToken} from "../src/interfaces/IShareToken.sol";

contract ShareTokenTest is Market {
    IShareToken.TransferCode internal constant CAP = IShareToken.TransferCode.HolderCapExceeded;

    function setUp() public {
        _open(50);
        _newcomer(60);
        _newcomer(61);
    }

    /// 腾出一个名额:1 号清仓给 2 号
    function _release() internal {
        _fill(2, _order(1, 1000, PAR), 1000);
        assertEq(token.holderCount(), 49);
    }

    function test_TC_H01_newcomerTakesLastSlot() public {
        _release();
        _fill(60, _order(3, 500, PAR), 500);
        assertEq(token.holderCount(), 50);
    }

    function test_TC_H02_51stHolderRejected() public {
        uint256 o = _order(1, 500, PAR);
        _expectReject(CAP, w(1), w(60), 500);
        _fill(60, o, 500);
    }

    function test_TC_H03_fullExitToNewcomerAllowed() public {
        _fill(60, _order(1, 1000, PAR), 1000);
        assertEq(token.holderCount(), 50);
        assertEq(token.balanceOf(w(1)), 0);
    }

    function test_TC_H04_releaseThenReuse() public {
        _release();
        _fill(60, _order(3, 1, PAR), 1);
        assertEq(token.holderCount(), 50);
        uint256 o = _order(3, 1, PAR);
        _expectReject(CAP, w(3), w(61), 1);
        _fill(61, o, 1);
    }

    function test_TC_H05_existingHolderBuysAtCap() public {
        _fill(2, _order(1, 500, PAR), 500);
        assertEq(token.holderCount(), 50);
    }

    function test_TC_H06_H07_ownWalletsShareOneSlot() public {
        _bindSecond(1);
        vm.startPrank(w(1));
        token.transfer(w2(1), 400);
        assertEq(token.holderCount(), 50);
        token.transfer(w2(1), 600);
        vm.stopPrank();
        assertEq(token.holderCount(), 50);
        assertEq(token.balanceOfInvestor(id(1)), 1000);
    }

    function test_TC_H08_almostFullExitRejected() public {
        uint256 o = _order(1, 999, PAR);
        _expectReject(CAP, w(1), w(60), 999);
        _fill(60, o, 999);
    }

    function test_TC_H09_twoNewcomersSameBlock() public {
        _release();
        uint256 o = _order(3, 10, PAR);
        _fill(60, o, 5);
        _expectReject(CAP, w(3), w(61), 5);
        _fill(61, o, 5);
    }

    function test_TC_H10_listedSharesStayWithSeller() public {
        _order(1, 1000, PAR);
        assertEq(token.holderCount(), 50);
        assertEq(token.balanceOf(w(1)), 1000);
        assertEq(token.availableOf(w(1)), 0);
        assertEq(token.balanceOf(address(exchange)), 0);
    }

    function test_TC_H11_unregisteredBuyer() public {
        uint256 o = _order(1, 10, PAR);
        vm.prank(outsider);
        vm.expectRevert();
        exchange.fillOrder(o, 10);
    }

    function test_TC_H12_H13_capBounds() public {
        vm.startPrank(p.governance);
        vm.expectRevert(abi.encodeWithSelector(IShareToken.CapAboveAbsolute.selector, 51));
        token.setMaxHolders(51);
        vm.expectRevert(abi.encodeWithSelector(IShareToken.CapBelowCurrent.selector, 49, 50));
        token.setMaxHolders(49);
        vm.stopPrank();
        _release();
        vm.prank(p.governance);
        token.setMaxHolders(49);
        uint256 o = _order(3, 1, PAR);
        _expectReject(CAP, w(3), w(60), 1);
        _fill(60, o, 1);
    }

    function test_TC_H14_directTransferBetweenHoldersDisabled() public {
        _expectReject(IShareToken.TransferCode.DirectTransferDisabled, w(1), w(2), 1);
        vm.prank(w(1));
        token.transfer(w(2), 1);
        vm.prank(w(1));
        token.approve(w(2), 1);
        _expectReject(IShareToken.TransferCode.DirectTransferDisabled, w(1), w(2), 1);
        vm.prank(w(2));
        token.transferFrom(w(1), w(2), 1);
        assertFalse(token.canTransfer(w(1), w(2), 1));
    }

    function test_TC_H17_H18_genesisValidation() public {
        _deploy();
        address[] memory wallets = new address[](51);
        uint256[] memory amounts = new uint256[](51);
        for (uint256 i; i < 51; ++i) {
            _register(i + 1);
            wallets[i] = w(i + 1);
            amounts[i] = 1;
        }
        _expectReject(CAP, address(0), address(0), 0);
        vm.prank(p.governance);
        token.genesisMint(wallets, amounts, 51);

        address[] memory one = new address[](1);
        uint256[] memory v = new uint256[](1);
        (one[0], v[0]) = (w(1), SUPPLY - 1);
        vm.startPrank(p.governance);
        vm.expectRevert(abi.encodeWithSelector(IShareToken.GenesisSupplyMismatch.selector, SUPPLY, SUPPLY - 1));
        token.genesisMint(one, v, SUPPLY);
        token.genesisMint(one, v, SUPPLY - 1);
        vm.expectRevert(IShareToken.GenesisAlreadyDone.selector);
        token.genesisMint(one, v, SUPPLY - 1);
        vm.stopPrank();
    }

    function test_genesis_rejectsSameInvestorTwice() public {
        _deploy();
        _register(1);
        _bindSecond(1);
        address[] memory wallets = new address[](2);
        uint256[] memory v = new uint256[](2);
        (wallets[0], wallets[1], v[0], v[1]) = (w(1), w2(1), 1, 1);
        vm.prank(p.governance);
        vm.expectRevert(abi.encodeWithSelector(IShareToken.DuplicateHolder.selector, id(1)));
        token.genesisMint(wallets, v, 2);
    }

    function test_TC_H20_expiredKycCanSellNotBuy() public {
        _shortenKyc(1, uint64(block.timestamp));
        _fill(2, _order(1, 10, PAR), 10);
        uint256 o = _order(2, 10, PAR);
        _expectReject(IShareToken.TransferCode.ReceiverNotEligible, w(2), w(1), 10);
        _fill(1, o, 10);
    }

    function test_suspendedOrEstateCannotTrade() public {
        _restrict(1, IIdentityRegistry.InvestorStatus.Estate);
        assertEq(token.holderCount(), 50); // 仍占名额
        _expectReject(IShareToken.TransferCode.SenderNotEligible, w(1), address(0), 1);
        _order(1, 1, PAR);
    }

    function test_TC_H21_walletLimit() public {
        for (uint256 i; i < 4; ++i) {
            _bind(1, vm.addr(300_000 + i));
        }
        vm.prank(p.compliance);
        bytes32 caseId = cases.proposeBindWallet(id(1), vm.addr(300_009), WHY);
        vm.prank(p.governance);
        vm.expectRevert(abi.encodeWithSelector(IIdentityRegistry.WalletLimitExceeded.selector, id(1)));
        cases.executeCase(caseId);
    }

    function _bind(uint256 i, address wallet) internal {
        vm.prank(p.compliance);
        bytes32 caseId = cases.proposeBindWallet(id(i), wallet, WHY);
        vm.prank(p.governance);
        cases.executeCase(caseId);
    }

    function test_registry_rejectsReservedAndDuplicateIds() public {
        vm.startPrank(p.compliance);
        vm.expectRevert(abi.encodeWithSelector(IIdentityRegistry.InvalidInvestorId.selector, COMPANY));
        registry.registerInvestor(COMPANY, outsider, 0, WHY); // 否则可冒领公司资金
        vm.expectRevert(abi.encodeWithSelector(IIdentityRegistry.InvestorAlreadyExists.selector, id(1)));
        registry.registerInvestor(id(1), outsider, 0, WHY);
        vm.expectRevert(abi.encodeWithSelector(IIdentityRegistry.WalletAlreadyBound.selector, w(1)));
        registry.registerInvestor(id(99), w(1), 0, WHY);
        vm.stopPrank();
    }

    function test_pause_blocksTradesNotCancel() public {
        uint256 o = _order(1, 10, PAR);
        _expectUnauthorized(p.compliance); // 合规官只能暂停交易,挂单会顺延
        vm.prank(p.compliance);
        token.pause();
        vm.prank(p.governance);
        token.pause();
        _expectReject(IShareToken.TransferCode.Paused, w(1), w(2), 10);
        _fill(2, o, 10);
        vm.prank(w(1));
        exchange.cancelOrder(o);
        _expectUnauthorized(p.compliance);
        vm.prank(p.compliance);
        token.unpause();
        vm.prank(p.governance);
        token.unpause();
        _order(1, 10, PAR);
    }

    function test_checkpoints_andHoldersAt() public {
        uint48 t0 = uint48(block.timestamp);
        skip(10);
        _fill(60, _order(1, 1000, PAR), 1000);
        uint48 t1 = uint48(block.timestamp);
        vm.expectRevert(abi.encodeWithSelector(IShareToken.FutureLookup.selector, t1));
        token.balanceOfInvestorAt(id(1), t1);
        skip(1);
        assertEq(token.balanceOfInvestorAt(id(1), t1 - 1), 1000);
        assertEq(token.balanceOfInvestorAt(id(1), t1), 0);
        assertEq(token.balanceOfInvestorAt(id(60), t1), 1000);
        assertEq(token.totalSupplyAt(t0), SUPPLY);
        assertEq(token.holdersAt(t0).length, 50);
        assertEq(token.holdersAt(t1).length, 50);
    }

    /// 检查函数与实际成交结果一致
    function testFuzz_checkSettlementMatchesFill(uint256 seller, uint256 buyer, uint256 listed, uint256 amount) public {
        seller = bound(seller, 1, 49);
        buyer = bound(buyer, 40, 61);
        vm.assume(seller != buyer && (buyer <= 50 || buyer >= 60));
        listed = bound(listed, 1, 1000);
        amount = bound(amount, 1, listed);
        uint256 o = _order(seller, listed, PAR);
        IShareToken.TransferCode code =
            token.checkSettlement(keccak256(abi.encode(address(exchange), o)), w(buyer), amount);
        vm.prank(w(buyer));
        (bool ok,) = address(exchange).call(abi.encodeCall(exchange.fillOrder, (o, amount)));
        assertEq(ok, code == IShareToken.TransferCode.Ok);
        assertLe(token.holderCount(), 50);
    }
}
