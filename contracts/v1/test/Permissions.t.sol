// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.24;

import {IAccessManaged} from "@openzeppelin/contracts/access/manager/IAccessManaged.sol";
import {UUPSUpgradeable} from "@openzeppelin/contracts/proxy/utils/UUPSUpgradeable.sol";
import {Initializable} from "@openzeppelin/contracts-upgradeable/proxy/utils/Initializable.sol";
import {Base} from "./Base.t.sol";
import {StoDeployment} from "../script/StoDeployment.sol";
import {IdentityRegistry} from "../src/IdentityRegistry.sol";
import {ShareToken} from "../src/ShareToken.sol";
import {StoRoles} from "../src/StoRoles.sol";

contract PermissionsTest is Base {
    function setUp() public {
        _deploy();
    }

    /// 合约角色不授予任何个人;部署者没有残留权限
    function test_contractRolesHeldOnlyByContracts() public view {
        address[9] memory people = [
            p.governance,
            p.compliance,
            p.navSubmitter,
            p.navReviewer,
            p.treasurer,
            p.treasuryReviewer,
            p.reconciler,
            c.auditor,
            address(this)
        ];
        for (uint64 role = StoRoles.EXCHANGE; role <= StoRoles.RESOLUTION_CONSUMER; ++role) {
            for (uint256 i; i < people.length; ++i) {
                (bool member,) = d.manager.hasRole(role, people[i]);
                assertFalse(member);
            }
        }
        (bool admin,) = d.manager.hasRole(0, address(this));
        assertFalse(admin);
        (bool govAdmin, uint32 delay) = d.manager.hasRole(0, p.governance);
        assertTrue(govAdmin);
        assertEq(delay, 48 hours);
    }

    /// 每个 restricted 函数对外人都拒绝。选择器来自编译产物,新增函数漏配权限也会被发现
    function test_everyRestrictedFunctionRejectsOutsider() public {
        string[9] memory names = [
            "IdentityRegistry",
            "ShareToken",
            "NavOracle",
            "CashVoucher",
            "ShareExchange",
            "DividendDistributor",
            "CaseController",
            "CorporateActions",
            "ShareholderMeeting"
        ];
        address[9] memory targets = [
            address(registry),
            address(token),
            address(oracle),
            address(voucher),
            address(exchange),
            address(distributor),
            address(cases),
            address(corporate),
            address(meeting)
        ];
        // 不受角色限制的写函数:由股东身份或公开条件约束
        string[26] memory open = [
            "approve(address,uint256)",
            "transfer(address,uint256)",
            "transferFrom(address,address,uint256)",
            "initialize(address)",
            "initialize(string,string,address,address)",
            "setAuthority(address)",
            "sync()",
            "requestWithdrawal(uint256)",
            "createOrder(uint256,uint256,bytes32,uint64,bool)",
            "cancelOrder(uint256)",
            "fillOrder(uint256,uint256)",
            "createBid(uint256,uint256,uint64,bool)",
            "sellToBid(uint256,uint256)",
            "subscribeRofr(uint256,uint256)",
            "allocateRofr(uint256)",
            "closeInvalidOrders(uint256[])",
            "finalizeSnapshot(uint256)",
            "claim(uint256)",
            "propose((bytes32,uint64,uint64,(uint8,bool,bytes32,bytes)[]))",
            "support(uint256)",
            "withdrawProposal(uint256)",
            "appointProxy(uint256,bytes32)",
            "castVotes(uint256,bytes32,uint8[])",
            "finalize(uint256)",
            "executeDirectorChange(bytes32)",
            "signMinutes(uint256,bytes32)"
        ];
        uint256 restrictedCount;
        for (uint256 i; i < names.length; ++i) {
            string memory json = vm.readFile(string.concat("out/", names[i], ".sol/", names[i], ".json"));
            string[] memory writers = _writers(json);
            string[] memory sigs = vm.parseJsonKeys(json, ".methodIdentifiers");
            for (uint256 k; k < sigs.length; ++k) {
                if (!_isWriter(writers, sigs[k]) || _isOpen(open, sigs[k])) continue;
                bytes4 selector = bytes4(keccak256(bytes(sigs[k])));
                // 角色 0 表示权限表漏配。唯一例外是 setShareToken:只在部署时调用一次,之后必定失败
                if (selector != IdentityRegistry.setShareToken.selector) {
                    assertGt(d.manager.getTargetFunctionRole(targets[i], selector), 0, sigs[k]);
                }
                vm.prank(outsider);
                (bool ok, bytes memory ret) = targets[i].call(abi.encodePacked(selector, _zeroArgs()));
                assertFalse(ok, sigs[k]);
                assertEq(bytes4(ret), IAccessManaged.AccessManagedUnauthorized.selector, sigs[k]);
                ++restrictedCount;
            }
        }
        emit log_named_uint("restricted functions", restrictedCount);
        assertGt(restrictedCount, 50); // 防止名单解析为空时误通过
    }

    /// @dev 从 ABI 取出全部会改状态的函数名
    function _writers(string memory json) private view returns (string[] memory names) {
        names = new string[](100);
        uint256 n;
        for (uint256 k;; ++k) {
            string memory entry = string.concat(".abi[", vm.toString(k), "]");
            if (!vm.keyExistsJson(json, entry)) return names;
            if (keccak256(bytes(vm.parseJsonString(json, string.concat(entry, ".type")))) != keccak256("function")) {
                continue;
            }
            bytes32 kind = keccak256(bytes(vm.parseJsonString(json, string.concat(entry, ".stateMutability"))));
            if (kind == keccak256("view") || kind == keccak256("pure")) continue;
            names[n++] = vm.parseJsonString(json, string.concat(entry, ".name"));
        }
    }

    function _zeroArgs() private pure returns (bytes memory) {
        return new bytes(32 * 16);
    }

    function _isWriter(string[] memory writers, string memory sig) private pure returns (bool) {
        for (uint256 i; i < writers.length; ++i) {
            if (bytes(writers[i]).length == 0) return false;
            if (vm.indexOf(sig, string.concat(writers[i], "(")) == 0) return true;
        }
        return false;
    }

    function _isOpen(string[26] memory open, string memory sig) private pure returns (bool) {
        for (uint256 i; i < open.length; ++i) {
            if (keccak256(bytes(open[i])) == keccak256(bytes(sig))) return true;
        }
        return false;
    }

    function test_upgradeNeeds48Hours_andKeepsState() public {
        _genesisN(3);
        address impl = address(new ShareToken());
        bytes memory data = abi.encodeCall(UUPSUpgradeable.upgradeToAndCall, (impl, ""));
        vm.startPrank(p.governance);
        vm.expectRevert();
        token.upgradeToAndCall(impl, "");
        d.manager.schedule(address(token), data, 0);
        skip(48 hours - 1);
        vm.expectRevert();
        d.manager.execute(address(token), data);
        skip(1);
        d.manager.execute(address(token), data);
        vm.stopPrank();
        assertEq(token.totalSupply(), SUPPLY);
        assertEq(token.holderCount(), 3);
        assertEq(token.maxHolders(), 50);
        _expectUnauthorized(p.compliance);
        vm.prank(p.compliance);
        token.upgradeToAndCall(impl, "");
    }

    function test_cannotReinitialize() public {
        vm.expectRevert(Initializable.InvalidInitialization.selector);
        token.initialize("x", "x", address(this), registry);
        vm.expectRevert(Initializable.InvalidInitialization.selector);
        registry.initialize(address(this));
        IdentityRegistry impl = new IdentityRegistry();
        vm.expectRevert(Initializable.InvalidInitialization.selector);
        impl.initialize(address(this));
    }

    function test_grantingRolesNeedsDelay() public {
        vm.prank(p.governance);
        vm.expectRevert();
        d.manager.grantRole(StoRoles.CASE_EXECUTOR, p.governance, 0);
    }

    function test_separationEnforcedAtDeployment() public {
        vm.expectRevert(StoDeployment.RolesNotSeparated.selector);
        this.checkPeople(p, p.compliance); // 审计方不能兼任合规官
        p.treasuryReviewer = p.treasurer;
        vm.expectRevert(StoDeployment.RolesNotSeparated.selector);
        this.checkPeople(p, c.auditor);
    }

    function checkPeople(StoDeployment.People memory people, address auditor) external pure {
        StoDeployment.checkSeparation(people, auditor);
    }
}
