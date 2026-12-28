// 清空本应用的本地数据(内嵌数据库和自动生成的主密钥)。只删除 data/ 目录,不影响区块链和代码。
import fs from 'node:fs';
import path from 'node:path';
import { config, ROOT } from '../server/config.ts';
if (config.databaseUrl) { console.error('正在使用外部数据库(DATABASE_URL),请自行清空,本命令不处理。'); process.exit(1); }
if (path.resolve(config.dataDir) !== path.join(ROOT, 'data')) { console.error(`DATA_DIR 不是默认目录,请手动删除:${config.dataDir}`); process.exit(1); }
fs.rmSync(config.dataDir, { recursive: true, force: true });
console.log('已清空本地数据。请重新部署合约(或使用新的测试链)后,运行 npm run staff 走初始化流程,或运行 npm run seed 直接写入虚构数据。');
