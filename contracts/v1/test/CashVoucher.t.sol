// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.24;

import {Market} from "./Base.t.sol";
import {ICashVoucher} from "../src/interfaces/ICashVoucher.sol";
import {ISettlement} from "../src/interfaces/ISettlement.sol";
import {IShareToken} from "../src/interfaces/IShareToken.sol";

contract CashVoucherTest is Market {
    function setUp() public {
        _open(3);
        _register(60);
    }

    function _expectFunds(uint256 available, uint256 required) internal {
        vm.expectRevert(abi.encodeWithSelector(ISettlement.InsufficientFunds.selector, id(60), available, required));
    }

    function test_TC_S01_exactPayment() public {
        _deposit(id(60), 1_025_000);
        uint256 before = _balance(id(3));
        _fill(60, _order(3, 1000, 1025), 1000);
        assertEq(_balance(id(60)), 0);
        assertEq(_balance(id(3)) - before, 1_025_000);
        assertEq(token.balanceOf(w(60)), 1000);
    }

    function test_TC_S02_oneCentShort() public {
        _deposit(id(60), 1_024_999);
        uint256 o = _order(3, 1000, 1025);
        _expectFunds(1_024_999, 1_025_000);
        _fill(60, o, 1000);
        assertEq(token.balanceOf(w(60)), 0);
        assertEq(exchange.getOrder(o).remaining, 1000);
    }

    function test_TC_S03_capFailureKeepsFunds() public {
        _open(50);
        _newcomer(60);
        uint256 o = _order(1, 500, PAR);
        _expectReject(IShareToken.TransferCode.HolderCapExceeded, w(1), w(60), 500);
        _fill(60, o, 500);
        assertEq(_balance(id(60)), 10_000_000);
        assertEq(exchange.getOrder(o).remaining, 500);
    }

    function test_TC_S04_unconfirmedDepositUnusable_andSelfReview() public {
        vm.prank(p.treasurer);
        voucher.proposeDeposit("ref", id(60), 1000, NAME);
        uint256 o = _order(3, 1, PAR);
        _expectFunds(0, 1000);
        _fill(60, o, 1);
        _expectUnauthorized(p.treasurer); // 出纳不能自己确认
        vm.prank(p.treasurer);
        voucher.confirmDeposit("ref", NAME);
        // 即使误授复核角色,也不能确认自己录入的入金
        vm.mockCall(
            address(d.manager),
            abi.encodeWithSignature(
                "canCall(address,address,bytes4)", p.treasurer, address(voucher), voucher.confirmDeposit.selector
            ),
            abi.encode(true, uint32(0))
        );
        vm.expectRevert(abi.encodeWithSelector(ICashVoucher.SelfReviewNotAllowed.selector, p.treasurer));
        vm.prank(p.treasurer);
        voucher.confirmDeposit("ref", NAME);
    }

    function test_TC_S05_duplicateReference() public {
        bytes32 ref = _deposit(id(60), 1);
        vm.startPrank(p.treasurer);
        vm.expectRevert(abi.encodeWithSelector(ICashVoucher.DuplicateReference.selector, ref));
        voucher.proposeDeposit(ref, id(60), 1, NAME);
        // 被驳回的可以更正后重提
        voucher.proposeDeposit("x", id(60), 1, NAME);
        vm.stopPrank();
        vm.prank(p.treasuryReviewer);
        voucher.rejectDeposit("x");
        vm.prank(p.treasurer);
        voucher.proposeDeposit("x", id(60), 2, NAME);
    }

    function test_TC_S06_S14_withdrawalLocksFunds() public {
        _deposit(id(60), 100_000);
        vm.prank(w(60));
        uint256 r = voucher.requestWithdrawal(60_000);
        uint256 o = _order(3, 1, 901);
        uint256 o2 = _order(3, 45, 901); // 40,545
        _expectFunds(40_000, 40_545);
        _fill(60, o2, 45);
        _fill(60, o, 1);
        vm.prank(p.treasuryReviewer);
        voucher.failWithdrawal(r);
        assertEq(voucher.availableOf(id(60)), 100_000 - 901);
    }

    function test_withdrawalComplete_burnsVoucher() public {
        _deposit(id(60), 1000);
        uint256 total = voucher.totalVouchers();
        vm.prank(w(60));
        uint256 r = voucher.requestWithdrawal(600);
        vm.startPrank(p.treasuryReviewer);
        voucher.completeWithdrawal(r, "payout");
        assertEq(voucher.totalVouchers(), total - 600);
        vm.expectRevert(
            abi.encodeWithSelector(
                ICashVoucher.WrongWithdrawalStatus.selector, r, ICashVoucher.WithdrawalStatus.Completed
            )
        );
        voucher.failWithdrawal(r);
        vm.stopPrank();
        vm.prank(w(60));
        r = voucher.requestWithdrawal(400);
        vm.prank(p.treasuryReviewer);
        vm.expectRevert(abi.encodeWithSelector(ICashVoucher.DuplicateReference.selector, bytes32("payout")));
        voucher.completeWithdrawal(r, "payout");
    }

    function test_TC_S08_S09_reconcile() public {
        uint256 total = voucher.totalVouchers();
        uint256 o = _order(1, 2, PAR);
        vm.startPrank(p.reconciler);
        voucher.reconcile(total, WHY);
        assertFalse(voucher.halted());
        voucher.reconcile(total - 1, WHY);
        assertTrue(voucher.halted());
        _expectUnauthorized(p.reconciler); // 对账服务只能触发停用
        voucher.resume();
        vm.stopPrank();
        vm.expectRevert(ISettlement.SettlementHalted.selector);
        _fill(2, o, 1);
        vm.expectRevert(ISettlement.SettlementHalted.selector);
        vm.prank(w(1));
        voucher.requestWithdrawal(1);
        vm.prank(w(1));
        exchange.cancelOrder(o); // 撤单不受影响
        vm.prank(p.governance);
        voucher.resume();
        _fill(2, _order(1, 2, PAR), 1);
    }

    function test_TC_S10_payerMismatch() public {
        vm.prank(p.treasurer);
        voucher.proposeDeposit("ref", id(60), 1000, NAME);
        vm.prank(p.treasuryReviewer);
        vm.expectRevert(abi.encodeWithSelector(ICashVoucher.PayerMismatch.selector, bytes32("ref")));
        voucher.confirmDeposit("ref", keccak256("other"));
        assertEq(_balance(id(60)), 0);
    }

    function test_TC_S11_reverseUnused() public {
        bytes32 ref = _deposit(id(60), 100_000);
        vm.prank(p.governance);
        voucher.reverseDeposit(ref);
        assertEq(_balance(id(60)), 0);
        assertEq(voucher.debtOf(id(60)), 0);
    }

    function test_TC_S12_reverseUsed_createsDebt() public {
        bytes32 ref = _deposit(id(60), 100_000);
        _fill(60, _order(3, 60, PAR), 60);
        vm.prank(p.governance);
        voucher.reverseDeposit(ref);
        assertEq(_balance(id(60)), 0);
        assertEq(voucher.debtOf(id(60)), 60_000);
        assertEq(token.balanceOf(w(60)), 60);

        _deposit(id(60), 70_000);
        vm.expectRevert(abi.encodeWithSelector(ICashVoucher.AccountInDebt.selector, id(60), 60_000));
        vm.prank(w(60));
        voucher.requestWithdrawal(1);
        vm.prank(p.governance);
        voucher.clearDebt(id(60), 60_000, WHY);
        assertEq(_balance(id(60)), 10_000);
        vm.prank(w(60));
        voucher.requestWithdrawal(1);
    }

    function test_frozenInvestorCannotWithdraw() public {
        vm.prank(p.compliance);
        cases.freezeInvestor(id(1), WHY);
        vm.expectRevert(abi.encodeWithSelector(ICashVoucher.NotEligible.selector, w(1)));
        vm.prank(w(1));
        voucher.requestWithdrawal(1);
    }

    function test_TC_S13_noHolderToHolderPayment() public {
        _expectUnauthorized(w(1));
        vm.prank(w(1));
        voucher.pay(id(1), id(2), 1, 0);
        _expectUnauthorized(p.governance);
        vm.prank(p.governance);
        voucher.pay(id(1), id(2), 1, 0);
    }
}
