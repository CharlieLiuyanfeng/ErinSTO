// 从合约编译产物提取后端使用的 ABI。用法：npm run abi [-- 产物目录]
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const src = path.resolve(process.argv[2] ?? path.join(root, '../../contracts/v1/artifacts'));
const out: Record<string, unknown[]> = {};
for (const f of fs.readdirSync(src).filter((x) => x.endsWith('.json')).sort()) {
  const j = JSON.parse(fs.readFileSync(path.join(src, f), 'utf8'));
  const abi = Array.isArray(j) ? j : j.abi;
  if (abi?.length) out[f.replace(/\.json$/, '')] = abi;
}
if (!out.ShareToken) throw new Error(`${src} 里没有合约产物`);
fs.writeFileSync(path.join(root, 'abi/abis.json'), JSON.stringify(out, null, 1));
console.log(`写入 abi/abis.json：${Object.keys(out).join('、')}`);
