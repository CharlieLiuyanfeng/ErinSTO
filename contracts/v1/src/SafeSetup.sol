// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.24;

import {IGovernanceSafe} from "./interfaces/IGovernanceSafe.sol";

/// @title 建立董事多签时一次性装好股东会模块和交易守卫
/// @dev 只由 Safe.setup 以 delegatecall 调用,此时 address(this) 是正在建立的多签。
///      直接调用本合约没有效果:本合约没有 enableModule 函数,调用会失败。
contract SafeSetup {
    function setup(address module, address guard) external {
        IGovernanceSafe(address(this)).enableModule(module);
        IGovernanceSafe(address(this)).setGuard(guard);
    }
}
