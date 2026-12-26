// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.24;

import {AccessControl} from "@openzeppelin/contracts/access/AccessControl.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";

/// @title 审计净值与价格护栏(原型,未经审计)
/// @notice 审计方提交 NAV → 另一账户复核 → 公示期满后生效。X% 只由治理设定,同样公示后生效。
///         NAV 公示期内和 NAV 过期后都不提供价格,交易合约因此停止挂单和成交。
/// @dev 每次 NAV 或 X% 变化生成一个价格版本,按时间追加、从不修改,供交易合约判断挂单是否曾经越界。
///      同一时间只允许一个待生效的版本。
///      金额单位是结算资产的最小单位(例如 6 位小数稳定币的 0.000001)。股份为整数。
contract NavOracle is AccessControl {
    struct Report {
        bytes32 reportHash;
        uint32 auditPeriod; // 例如 202612
        uint64 notBefore;
        address submitter;
        uint256 navTotal;
        uint256 navPerToken;
    }

    struct Version {
        uint64 startsAt;
        uint64 navEffectiveAt;
        uint16 bandBps;
        uint256 reportId;
        uint256 minPrice;
        uint256 maxPrice;
    }

    bytes32 public constant GOVERNANCE_ROLE = keccak256("GOVERNANCE_ROLE");
    bytes32 public constant NAV_ORACLE_ROLE = keccak256("NAV_ORACLE_ROLE");
    bytes32 public constant NAV_REVIEWER_ROLE = keccak256("NAV_REVIEWER_ROLE");
    uint256 public constant BPS = 10_000;
    uint256 public constant MAX_BAND_BPS = 3_000;

    IERC20 public immutable equity;
    /// @notice 价格最小变动单位,例如 0.01 = 10_000(6 位小数资产)
    uint256 public immutable priceTick;

    uint64 public noticePeriod;
    uint64 public validityPeriod;

    uint16 private _initialBandBps; // 只在首个版本产生前使用
    uint256 public proposedReportId; // 等待复核的报告,0 表示没有
    Report[] private _reports; // 下标 0 为占位
    Version[] private _versions;

    event NavProposed(
        uint256 indexed reportId,
        bytes32 indexed reportHash,
        uint32 indexed auditPeriod,
        uint256 navTotal,
        uint256 navPerToken
    );
    event NavApproved(uint256 indexed reportId, address indexed reviewer);
    event NavProposalCancelled(uint256 indexed reportId, address indexed operator);
    event VersionScheduled(
        uint256 indexed version,
        uint256 indexed reportId,
        uint16 bandBps,
        uint256 minPrice,
        uint256 maxPrice,
        uint64 startsAt
    );
    event VersionCancelled(uint256 indexed version, address indexed operator);
    event InitialBandChanged(uint16 bandBps);
    event TimingChanged(uint64 noticePeriod, uint64 validityPeriod);

    error ZeroValue();
    error InvalidParameter();
    error InvalidBand(uint256 bps);
    error NavPerTokenMismatch(uint256 expected, uint256 actual);
    error ProposalExists(uint256 reportId);
    error NoSuchProposal(uint256 reportId);
    error SelfReviewNotAllowed();
    error ChangePending(uint256 startsAt);
    error NothingPending();
    error TradingUnavailable();
    error NavPending(uint256 startsAt);
    error NavExpired(uint256 expiredAt);
    error PriceNotOnTick(uint256 price, uint256 tick);
    error PriceOutOfBand(uint256 price, uint256 minPrice, uint256 maxPrice);

    constructor(
        IERC20 equity_,
        uint256 priceTick_,
        uint16 bandBps_,
        uint64 noticePeriod_,
        uint64 validityPeriod_,
        address governance,
        address submitter,
        address reviewer
    ) {
        if (address(equity_) == address(0) || priceTick_ == 0) revert ZeroValue();
        if (governance == address(0) || submitter == address(0) || reviewer == address(0)) revert ZeroValue();
        if (submitter == reviewer || submitter == governance) revert InvalidParameter();
        equity = equity_;
        priceTick = priceTick_;
        _reports.push();
        _grantRole(DEFAULT_ADMIN_ROLE, governance);
        _grantRole(GOVERNANCE_ROLE, governance);
        _grantRole(NAV_ORACLE_ROLE, submitter);
        _grantRole(NAV_REVIEWER_ROLE, reviewer);
        _setInitialBand(bandBps_);
        _setTiming(noticePeriod_, validityPeriod_);
    }

    // ---------------------------------------------------------------- NAV 发布

    /// @param navPerToken 必须等于 navTotal / 总股本(向下取整),用来发现数量级录入错误
    /// @param notBefore 最早生效时间;实际生效时间不早于复核时间 + 公示期
    function proposeNav(bytes32 reportHash, uint32 auditPeriod, uint256 navTotal, uint256 navPerToken, uint64 notBefore)
        external
        onlyRole(NAV_ORACLE_ROLE)
        returns (uint256 reportId)
    {
        if (proposedReportId != 0) revert ProposalExists(proposedReportId);
        if (reportHash == bytes32(0)) revert ZeroValue();
        if (_versions.length != 0) {
            uint256 latest = _versions[_versions.length - 1].reportId;
            if (auditPeriod < _reports[latest].auditPeriod) revert InvalidParameter();
        }
        uint256 expected = _navPerToken(navTotal);
        if (navPerToken != expected) revert NavPerTokenMismatch(expected, navPerToken);

        reportId = _reports.length;
        _reports.push(Report(reportHash, auditPeriod, notBefore, msg.sender, navTotal, navPerToken));
        proposedReportId = reportId;
        emit NavProposed(reportId, reportHash, auditPeriod, navTotal, navPerToken);
    }

    /// @param reportId 复核人核对过的报告编号,避免批准到被替换的报告
    function approveNav(uint256 reportId) external onlyRole(NAV_REVIEWER_ROLE) {
        if (reportId == 0 || reportId != proposedReportId) revert NoSuchProposal(reportId);
        Report storage r = _reports[reportId];
        if (r.submitter == msg.sender) revert SelfReviewNotAllowed();
        uint256 expected = _navPerToken(r.navTotal);
        if (r.navPerToken != expected) revert NavPerTokenMismatch(expected, r.navPerToken);
        proposedReportId = 0;
        uint16 band = bandBps();
        emit NavApproved(reportId, msg.sender);
        uint64 startsAt = uint64(block.timestamp) + noticePeriod;
        if (r.notBefore > startsAt) startsAt = r.notBefore;
        _schedule(reportId, band, startsAt, startsAt);
    }

    /// @notice 撤回尚未复核的报告
    function cancelProposal() external {
        if (!hasRole(NAV_ORACLE_ROLE, msg.sender)) _checkRole(GOVERNANCE_ROLE);
        uint256 id = proposedReportId;
        if (id == 0) revert NoSuchProposal(0);
        proposedReportId = 0;
        emit NavProposalCancelled(id, msg.sender);
    }

    // ---------------------------------------------------------------- 治理

    /// @notice 设置 X%。首个 NAV 之前立即生效,之后经公示期生效。
    function setBandBps(uint16 newBps) external onlyRole(GOVERNANCE_ROLE) {
        if (_versions.length == 0) {
            _setInitialBand(newBps);
            return;
        }
        _checkBand(newBps);
        Version storage last = _versions[_versions.length - 1];
        _schedule(last.reportId, newBps, uint64(block.timestamp) + noticePeriod, last.navEffectiveAt);
    }

    /// @notice 撤销公示期内的 NAV 或 X% 变更。已生效的版本不能撤销,只能用新版本更正。
    function cancelPendingVersion() external onlyRole(GOVERNANCE_ROLE) {
        uint256 n = _versions.length;
        if (n == 0 || !_isPending(n - 1)) revert NothingPending();
        _versions.pop();
        emit VersionCancelled(n - 1, msg.sender);
    }

    function setTiming(uint64 newNoticePeriod, uint64 newValidityPeriod) external onlyRole(GOVERNANCE_ROLE) {
        _setTiming(newNoticePeriod, newValidityPeriod);
    }

    // ---------------------------------------------------------------- 查询与校验

    function report(uint256 id) external view returns (Report memory) {
        return _reports[id];
    }

    function version(uint256 id) external view returns (Version memory) {
        return _versions[id];
    }

    function versionCount() external view returns (uint256) {
        return _versions.length;
    }

    /// @notice 当前生效的 X%
    function bandBps() public view returns (uint16) {
        (bool exists, uint256 id) = _activeVersion();
        return exists ? _versions[id].bandBps : _initialBandBps;
    }

    /// @notice 当前可成交区间。无 NAV、NAV 公示中、已过期、区间为空时回滚。
    function priceRange() public view returns (uint256 id, uint256 minPrice, uint256 maxPrice) {
        bool exists;
        (exists, id) = _activeVersion();
        if (!exists) revert TradingUnavailable();
        Version storage v = _versions[id];
        // 公示中的新 NAV 已公开,不允许再按旧 NAV 成交。只改 X% 时不暂停。
        uint256 last = _versions.length - 1;
        if (last != id && _versions[last].reportId != v.reportId) revert NavPending(_versions[last].startsAt);
        uint256 expiresAt = uint256(v.navEffectiveAt) + validityPeriod;
        if (block.timestamp >= expiresAt) revert NavExpired(expiresAt);
        (minPrice, maxPrice) = (v.minPrice, v.maxPrice);
        if (minPrice == 0 || minPrice > maxPrice) revert TradingUnavailable();
    }

    function checkPrice(uint256 price) external view returns (uint256 id) {
        uint256 minPrice;
        uint256 maxPrice;
        (id, minPrice, maxPrice) = priceRange();
        if (price % priceTick != 0) revert PriceNotOnTick(price, priceTick);
        if (price < minPrice || price > maxPrice) revert PriceOutOfBand(price, minPrice, maxPrice);
    }

    /// @notice 从 fromVersion 到当前生效版本,价格是否曾经越界
    /// @dev 循环次数 = 挂单存续期间的版本数。同一时间只能有一个待生效版本,
    ///      所以公示期大于 0 时,30 天内的版本数受公示期限制(24 小时公示期约 30 个)。
    function wasOutOfBand(uint256 price, uint256 fromVersion) external view returns (bool) {
        (bool exists, uint256 active) = _activeVersion();
        if (!exists) return false;
        for (uint256 i = fromVersion; i <= active; ++i) {
            if (price < _versions[i].minPrice || price > _versions[i].maxPrice) return true;
        }
        return false;
    }

    // ---------------------------------------------------------------- 内部

    function _navPerToken(uint256 navTotal) private view returns (uint256) {
        uint256 supply = equity.totalSupply();
        if (supply == 0) revert TradingUnavailable();
        return navTotal / supply;
    }

    function _isPending(uint256 id) private view returns (bool) {
        return block.timestamp < _versions[id].startsAt;
    }

    function _activeVersion() private view returns (bool exists, uint256 id) {
        uint256 n = _versions.length;
        if (n != 0 && _isPending(n - 1)) --n;
        return n == 0 ? (false, 0) : (true, n - 1);
    }

    /// @dev 下限向上、上限向下取到 priceTick,取整不会放宽区间
    function _schedule(uint256 reportId, uint16 band, uint64 startsAt, uint64 navEffectiveAt) private {
        uint256 n = _versions.length;
        if (n != 0 && _isPending(n - 1)) revert ChangePending(_versions[n - 1].startsAt);
        uint256 nav = _reports[reportId].navPerToken;
        uint256 unit = BPS * priceTick;
        uint256 minPrice = Math.mulDiv(nav, BPS - band, unit, Math.Rounding.Ceil) * priceTick;
        uint256 maxPrice = Math.mulDiv(nav, BPS + band, unit, Math.Rounding.Floor) * priceTick;
        _versions.push(Version(startsAt, navEffectiveAt, band, reportId, minPrice, maxPrice));
        emit VersionScheduled(n, reportId, band, minPrice, maxPrice, startsAt);
    }

    function _checkBand(uint16 bps) private pure {
        if (bps == 0 || bps > MAX_BAND_BPS) revert InvalidBand(bps);
    }

    function _setInitialBand(uint16 bps) private {
        _checkBand(bps);
        _initialBandBps = bps;
        emit InitialBandChanged(bps);
    }

    function _setTiming(uint64 newNoticePeriod, uint64 newValidityPeriod) private {
        if (newValidityPeriod == 0 || newNoticePeriod > 365 days || newValidityPeriod > 3650 days) {
            revert InvalidParameter();
        }
        noticePeriod = newNoticePeriod;
        validityPeriod = newValidityPeriod;
        emit TimingChanged(newNoticePeriod, newValidityPeriod);
    }
}
