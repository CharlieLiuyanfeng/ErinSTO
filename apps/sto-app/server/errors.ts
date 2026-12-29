/** 业务错误:message 直接展示给用户 */
export class AppError extends Error {
  status: number; code: string;
  /** 下次登录须填图形验证码，网页据此显示 */
  captcha?: boolean;
  /** 需要本人用硬件钱包签名时，附上待签内容 */
  wallet?: object;
  constructor(message: string, code = 'BAD_REQUEST', status = 400) { super(message); this.code = code; this.status = status; }
}
export const fail = (m: string, code?: string, status?: number): never => { throw new AppError(m, code, status); };

const yuan = (v: unknown) => (Number(v) / 100).toFixed(2);
const TRANSFER = ['正常', '代币已暂停', '不同股东之间不能直接转账', '转出方不具备资格', '受让方未通过准入或 KYC 已过期',
  '转出方已冻结', '受让方已冻结', '可用股份不足', '股东名额已满，新股东暂时不能受让'];
const ORDER = ['不存在', '优先购买期', '开放中', '已成交', '已撤单', '已到期', '越界失效'];
const NAV = ['尚无净值', '有效', '新净值公示期', '等待除息', '净值已过期', '净值不可用'];
export const NAV_STATE_TEXT = NAV;

/** 合约自定义错误 → 中文提示。未列出的显示错误名。 */
export const contractErrors: Record<string, (a: any[]) => string> = {
  TransferRejected: (a) => TRANSFER[Number(a[0])] ?? '过户被拒绝',
  PriceOutOfBand: (a) => `价格 ${yuan(a[0])} 超出允许区间 ${yuan(a[1])} 至 ${yuan(a[2])}`,
  OrderOutOfBand: () => '挂单价格已超出净值区间，永久失效',
  TradingUnavailable: (a) => `当前不能交易：${NAV[Number(a[0])] ?? ''}`,
  OrderNotActive: (a) => Number(a[1]) === 1 ? '优先购买期已结束，正在等待分配' : Number(a[1]) === 2 ? '挂单已开放成交，优先购买期已结束' : `挂单已不可操作，当前状态：${ORDER[Number(a[1])] ?? ''}`,
  OrderStillValid: () => '挂单仍然有效，不能标记失效',
  RofrActive: () => '优先购买期内，只有老股东可以认购',
  RofrHasSubscriptions: () => '已有老股东认购，通知期内不能撤单',
  NotDesignatedBuyer: () => '这是定向转让，只有指定受让方可以买入',
  SelfTrade: () => '不能与自己的挂单成交',
  PartialFillNotAllowed: () => '这张挂单只允许全部成交',
  InvalidQuantity: () => '数量无效',
  InvalidExpiry: () => '有效期无效，最长 30 天',
  InsufficientFunds: (a) => `可用资金不足：可用 ${yuan(a[1])}，需要 ${yuan(a[2])}`,
  SettlementHalted: () => '资金结算已暂停，等待对账恢复',
  DuplicateReference: () => '这个银行流水号已经入账过',
  PayerMismatch: () => '付款人与股东实名不一致，不能入账',
  SelfReviewNotAllowed: () => '不能复核自己提交的内容',
  AccountInDebt: () => '账户有未清欠款，暂不能使用',
  PendingNavExists: () => '已有一份净值在复核或公示中',
  InvalidAuditorSignature: () => '审计机构签名无效',
  InvalidBand: () => '浮动比例超出合约允许的范围',
  CapAboveAbsolute: () => '人数上限不能超过 50',
  CapBelowCurrent: (a) => `人数上限不能低于当前持有人数 ${a[1]}`,
  AlreadyClaimed: () => '本次分红已领取',
  InvestorIsFrozen: () => '账户已冻结',
  WrongStatus: () => '当前状态不能执行这一步',
  FundingMismatch: (a) => `注资金额不符：应为 ${yuan(a[0])}`,
  RecordTimeInPast: () => '基准时点必须晚于当前时间',
  RecordTimeNotReached: () => '基准时点未到',
  DividendTooSmall: () => '分红总额太小，所有人应得都为 0',
  WalletAlreadyBound: () => '钱包已绑定过股东',
  WalletLimitExceeded: () => '每名股东最多绑定 5 个钱包',
  InvestorAlreadyExists: () => '股东编号已存在',
  InvestorNotFound: () => '股东不存在',
  CaseNotExecutable: () => '案件当前不能执行',
  TooEarly: () => '案件未到可执行时间',
  OpenLocksExist: () => '仍有未撤销的挂单锁定',
  GenesisAlreadyDone: () => '初始发行已完成',
  GenesisSupplyMismatch: (a) => `名册合计 ${a[1]} 与总股本 ${a[0]} 不一致`,
  AccessManagedUnauthorized: () => '链上权限不足',
  AlreadyResponded: () => '你已对这笔挂单表态，不能更改',
  BuyerNotEligible: () => '买方当前不能受让：未通过准入、KYC 已过期、账户已冻结或有欠款',
  SellerNotEligible: () => '卖方当前不具备交易资格',
  NotEligible: () => '账户当前不具备操作资格',
  NotRofrParty: () => '通知期开始时你不在名册上，没有优先认购资格',
  RofrNotEnded: () => '优先购买期尚未结束',
  NotSeller: () => '只有挂单人可以操作这笔挂单',
  WrongSide: () => '挂单类型不符，请刷新后重试',
  SaleCommitted: () => '你已同意卖给这张买单，优先购买期内不能撤回',
  TooManyActiveOrders: () => '有效挂单过多，请先撤销一部分',
  TradingIsPaused: () => '交易已暂停',
  NothingToClaim: () => '没有可领取的分红',
  UnknownAccount: () => '资金账户不存在',
  WalletMismatch: () => '钱包不属于这名股东',
  WalletNotBound: () => '钱包没有绑定股东',
  WalletNotEmpty: () => '钱包里仍有股权',
  WalletUnderReplacement: () => '钱包正在更换，暂不能使用',
  InvalidCase: () => '案件内容无效，或与当前状态不符',
  EvidenceRequired: () => '缺少依据文件',
  WrongApprover: () => '冻结类案件只能由审计机构复核，其他案件只能由治理多签批准',
  SelfApproval: () => '不能批准自己发起的案件',
  DuplicateHolder: () => '名册中有重复的股东',
  GenesisNotDone: () => '初始发行尚未完成',
  NoPendingNav: () => '没有待处理的净值',
  InvalidReport: () => '净值报告内容无效，请检查截止日和生效时间',
  ReportAlreadyUsed: () => '这份报告已经使用过',
  InvalidDuration: () => '有效期或通知期无效',
  InvalidTiming: () => '时间参数无效',
  InvalidStatus: () => '状态无效',
  ZeroValue: () => '数值不能为 0',
  WrongDepositStatus: () => '这笔入金当前不能执行这一步',
  WrongWithdrawalStatus: () => '这笔出金当前不能执行这一步',
  UnknownAdjustment: () => '净值调整编号不存在',
  AdjustmentAlreadyApplied: () => '这项净值调整已计入',
  InvalidSupply: () => '减少的数量无效，不能把总股本减到 0',
  WouldZeroHolder: () => '有股东会因减资归零，请先另行处理',
  NotProportional: () => '减资没有按持股比例分配',
  InvalidConsent: () => '股东的认购或回购签名无效',
  ConsentAlreadyUsed: () => '这份认购或回购签名已经使用过',
  KycExpiryShortened: () => '提前 KYC 到期日须审计机构复核',
  NothingScheduled: () => '没有等待生效的更改',
  EnforcedPause: () => '系统已暂停',
};
