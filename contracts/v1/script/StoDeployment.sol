// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.24;

import {AccessManager} from "@openzeppelin/contracts/access/manager/AccessManager.sol";
import {ERC1967Proxy} from "@openzeppelin/contracts/proxy/ERC1967/ERC1967Proxy.sol";
import {UUPSUpgradeable} from "@openzeppelin/contracts/proxy/utils/UUPSUpgradeable.sol";
import {CaseController} from "../src/CaseController.sol";
import {CashVoucher} from "../src/CashVoucher.sol";
import {CorporateActions} from "../src/CorporateActions.sol";
import {DividendDistributor} from "../src/DividendDistributor.sol";
import {GovernanceGuard} from "../src/GovernanceGuard.sol";
import {IGovernanceSafe} from "../src/interfaces/IGovernanceSafe.sol";
import {IdentityRegistry} from "../src/IdentityRegistry.sol";
import {NavOracle} from "../src/NavOracle.sol";
import {ShareExchange} from "../src/ShareExchange.sol";
import {ShareholderMeeting} from "../src/ShareholderMeeting.sol";
import {ShareToken} from "../src/ShareToken.sol";
import {StoRoles} from "../src/StoRoles.sol";

/// @title 部署顺序与权限表
/// @notice 测试和部署脚本共用,避免权限表维护两份。全部是 internal 函数,会内联进脚本:
///         在 forge script 的 broadcast 下,每次 new 和每次调用都是单独一笔交易,不受单合约大小限制。
/// @dev 用法:deployAll → configure → handOver。handOver 之后部署者没有任何权限。
library StoDeployment {
    struct Config {
        string name;
        string symbol;
        bytes3 currency;
        address auditor;
        uint16 bandBps; // 3000 = ±30%(默认建议值)
        uint64 navNotice; // 24 小时
        uint64 navValidity; // 180 天
        bool rofrEnabled; // true
        uint64 rofrNotice; // 30 天,也是上限
        uint64 caseDelay; // 0
        uint64 caseTtl; // 30 天
        uint32 adminDelay; // 升级与改权限的延时,48 小时。不能为 0,否则守卫拦不住未经决议的权限修改
        uint64 meetingNotice; // 股东会最短通知期,15 天
        uint64 meetingVoting; // 股东会最短投票时间,24 小时
    }

    struct People {
        address governance; // 多签
        address compliance;
        address navSubmitter;
        address navReviewer;
        address treasurer;
        address treasuryReviewer;
        address reconciler;
    }

    struct Deployed {
        AccessManager manager;
        IdentityRegistry registry;
        ShareToken token;
        NavOracle oracle;
        CashVoucher voucher;
        ShareExchange exchange;
        DividendDistributor distributor;
        CaseController cases;
        ShareholderMeeting meeting;
        CorporateActions corporate;
        GovernanceGuard guard;
    }

    error RolesNotSeparated();
    error AdminDelayRequired();

    /// @param deployer 临时管理员,即发送交易的账户
    /// @param governance 董事多签的地址,可以尚未建立。建立时须用 SafeSetup 装上 meeting(模块)和 guard(守卫)
    function deployAll(Config memory c, address deployer, address governance) internal returns (Deployed memory d) {
        d.manager = new AccessManager(deployer);
        address m = address(d.manager);
        d.registry = IdentityRegistry(
            address(new ERC1967Proxy(address(new IdentityRegistry()), abi.encodeCall(IdentityRegistry.initialize, (m))))
        );
        d.token = ShareToken(
            address(
                new ERC1967Proxy(
                    address(new ShareToken()), abi.encodeCall(ShareToken.initialize, (c.name, c.symbol, m, d.registry))
                )
            )
        );
        d.oracle = new NavOracle(m, d.token, c.auditor, c.bandBps, c.navNotice, c.navValidity);
        d.voucher = new CashVoucher(m, d.registry, d.token, c.currency);
        d.exchange =
            new ShareExchange(m, d.registry, d.token, d.oracle, address(d.voucher), c.rofrEnabled, c.rofrNotice);
        d.distributor = new DividendDistributor(m, d.registry, d.token, d.oracle, d.voucher);
        d.cases = new CaseController(m, d.registry, d.token, d.exchange, c.caseDelay, c.caseTtl);
        d.meeting = new ShareholderMeeting(
            m, d.registry, d.token, IGovernanceSafe(governance), c.meetingNotice, c.meetingVoting
        );
        d.corporate = new CorporateActions(m, d.registry, d.token, d.oracle, d.voucher, d.exchange, d.meeting);
        d.guard = new GovernanceGuard(IGovernanceSafe(governance), d.manager, d.meeting);
    }

    /// @notice 设置函数权限并授予角色。没有列出的 restricted 函数默认只有 ADMIN 可调用。
    function configure(Deployed memory d, People memory p, Config memory c) internal {
        checkSeparation(p, c.auditor);
        d.registry.setShareToken(address(d.token)); // 此时部署者仍是 ADMIN
        _setFunctions(d);
        _grantPeople(d.manager, p, c);
        _grantContracts(d);
    }

    /// @notice 把管理员交给治理(带延时),部署者放弃管理员
    function handOver(Deployed memory d, address governance, uint32 adminDelay, address deployer) internal {
        if (adminDelay == 0) revert AdminDelayRequired();
        d.manager.grantRole(d.manager.ADMIN_ROLE(), governance, adminDelay);
        d.manager.renounceRole(d.manager.ADMIN_ROLE(), deployer);
    }

    /// @dev 只能检查地址不同;是否为同一自然人须由人核实
    function checkSeparation(People memory p, address auditor) internal pure {
        address[8] memory a = [
            p.governance,
            p.compliance,
            p.navSubmitter,
            p.navReviewer,
            p.treasurer,
            p.treasuryReviewer,
            p.reconciler,
            auditor
        ];
        for (uint256 i; i < a.length; ++i) {
            if (a[i] == address(0)) revert RolesNotSeparated();
            for (uint256 j = i + 1; j < a.length; ++j) {
                if (a[i] == a[j]) revert RolesNotSeparated();
            }
        }
    }

    function _setFunctions(Deployed memory d) private {
        AccessManager m = d.manager;
        address t = address(d.registry);
        _allow(m, t, StoRoles.UPGRADER, _one(UUPSUpgradeable.upgradeToAndCall.selector));
        _allow(
            m,
            t,
            StoRoles.COMPLIANCE,
            _two(IdentityRegistry.registerInvestor.selector, IdentityRegistry.updateKyc.selector)
        );
        _allow(
            m,
            t,
            StoRoles.CASE_EXECUTOR,
            _two(IdentityRegistry.setInvestorStatus.selector, IdentityRegistry.shortenKyc.selector)
        );
        _allow(
            m,
            t,
            StoRoles.CASE_EXECUTOR,
            _three(
                IdentityRegistry.bindWallet.selector,
                IdentityRegistry.retireWallet.selector,
                IdentityRegistry.setWalletSuspended.selector
            )
        );

        t = address(d.token);
        _allow(m, t, StoRoles.UPGRADER, _one(UUPSUpgradeable.upgradeToAndCall.selector));
        _allow(
            m,
            t,
            StoRoles.GOVERNANCE,
            _three(ShareToken.genesisMint.selector, ShareToken.setMaxHolders.selector, ShareToken.unpause.selector)
        );
        // 合规官要暂停交易用 pauseTrading,挂单会顺延。暂停代币不顺延,只由治理使用
        _allow(m, t, StoRoles.GOVERNANCE, _one(ShareToken.pause.selector));
        _allow(
            m,
            t,
            StoRoles.CORPORATE_ACTIONS,
            _three(ShareToken.issue.selector, ShareToken.cancelShares.selector, ShareToken.split.selector)
        );
        _allow(
            m,
            t,
            StoRoles.CASE_EXECUTOR,
            _three(
                ShareToken.setInvestorFrozen.selector, ShareToken.setFrozenAmount.selector, ShareToken.pledge.selector
            )
        );
        _allow(
            m,
            t,
            StoRoles.CASE_EXECUTOR,
            _three(
                ShareToken.releasePledge.selector, ShareToken.forcedTransfer.selector, ShareToken.migrateWallet.selector
            )
        );
        _allow(
            m,
            t,
            StoRoles.EXCHANGE,
            _three(ShareToken.lockShares.selector, ShareToken.unlockShares.selector, ShareToken.settleLocked.selector)
        );

        t = address(d.oracle);
        _allow(m, t, StoRoles.NAV_SUBMITTER, _one(NavOracle.submitNav.selector));
        _allow(m, t, StoRoles.NAV_REVIEWER, _one(NavOracle.reviewNav.selector));
        _allow(
            m,
            t,
            StoRoles.GOVERNANCE,
            _three(NavOracle.scheduleBand.selector, NavOracle.setAuditor.selector, NavOracle.setTiming.selector)
        );
        _allow(m, t, StoRoles.GOVERNANCE, _one(NavOracle.cancelScheduled.selector));
        _allow(m, t, StoRoles.NAV_ADJUSTER, _one(NavOracle.applyAdjustment.selector));
        _allow(m, t, StoRoles.DISTRIBUTOR, _one(NavOracle.scheduleExDividend.selector));

        t = address(d.voucher);
        _allow(m, t, StoRoles.TREASURER, _one(CashVoucher.proposeDeposit.selector));
        _allow(
            m,
            t,
            StoRoles.TREASURY_REVIEWER,
            _two(CashVoucher.confirmDeposit.selector, CashVoucher.rejectDeposit.selector)
        );
        _allow(
            m,
            t,
            StoRoles.TREASURY_REVIEWER,
            _two(CashVoucher.completeWithdrawal.selector, CashVoucher.failWithdrawal.selector)
        );
        _allow(m, t, StoRoles.GOVERNANCE, _two(CashVoucher.reverseDeposit.selector, CashVoucher.clearDebt.selector));
        _allow(
            m, t, StoRoles.GOVERNANCE, _two(CashVoucher.requestCompanyWithdrawal.selector, CashVoucher.resume.selector)
        );
        _allow(m, t, StoRoles.RECONCILER, _one(CashVoucher.reconcile.selector));
        _allow(m, t, StoRoles.SETTLEMENT_OPERATOR, _two(CashVoucher.pay.selector, CashVoucher.lockFunds.selector));
        _allow(
            m, t, StoRoles.SETTLEMENT_OPERATOR, _two(CashVoucher.releaseFunds.selector, CashVoucher.payLocked.selector)
        );

        t = address(d.exchange);
        _allow(
            m,
            t,
            StoRoles.GOVERNANCE,
            _three(
                ShareExchange.setRofrConfig.selector,
                ShareExchange.setSettlement.selector,
                ShareExchange.resumeTrading.selector
            )
        );
        _allow(m, t, StoRoles.GUARDIAN, _one(ShareExchange.pauseTrading.selector));
        _allow(m, t, StoRoles.ORDER_CANCELLER, _two(ShareExchange.cancelAllOf.selector, ShareExchange.voidOpenBids.selector));

        t = address(d.distributor);
        _allow(
            m,
            t,
            StoRoles.GOVERNANCE,
            _two(DividendDistributor.approveDistribution.selector, DividendDistributor.cancel.selector)
        );
        _allow(m, t, StoRoles.TREASURER, _two(DividendDistributor.fund.selector, DividendDistributor.payBatch.selector));

        t = address(d.cases);
        _allow(
            m,
            t,
            StoRoles.COMPLIANCE,
            _three(
                CaseController.proposeFreeze.selector,
                CaseController.proposeRestrictStatus.selector,
                CaseController.restoreStatus.selector
            )
        );
        _allow(m, t, StoRoles.COMPLIANCE, _one(CaseController.proposeShortenKyc.selector));
        _allow(
            m, t, StoRoles.AUDITOR, _two(CaseController.approveReview.selector, CaseController.rejectReview.selector)
        );
        _allow(
            m,
            t,
            StoRoles.COMPLIANCE,
            _three(
                CaseController.proposeBindWallet.selector,
                CaseController.proposeReplaceWallet.selector,
                CaseController.proposeForcedTransfer.selector
            )
        );
        _allow(
            m,
            t,
            StoRoles.COMPLIANCE,
            _three(
                CaseController.proposeUnfreeze.selector,
                CaseController.proposePledge.selector,
                CaseController.proposeReleasePledge.selector
            )
        );
        _allow(
            m, t, StoRoles.GOVERNANCE, _two(CaseController.executeCase.selector, CaseController.setCaseTiming.selector)
        );
        _allow(m, t, StoRoles.GUARDIAN, _one(CaseController.rejectCase.selector));

        t = address(d.corporate);
        _allow(
            m, t, StoRoles.GOVERNANCE, _two(CorporateActions.issueForCash.selector, CorporateActions.buyback.selector)
        );
        _allow(
            m, t, StoRoles.GOVERNANCE, _two(CorporateActions.reduceCapital.selector, CorporateActions.split.selector)
        );

        t = address(d.meeting);
        _allow(
            m,
            t,
            StoRoles.GOVERNANCE,
            _two(ShareholderMeeting.convene.selector, ShareholderMeeting.cancelMeeting.selector)
        );
        _allow(m, t, StoRoles.UPGRADER, _one(ShareholderMeeting.setRules.selector));
        _allow(
            m,
            t,
            StoRoles.RESOLUTION_CONSUMER,
            _three(
                ShareholderMeeting.consumeIncrease.selector,
                ShareholderMeeting.consumeBuyback.selector,
                ShareholderMeeting.consumeReduction.selector
            )
        );
        _allow(
            m,
            t,
            StoRoles.RESOLUTION_CONSUMER,
            _two(ShareholderMeeting.consumeSplit.selector, ShareholderMeeting.consumeSystem.selector)
        );
    }

    function _grantPeople(AccessManager m, People memory p, Config memory c) private {
        m.grantRole(StoRoles.GOVERNANCE, p.governance, 0);
        m.grantRole(StoRoles.GUARDIAN, p.governance, 0);
        m.grantRole(StoRoles.UPGRADER, p.governance, c.adminDelay);
        m.grantRole(StoRoles.COMPLIANCE, p.compliance, 0);
        m.grantRole(StoRoles.GUARDIAN, p.compliance, 0);
        m.grantRole(StoRoles.NAV_SUBMITTER, p.navSubmitter, 0);
        m.grantRole(StoRoles.NAV_REVIEWER, p.navReviewer, 0);
        m.grantRole(StoRoles.TREASURER, p.treasurer, 0);
        m.grantRole(StoRoles.TREASURY_REVIEWER, p.treasuryReviewer, 0);
        m.grantRole(StoRoles.RECONCILER, p.reconciler, 0);
        m.grantRole(StoRoles.AUDITOR, c.auditor, 0);
    }

    function _grantContracts(Deployed memory d) private {
        AccessManager m = d.manager;
        m.grantRole(StoRoles.EXCHANGE, address(d.exchange), 0);
        m.grantRole(StoRoles.DISTRIBUTOR, address(d.distributor), 0);
        m.grantRole(StoRoles.CORPORATE_ACTIONS, address(d.corporate), 0);
        m.grantRole(StoRoles.CASE_EXECUTOR, address(d.cases), 0);
        m.grantRole(StoRoles.SETTLEMENT_OPERATOR, address(d.exchange), 0);
        m.grantRole(StoRoles.SETTLEMENT_OPERATOR, address(d.distributor), 0);
        m.grantRole(StoRoles.SETTLEMENT_OPERATOR, address(d.corporate), 0);
        m.grantRole(StoRoles.ORDER_CANCELLER, address(d.cases), 0);
        m.grantRole(StoRoles.ORDER_CANCELLER, address(d.corporate), 0);
        m.grantRole(StoRoles.NAV_ADJUSTER, address(d.corporate), 0);
        m.grantRole(StoRoles.NAV_ADJUSTER, address(d.distributor), 0);
        m.grantRole(StoRoles.RESOLUTION_CONSUMER, address(d.corporate), 0);
        m.grantRole(StoRoles.RESOLUTION_CONSUMER, address(d.guard), 0);
    }

    function _allow(AccessManager m, address target, uint64 role, bytes4[] memory selectors) private {
        m.setTargetFunctionRole(target, selectors, role);
    }

    function _one(bytes4 a) private pure returns (bytes4[] memory s) {
        s = new bytes4[](1);
        s[0] = a;
    }

    function _two(bytes4 a, bytes4 b) private pure returns (bytes4[] memory s) {
        s = new bytes4[](2);
        (s[0], s[1]) = (a, b);
    }

    function _three(bytes4 a, bytes4 b, bytes4 c) private pure returns (bytes4[] memory s) {
        s = new bytes4[](3);
        (s[0], s[1], s[2]) = (a, b, c);
    }
}
