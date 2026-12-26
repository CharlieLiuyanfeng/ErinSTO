// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.24;

import {StoDeployment} from "../script/StoDeployment.sol";

/// @title 一次性授权执行器(仅供本地部署)
/// @notice 在构造函数里执行合约目录的权限表并把管理员交给治理,随后放弃自己的管理员身份。
/// @dev 部署前须先授予本合约地址管理员。没有任何对外函数,部署后不能再做任何操作。
contract DevConfigurator {
    constructor(StoDeployment.Deployed memory d, StoDeployment.People memory p, StoDeployment.Config memory c) {
        StoDeployment.configure(d, p, c);
        StoDeployment.handOver(d, p.governance, c.adminDelay, address(this));
    }
}
