/** 结算货币的显示名称。代码来自 CashVoucher 合约，部署后不能改；旧测试链是 TST，照实显示 */
export const currencyName = (code: string) => (code === 'CNY' ? '人民币（CNY）' : code === 'TST' ? '测试币（TST）' : code || '待定');
