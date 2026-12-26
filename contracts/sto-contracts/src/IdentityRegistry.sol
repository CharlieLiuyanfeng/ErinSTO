// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.24;

import {AccessControl} from "@openzeppelin/contracts/access/AccessControl.sol";

/// @title 股东白名单
/// @notice 地址首次登记时绑定 investorId,之后不可改绑,只能暂停或恢复资格。
///         不可改绑是"按投资人计数"正确的前提:改绑会让已计入的名额错位。
/// @dev investorId 应为链下 KYC 档案的加盐哈希,不要放姓名、证件号等明文。
contract IdentityRegistry is AccessControl {
    bytes32 public constant COMPLIANCE_AGENT_ROLE = keccak256("COMPLIANCE_AGENT_ROLE");

    mapping(address account => bytes32) public investorOf;
    mapping(address account => bool) public isVerified;

    event IdentityRegistered(address indexed account, bytes32 indexed investorId);
    event VerificationChanged(address indexed account, bool verified);

    error ZeroValue();
    error AlreadyRegistered(address account);
    error NotRegistered(address account);

    constructor(address governance, address compliance) {
        if (governance == address(0) || compliance == address(0)) revert ZeroValue();
        _grantRole(DEFAULT_ADMIN_ROLE, governance);
        _grantRole(COMPLIANCE_AGENT_ROLE, compliance);
    }

    function register(address account, bytes32 investorId) external onlyRole(COMPLIANCE_AGENT_ROLE) {
        if (account == address(0) || investorId == bytes32(0)) revert ZeroValue();
        if (investorOf[account] != bytes32(0)) revert AlreadyRegistered(account);
        investorOf[account] = investorId;
        isVerified[account] = true;
        emit IdentityRegistered(account, investorId);
        emit VerificationChanged(account, true);
    }

    function setVerified(address account, bool verified) external onlyRole(COMPLIANCE_AGENT_ROLE) {
        if (investorOf[account] == bytes32(0)) revert NotRegistered(account);
        isVerified[account] = verified;
        emit VerificationChanged(account, verified);
    }
}
