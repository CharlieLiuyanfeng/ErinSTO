// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.24;

import {AccessManaged} from "@openzeppelin/contracts/access/manager/AccessManaged.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {SignatureChecker} from "@openzeppelin/contracts/utils/cryptography/SignatureChecker.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {SafeCast} from "@openzeppelin/contracts/utils/math/SafeCast.sol";
import {INavOracle} from "./interfaces/INavOracle.sol";

/// @title NAV 与价格护栏(不可升级,未经审计)
/// @notice NAV:审计机构签名 → 提交人提交 → 另一人复核 → 公示期满生效。X% 只由治理设定,公示后生效。
///         价格版本只增不改。NAV 公示期、除息空档期、过期或区间为空时,没有可成交价格。
/// @dev 到时生效的变更不依赖 sync 是否被调用:所有查询都先把已到时间的变更推算进去(_project)。
contract NavOracle is INavOracle, AccessManaged, EIP712 {
    using SafeCast for uint256;

    uint256 private constant BPS = 10_000;
    uint16 public constant MAX_BAND_BPS = 5_000;
    /// @dev 放宽区间、改公示期和有效期、更换审计签名人都至少延后这么久生效。写死在合约里,治理不能缩短
    uint64 public constant CHANGE_DELAY = 48 hours;
    bytes32 private constant REPORT_TYPEHASH = keccak256(
        "NavReport(bytes32 reportHash,uint64 cutoffAt,uint64 effectiveAt,uint256 navTotal,bytes32[] includedAdjustments)"
    );

    struct Adjustment {
        bytes32 id;
        uint64 at;
        int256 delta; // 分;拆股为 0
    }

    struct ExDividend {
        bytes32 id;
        uint64 recordAt;
    }

    IERC20 public immutable shareToken;

    address private _auditor;
    address private _pendingAuditor; // 0 表示没有
    uint64 private _pendingAuditorAt;
    uint64 private _noticePeriod;
    uint64 private _validityPeriod;
    uint64 private _pendingNoticePeriod;
    uint64 private _pendingValidityPeriod;
    uint64 private _pendingTimingAt; // 0 表示没有

    uint16 private _bandBps;
    uint16 private _pendingBandBps; // 0 表示没有
    uint64 private _pendingBandAt;

    uint256 private _navCount;
    uint256 public pendingNavId;
    bool private _pendingApproved;
    uint64 private _pendingEffectiveAt;
    uint64 private _pendingExpiresAt;
    mapping(uint256 navId => NavReport) private _navs;
    mapping(uint256 navId => address) private _submitterOf;
    mapping(uint256 navId => mapping(bytes32 adjustmentId => bool)) private _included;
    mapping(bytes32 digest => bool) private _digestUsed;

    PriceVersion[] private _versions; // 下标 0 为占位
    Adjustment[] private _adjustments;
    mapping(bytes32 adjustmentId => bool) private _applied;
    ExDividend[] private _exDividends; // 已登记、尚未除息

    constructor(
        address authority_,
        IERC20 shareToken_,
        address auditor_,
        uint16 bandBps_,
        uint64 noticePeriod_,
        uint64 validityPeriod_
    ) AccessManaged(authority_) EIP712("STO NavOracle", "1") {
        if (address(shareToken_) == address(0) || auditor_ == address(0)) revert ZeroValue();
        shareToken = shareToken_;
        _versions.push();
        _checkBand(bandBps_);
        _bandBps = bandBps_;
        emit BandScheduled(0, bandBps_, uint64(block.timestamp));
        _auditor = auditor_;
        emit AuditorChanged(address(0), auditor_);
        _checkTiming(noticePeriod_, validityPeriod_);
        (_noticePeriod, _validityPeriod) = (noticePeriod_, validityPeriod_);
        emit TimingChanged(noticePeriod_, validityPeriod_);
    }

    // ---------------------------------------------------------------- NAV

    function submitNav(NavReport calldata report, bytes calldata auditorSignature)
        external
        restricted
        returns (uint256 navId)
    {
        sync();
        if (pendingNavId != 0) revert PendingNavExists(pendingNavId);
        uint256 active = _versions[_versions.length - 1].navId;
        if (report.reportHash == bytes32(0) || report.cutoffAt == 0 || report.cutoffAt > block.timestamp) {
            revert InvalidReport();
        }
        if (report.cutoffAt < _navs[active].cutoffAt) revert InvalidReport(); // 审计截止日不能倒退
        bytes32 digest = reportDigest(report);
        if (_digestUsed[digest]) revert ReportAlreadyUsed(digest);
        if (!SignatureChecker.isValidSignatureNow(_auditor, digest, auditorSignature)) revert InvalidAuditorSignature();

        navId = ++_navCount;
        for (uint256 i; i < report.includedAdjustments.length; ++i) {
            bytes32 id = report.includedAdjustments[i];
            if (!_applied[id]) revert UnknownAdjustment(id);
            _included[navId][id] = true;
        }
        _navs[navId] = report;
        _submitterOf[navId] = msg.sender;
        pendingNavId = navId;
        emit NavSubmitted(navId, report.reportHash, msg.sender, report.navTotal, report.cutoffAt, report.effectiveAt);
    }

    function reviewNav(uint256 navId, bool approved) external restricted {
        sync();
        if (navId == 0 || navId != pendingNavId) revert NoPendingNav(navId);
        if (msg.sender == _submitterOf[navId]) revert SelfReviewNotAllowed(msg.sender);
        if (!approved) {
            // 公示期内撤回时释放摘要,允许更正后重新提交同一份报告
            if (_pendingApproved) _digestUsed[reportDigest(_navs[navId])] = false;
            pendingNavId = 0;
            _pendingApproved = false;
            emit NavReviewed(navId, msg.sender, false, 0);
            return;
        }
        if (_pendingApproved) revert NoPendingNav(navId);
        NavReport storage report = _navs[navId];
        _digestUsed[reportDigest(report)] = true;
        _pendingApproved = true;
        uint64 earliest = uint64(block.timestamp) + _noticePeriod;
        // 摘要以审计机构签署的 effectiveAt 计算,实际生效时间另存,不改写报告
        _pendingEffectiveAt = report.effectiveAt > earliest ? report.effectiveAt : earliest;
        _pendingExpiresAt = _pendingEffectiveAt + _validityPeriod; // 之后再改有效期不影响这份净值
        emit NavReviewed(navId, msg.sender, true, _pendingEffectiveAt);
    }

    // ---------------------------------------------------------------- 参数

    function scheduleBand(uint16 newBps) external restricted {
        sync();
        _checkBand(newBps);
        _pendingBandBps = newBps; // 覆盖尚未生效的上一次设置
        // 收窄按公示期;放宽至少 48 小时
        uint64 delay = newBps > _bandBps && _noticePeriod < CHANGE_DELAY ? CHANGE_DELAY : _noticePeriod;
        _pendingBandAt = uint64(block.timestamp) + delay;
        emit BandScheduled(_bandBps, newBps, _pendingBandAt);
    }

    function setAuditor(address newAuditor) external restricted {
        sync();
        if (newAuditor == address(0)) revert ZeroValue();
        (_pendingAuditor, _pendingAuditorAt) = (newAuditor, uint64(block.timestamp) + CHANGE_DELAY);
        emit AuditorScheduled(_auditor, newAuditor, _pendingAuditorAt);
    }

    function setTiming(uint64 newNoticePeriod, uint64 newValidityPeriod) external restricted {
        sync();
        _checkTiming(newNoticePeriod, newValidityPeriod);
        (_pendingNoticePeriod, _pendingValidityPeriod) = (newNoticePeriod, newValidityPeriod);
        _pendingTimingAt = uint64(block.timestamp) + CHANGE_DELAY;
        emit TimingScheduled(newNoticePeriod, newValidityPeriod, _pendingTimingAt);
    }

    /// @dev 撤销尚未生效的更改。已到时间的先生效,不能追溯撤销
    function cancelScheduled(ScheduledChange change) external restricted {
        sync();
        if (change == ScheduledChange.Band) {
            if (_pendingBandBps == 0) revert NothingScheduled(change);
            _pendingBandBps = 0;
        } else if (change == ScheduledChange.Timing) {
            if (_pendingTimingAt == 0) revert NothingScheduled(change);
            _pendingTimingAt = 0;
        } else {
            if (_pendingAuditor == address(0)) revert NothingScheduled(change);
            _pendingAuditor = address(0);
        }
        emit ScheduledChangeCancelled(change, msg.sender);
    }

    // ---------------------------------------------------------------- 版本推进与调整

    /// @notice 任何人可调用
    function sync() public {
        PriceVersion[] memory due = _project();
        for (uint256 i; i < due.length; ++i) {
            _push(due[i]);
        }
        if (_navDue()) {
            pendingNavId = 0;
            _pendingApproved = false;
        }
        if (_bandDue()) {
            _bandBps = _pendingBandBps;
            _pendingBandBps = 0;
        }
        if (_timingDue()) {
            (_noticePeriod, _validityPeriod) = (_pendingNoticePeriod, _pendingValidityPeriod);
            _pendingTimingAt = 0;
            emit TimingChanged(_noticePeriod, _validityPeriod);
        }
        if (_auditorDue()) {
            emit AuditorChanged(_auditor, _pendingAuditor);
            _auditor = _pendingAuditor;
            _pendingAuditor = address(0);
        }
    }

    /// @dev 调用方改变总股本之前须先调用 sync,之后再调用本函数,否则到期版本会用错股本
    function applyAdjustment(bytes32 adjustmentId, AdjustmentKind kind, uint256 amount) external restricted {
        sync();
        uint64 at = uint64(block.timestamp);
        int256 delta;
        bytes32 key = adjustmentId;

        if (kind == AdjustmentKind.DividendCancelled) {
            if (_removeExDividend(adjustmentId) != 0) {
                emit AdjustmentApplied(adjustmentId, kind, 0); // 尚未除息,净值未变
                return;
            }
            if (!_applied[adjustmentId]) revert UnknownAdjustment(adjustmentId);
            key = keccak256(abi.encode(adjustmentId, "cancelled"));
            delta = amount.toInt256();
        } else if (kind == AdjustmentKind.Issue) {
            delta = amount.toInt256();
        } else if (kind != AdjustmentKind.Split) {
            delta = -amount.toInt256();
            if (kind == AdjustmentKind.Dividend) {
                uint64 recordAt = _removeExDividend(adjustmentId);
                if (recordAt != 0) at = recordAt; // 除息以基准时点计
            }
        }
        if (_applied[key]) revert AdjustmentAlreadyApplied(key);
        _applied[key] = true;
        _adjustments.push(Adjustment(key, at, delta));
        emit AdjustmentApplied(key, kind, amount);

        PriceVersion memory last = _versions[_versions.length - 1];
        if (last.navId != 0) _push(_make(last.navId, _bandBps, uint64(block.timestamp), last.expiresAt));
    }

    function scheduleExDividend(bytes32 adjustmentId, uint64 recordAt) external restricted {
        if (recordAt == 0) revert ZeroValue();
        if (_applied[adjustmentId]) revert AdjustmentAlreadyApplied(adjustmentId);
        _exDividends.push(ExDividend(adjustmentId, recordAt));
        emit ExDividendScheduled(adjustmentId, recordAt);
    }

    // ---------------------------------------------------------------- 查询与校验

    function requirePriceInBand(uint256 price) external view {
        NavState s = state();
        if (s != NavState.Active) revert TradingUnavailable(s);
        PriceVersion memory v = _current();
        if (price < v.minPrice || price > v.maxPrice) revert PriceOutOfBand(price, v.minPrice, v.maxPrice);
    }

    function isPriceValidSince(uint256 price, uint256 fromVersion) external view returns (bool) {
        for (uint256 i = fromVersion; i < _versions.length; ++i) {
            if (price < _versions[i].minPrice || price > _versions[i].maxPrice) return false;
        }
        PriceVersion[] memory due = _project();
        for (uint256 i; i < due.length; ++i) {
            if (price < due[i].minPrice || price > due[i].maxPrice) return false;
        }
        return true;
    }

    function state() public view returns (NavState) {
        if (_pendingApproved && !_navDue()) return NavState.PendingNotice;
        for (uint256 i; i < _exDividends.length; ++i) {
            if (block.timestamp >= _exDividends[i].recordAt) return NavState.AwaitingExDividend;
        }
        PriceVersion memory v = _current();
        if (v.navId == 0) return NavState.None;
        if (block.timestamp >= v.expiresAt) return NavState.Expired;
        if (v.minPrice == 0 || v.minPrice > v.maxPrice) return NavState.Unusable;
        return NavState.Active;
    }

    function currentVersion() external view returns (uint256) {
        return _versions.length - 1 + _project().length;
    }

    function getVersion(uint256 version) external view returns (PriceVersion memory) {
        uint256 stored = _versions.length;
        return version < stored ? _versions[version] : _project()[version - stored];
    }

    function getNav(uint256 navId) external view returns (NavReport memory) {
        return _navs[navId];
    }

    function bandBps() external view returns (uint16) {
        return _bandDue() ? _pendingBandBps : _bandBps;
    }

    function timing() external view returns (uint64 noticePeriod, uint64 validityPeriod) {
        return _timingDue() ? (_pendingNoticePeriod, _pendingValidityPeriod) : (_noticePeriod, _validityPeriod);
    }

    function auditor() external view returns (address) {
        return _auditorDue() ? _pendingAuditor : _auditor;
    }

    function scheduledBand() external view returns (uint16 newBps, uint64 effectiveAt) {
        if (_pendingBandBps != 0 && !_bandDue()) return (_pendingBandBps, _pendingBandAt);
    }

    function scheduledTiming() external view returns (uint64 noticePeriod, uint64 validityPeriod, uint64 effectiveAt) {
        if (_pendingTimingAt != 0 && !_timingDue()) {
            return (_pendingNoticePeriod, _pendingValidityPeriod, _pendingTimingAt);
        }
    }

    function scheduledAuditor() external view returns (address newAuditor, uint64 effectiveAt) {
        if (_pendingAuditor != address(0) && !_auditorDue()) return (_pendingAuditor, _pendingAuditorAt);
    }

    function reportDigest(NavReport memory report) public view returns (bytes32) {
        return _hashTypedDataV4(
            keccak256(
                abi.encode(
                    REPORT_TYPEHASH,
                    report.reportHash,
                    report.cutoffAt,
                    report.effectiveAt,
                    report.navTotal,
                    keccak256(abi.encodePacked(report.includedAdjustments))
                )
            )
        );
    }

    // ---------------------------------------------------------------- 内部

    function _navDue() private view returns (bool) {
        return _pendingApproved && block.timestamp >= _pendingEffectiveAt;
    }

    function _bandDue() private view returns (bool) {
        return _pendingBandBps != 0 && block.timestamp >= _pendingBandAt;
    }

    function _timingDue() private view returns (bool) {
        return _pendingTimingAt != 0 && block.timestamp >= _pendingTimingAt;
    }

    function _auditorDue() private view returns (bool) {
        return _pendingAuditor != address(0) && block.timestamp >= _pendingAuditorAt;
    }

    function _current() private view returns (PriceVersion memory) {
        PriceVersion[] memory due = _project();
        return due.length == 0 ? _versions[_versions.length - 1] : due[due.length - 1];
    }

    /// @dev 已到时间但尚未写入的版本,按生效时间排列(最多两个:NAV 与 X% 各一)
    function _project() private view returns (PriceVersion[] memory due) {
        bool navDue = _navDue();
        bool bandDue = _bandDue();
        due = new PriceVersion[](2);
        uint256 n;
        PriceVersion memory last = _versions[_versions.length - 1];
        uint256 navId = last.navId;
        uint64 expiresAt = last.expiresAt;
        uint16 band = _bandBps;

        while (navDue || bandDue) {
            uint64 at;
            if (navDue && (!bandDue || _pendingEffectiveAt <= _pendingBandAt)) {
                navDue = false;
                navId = pendingNavId;
                at = _pendingEffectiveAt;
                expiresAt = _pendingExpiresAt;
            } else {
                bandDue = false;
                band = _pendingBandBps;
                at = _pendingBandAt;
            }
            if (navId != 0) due[n++] = _make(navId, band, at, expiresAt);
        }
        assembly {
            mstore(due, n)
        }
    }

    /// @dev 下限向上、上限向下取整到分,取整不会放宽区间
    function _make(uint256 navId, uint16 band, uint64 startedAt, uint64 expiresAt)
        private
        view
        returns (PriceVersion memory)
    {
        uint256 supply = shareToken.totalSupply();
        uint256 perToken = supply == 0 ? 0 : Math.mulDiv(_adjustedNav(navId), 1e4, supply);
        uint256 minPrice = Math.mulDiv(perToken, BPS - band, 1e8, Math.Rounding.Ceil);
        uint256 maxPrice = Math.mulDiv(perToken, BPS + band, 1e8);
        return PriceVersion(navId, perToken, minPrice, maxPrice, band, startedAt, expiresAt);
    }

    /// @dev 报告净值加上审计截止日(含)之后发生、且报告未计入的调整
    function _adjustedNav(uint256 navId) private view returns (uint256) {
        int256 nav = _navs[navId].navTotal.toInt256();
        uint64 cutoffAt = _navs[navId].cutoffAt;
        for (uint256 i; i < _adjustments.length; ++i) {
            Adjustment storage a = _adjustments[i];
            if (a.at >= cutoffAt && !_included[navId][a.id]) nav += a.delta;
        }
        return nav > 0 ? uint256(nav) : 0;
    }

    function _push(PriceVersion memory v) private {
        _versions.push(v);
        emit PriceVersionCreated(_versions.length - 1, v.navId, v.navPerToken, v.minPrice, v.maxPrice);
    }

    function _removeExDividend(bytes32 id) private returns (uint64 recordAt) {
        for (uint256 i; i < _exDividends.length; ++i) {
            if (_exDividends[i].id == id) {
                recordAt = _exDividends[i].recordAt;
                _exDividends[i] = _exDividends[_exDividends.length - 1];
                _exDividends.pop();
                return recordAt;
            }
        }
    }

    function _checkBand(uint16 bps) private pure {
        if (bps == 0 || bps > MAX_BAND_BPS) revert InvalidBand(bps);
    }

    function _checkTiming(uint64 newNoticePeriod, uint64 newValidityPeriod) private pure {
        if (newNoticePeriod > 365 days || newValidityPeriod == 0 || newValidityPeriod > 3650 days) {
            revert InvalidTiming();
        }
    }
}
