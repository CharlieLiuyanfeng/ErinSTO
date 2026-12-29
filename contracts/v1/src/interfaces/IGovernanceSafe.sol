// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.24;

/// @title 董事多签(Safe 1.4.1)中本系统用到的函数
interface IGovernanceSafe {
    function getOwners() external view returns (address[] memory);
    function getThreshold() external view returns (uint256);
    function isOwner(address owner) external view returns (bool);
    function addOwnerWithThreshold(address owner, uint256 threshold) external;
    function removeOwner(address prevOwner, address owner, uint256 threshold) external;
    function swapOwner(address prevOwner, address oldOwner, address newOwner) external;
    function enableModule(address module) external;
    function setGuard(address guard) external;
    /// @param operation 0 为 call,1 为 delegatecall
    function execTransactionFromModule(address to, uint256 value, bytes memory data, uint8 operation)
        external
        returns (bool success);
}
