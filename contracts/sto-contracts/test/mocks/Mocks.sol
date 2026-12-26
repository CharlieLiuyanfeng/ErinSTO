// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.24;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {ShareMarket} from "../../src/ShareMarket.sol";

/// @dev 仅供测试:模拟法币托管后记入的等额凭证,6 位小数
contract MockVoucher is ERC20("Mock Custody Voucher", "mCV") {
    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }

    function decimals() public pure override returns (uint8) {
        return 6;
    }
}

/// @dev 转账时扣 1% 手续费
contract FeeVoucher is MockVoucher {
    function _update(address from, address to, uint256 amount) internal override {
        if (from != address(0) && to != address(0)) {
            super._update(from, address(0), amount / 100);
            amount -= amount / 100;
        }
        super._update(from, to, amount);
    }
}

/// @dev 付款时回调交易合约,模拟重入
contract ReentrantVoucher is MockVoucher {
    ShareMarket public market;
    bytes public payload;
    bytes public lastRevert;
    bool public reentered;

    function arm(ShareMarket market_, bytes calldata payload_) external {
        market = market_;
        payload = payload_;
    }

    function _update(address from, address to, uint256 amount) internal override {
        super._update(from, to, amount);
        if (from != address(0) && address(market) != address(0)) {
            (bool ok, bytes memory ret) = address(market).call(payload);
            reentered = ok;
            lastRevert = ret;
        }
    }
}
