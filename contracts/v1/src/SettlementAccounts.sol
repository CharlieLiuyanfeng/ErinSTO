// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.24;

/// @title 结算账户编号
/// @notice 股东账户就是 investorId。前 4 字节为 0xffffffff 的编号保留给公司和资金池,
///         身份注册表拒绝登记这类 investorId,避免股东账户与公司账户重合。
library SettlementAccounts {
    uint256 private constant PREFIX = uint256(0xffffffff) << 224;

    bytes32 internal constant COMPANY = bytes32(PREFIX | 1);

    function isReserved(bytes32 account) internal pure returns (bool) {
        return uint256(account) >> 224 == 0xffffffff;
    }

    /// @dev 按合约地址和标签区分,更换分红合约后不会与旧资金池重合
    function pool(address owner, bytes32 label, uint256 id) internal pure returns (bytes32) {
        return bytes32(PREFIX | (uint256(keccak256(abi.encode(owner, label, id))) >> 32));
    }
}
