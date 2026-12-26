// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.24;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";

/// @notice 仅供本地联调的临时凭证,没有双人核对。正式的 CashVoucher 完成后删除。
contract DevVoucher is ERC20("Dev Voucher", "devCV") {
    address public immutable minter;

    error NotMinter();

    constructor(address minter_) {
        minter = minter_;
    }

    function mint(address to, uint256 amount) external {
        if (msg.sender != minter) revert NotMinter();
        _mint(to, amount);
    }

    function decimals() public pure override returns (uint8) {
        return 6;
    }
}
