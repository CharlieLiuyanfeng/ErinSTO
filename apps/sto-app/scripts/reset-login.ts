// 本人忘记密码或丢失验证器时,由服务器管理员补发一次性密码。必须先当面或通过已登记的联系方式核实身份。
import { boot } from '../server/main.ts';
import { closeDb } from '../server/db.ts';
import { resetLogin } from '../server/auth.ts';
import { token } from '../server/crypto.ts';

const username = process.argv[2];
if (!username) { console.error('用法:npm run login:reset -- 用户名'); process.exit(1); }
await boot();
const password = token().slice(0, 20);
await resetLogin(username, password, 3);
await closeDb();
console.log(`${username} 的一次性密码(3 天内有效,只显示这一次):${password}\n原来的密码、交易密码和验证器已失效,所有设备已退出。这次操作已记入操作日志。`);
process.exit(0);
