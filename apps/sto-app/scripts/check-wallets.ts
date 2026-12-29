// 正式部署合约之前：核对名单里董事和审计机构的登记码，写出合约要用的地址。
import fs from 'node:fs';
import path from 'node:path';
import { selfCustody } from './staff-production.ts';

const file = process.argv[2], chainId = Number(process.env.CHAIN_ID), dir = process.env.DEPLOYMENTS_DIR;
if (!file || !dir) throw new Error('用法:npm run wallets:check -- 名单文件.json(在 deploy/production 的 tools 里运行)');
const out = path.join(dir, 'wallets.json');
if (fs.existsSync(path.join(dir, 'production.json'))) throw new Error('合约已经部署,签名地址已写入合约,不能再改');
const { directors, auditor } = await selfCustody(JSON.parse(fs.readFileSync(file, 'utf8')), chainId);
fs.writeFileSync(out, JSON.stringify({ governanceSigners: directors.map((d) => d.wallet.address), auditor: auditor.wallet.address }, null, 2) + '\n');
console.log(`链编号 ${chainId}。登记码全部有效。请逐一打电话给本人,核对地址与其硬件钱包屏幕上显示的一致:\n`);
for (const d of [...directors, auditor]) console.log(`${d.row.name.trim()}  ${d.row.role === 'auditor' ? '审计机构' : '董事'}  ${d.wallet.address}`);
console.log('\n核对无误后再部署合约。部署后更换地址须经多签修改链上权限。');
