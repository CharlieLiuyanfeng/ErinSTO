// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.24;

/// @dev 付款时回调交易合约,模拟恶意结算资产
contract EvilSettlement {
    address public target;
    bytes public payload;
    bool public reentered;
    bytes public lastRevert;

    function arm(address target_, bytes calldata payload_) external {
        (target, payload) = (target_, payload_);
    }

    function pay(bytes32, bytes32, uint256, bytes32) external {
        (reentered, lastRevert) = target.call(payload);
    }

    function payLocked(bytes32, bytes32, uint256, bytes32) external {
        (reentered, lastRevert) = target.call(payload);
    }

    function lockFunds(bytes32, bytes32, uint256) external {}

    function isBlocked(bytes32) external pure returns (bool) {
        return false;
    }
}
