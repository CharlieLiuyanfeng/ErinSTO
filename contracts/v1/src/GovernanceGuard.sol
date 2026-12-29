// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.24;

import {IAccessManager} from "@openzeppelin/contracts/access/manager/IAccessManager.sol";
import {IERC165} from "@openzeppelin/contracts/utils/introspection/IERC165.sol";
import {IGovernanceSafe} from "./interfaces/IGovernanceSafe.sol";
import {IShareholderMeeting} from "./interfaces/IShareholderMeeting.sol";
import {StoRoles} from "./StoRoles.sol";

/// @dev Safe 1.4.1 的交易守卫接口。接口编号 0xe6d7a83a 由函数签名决定,参数类型须与 Safe 一致
interface ITransactionGuard {
    function checkTransaction(
        address to,
        uint256 value,
        bytes memory data,
        uint8 operation,
        uint256 safeTxGas,
        uint256 baseGas,
        uint256 gasPrice,
        address gasToken,
        address payable refundReceiver,
        bytes memory signatures,
        address msgSender
    ) external;

    function checkAfterExecution(bytes32 txHash, bool success) external;
}

/// @title 董事多签的交易守卫(不可升级,未经审计)
/// @notice 防止董事多签绕过股东会:改董事名单、签署门槛、守卫、模块,以及升级合约、修改关键权限,
///         都须先有内容一致的 System 决议。日常岗位的授予和撤销不受影响。
/// @dev 岗位以外的权限修改都带执行延时,必须先 schedule,所以只需在 schedule 这一步核对。
contract GovernanceGuard is ITransactionGuard, IERC165 {
    IGovernanceSafe public immutable safe;
    IAccessManager public immutable manager;
    IShareholderMeeting public immutable meeting;

    error ZeroValue();
    error OnlySafe();
    error DelegateCallBlocked();
    error ManagerCallBlocked(bytes4 selector);
    /// @dev 需要决议的交易失败时必须整笔回滚,否则决议会被白白用掉
    error GasRefundNotAllowed();

    constructor(IGovernanceSafe safe_, IAccessManager manager_, IShareholderMeeting meeting_) {
        if (address(safe_) == address(0) || address(manager_) == address(0) || address(meeting_) == address(0)) {
            revert ZeroValue();
        }
        (safe, manager, meeting) = (safe_, manager_, meeting_);
    }

    function checkTransaction(
        address to,
        uint256,
        bytes memory data,
        uint8 operation,
        uint256 safeTxGas,
        uint256,
        uint256 gasPrice,
        address,
        address payable,
        bytes memory,
        address
    ) external {
        if (msg.sender != address(safe)) revert OnlySafe();
        if (operation != 0) revert DelegateCallBlocked();
        (address target, bytes memory payload, bool gated) = _gatedCall(to, data);
        if (!gated) return;
        if (safeTxGas != 0 || gasPrice != 0) revert GasRefundNotAllowed();
        meeting.consumeSystem(keccak256(abi.encode(target, payload)));
    }

    /// @return target 需要决议时,决议所写的目标合约
    /// @return payload 需要决议时,决议所写的调用数据
    /// @return gated 这笔交易是否须有 System 决议
    function _gatedCall(address to, bytes memory data)
        private
        view
        returns (address target, bytes memory payload, bool gated)
    {
        if (to == address(safe)) return (to, data, data.length != 0); // 空交易用来作废一个序号
        if (to != address(manager)) return (to, data, false);
        bytes4 selector = bytes4(data);
        if (selector == IAccessManager.execute.selector || selector == IAccessManager.cancel.selector) {
            return (to, data, false);
        }
        if (selector != IAccessManager.schedule.selector) revert ManagerCallBlocked(selector);
        (target, payload,) = abi.decode(_arguments(data), (address, bytes, uint48));
        gated = target != address(manager) || !_changesStaff(payload);
    }

    /// @dev 去掉开头 4 字节的函数选择器
    function _arguments(bytes memory data) private pure returns (bytes memory args) {
        args = new bytes(data.length - 4);
        for (uint256 i; i < args.length; ++i) {
            args[i] = data[i + 4];
        }
    }

    function checkAfterExecution(bytes32, bool) external {}

    function supportsInterface(bytes4 interfaceId) external pure returns (bool) {
        return interfaceId == type(ITransactionGuard).interfaceId || interfaceId == type(IERC165).interfaceId;
    }

    /// @dev 授予或撤销日常岗位(合规、净值、资金、对账、暂停、审计)
    function _changesStaff(bytes memory payload) private pure returns (bool) {
        if (payload.length < 36) return false;
        bytes4 selector = bytes4(payload);
        if (selector != IAccessManager.grantRole.selector && selector != IAccessManager.revokeRole.selector) {
            return false;
        }
        uint256 role;
        assembly ("memory-safe") {
            role := mload(add(payload, 36))
        }
        return (role >= StoRoles.COMPLIANCE && role <= StoRoles.GUARDIAN) || role == StoRoles.AUDITOR;
    }
}
