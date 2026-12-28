// 登录、图形验证码和准入申请的填写检查。只用临时数据库,不需要区块链。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'sto-login-'));
process.env.DATABASE_URL = process.env.E2E_DATABASE_URL ?? ''; // 必须是空的测试库
const { buildApp } = await import('../server/main.ts');
const { closeDb, openDb, q, setMeta } = await import('../server/db.ts');
const { createUser } = await import('../server/auth.ts');
const { open } = await import('../server/crypto.ts');
const { issueCaptcha } = await import('../server/captcha.ts');

let pass = 0, failed = 0;
const test = async (name: string, f: () => Promise<void>) => { try { await f(); pass++; console.log(`  通过 ${name}`); } catch (e: any) { failed++; console.log(`  失败 ${name}\n    ${e.stack}`); } };
await openDb(); await setMeta('live', '{}'); // 启用前不开放注册
const app = await buildApp(), PW = 'right-password';
const user = (username: string, role: 'shareholder' | 'compliance' = 'shareholder') => createUser({ username, password: PW, pin: '123456', role, displayName: username });
const post = async (url: string, payload: object) => { const r = await app.inject({ method: 'POST', url, payload }); return { status: r.statusCode, ...r.json() }; };
const login = (username: string, password: string, x: object = {}) => post('/api/login', { username, password, side: 'portal', ...x });
const solved = () => ({ captchaId: issueCaptcha('2345').id, captcha: '2345' });
const wrong = async (name: string, times: number, x?: () => object) => { let r: any; for (let i = 0; i < times; i++) r = await login(name, 'wrong-password', x?.()); return r; };

await test('错一次不要验证码,错两次后要,正确密码也不能跳过', async () => {
  await user('a');
  const r1 = await wrong('a', 1); assert.equal(r1.code, 'BAD_LOGIN'); assert.equal(r1.captcha, undefined);
  const r2 = await wrong('a', 1); assert.equal(r2.code, 'BAD_LOGIN'); assert.equal(r2.captcha, true);
  const r3 = await login('a', PW); assert.equal(r3.code, 'CAPTCHA_REQUIRED'); assert.equal(r3.captcha, true);
  assert.equal((await login('a', PW, solved())).status, 200);
  assert.equal((await wrong('a', 1)).captcha, undefined, '登录成功后应重新计数');
});
await test('验证码填错、重复使用、过期都不通过,且不消耗密码次数', async () => {
  const id = await user('b'); await wrong('b', 2);
  const c = { captchaId: issueCaptcha('2345').id };
  assert.equal((await login('b', PW, { ...c, captcha: '9999' })).code, 'BAD_CAPTCHA');
  assert.equal((await login('b', PW, { ...c, captcha: '2345' })).code, 'BAD_CAPTCHA', '答错后同一张图应作废');
  const once = solved(); assert.equal((await login('b', 'wrong-password', once)).code, 'BAD_LOGIN'); assert.equal((await login('b', PW, once)).code, 'BAD_CAPTCHA');
  const old = solved(), real = Date.now; Date.now = () => real() + 6 * 60_000;
  try { assert.equal((await login('b', PW, old)).code, 'BAD_CAPTCHA'); } finally { Date.now = real; }
  assert.equal((await q('SELECT failures FROM users WHERE id=$1', [id]))[0].failures, 3);
  assert.equal((await login('b', PW, { ...solved(), captcha: ' ２３４５ ' })).status, 200, '全角数字应当接受');
});
await test('不存在的用户名表现相同', async () => {
  const r = await wrong('nobody', 2); assert.equal(r.code, 'BAD_LOGIN'); assert.equal(r.captcha, true);
  assert.equal((await login('nobody', PW)).code, 'CAPTCHA_REQUIRED');
  assert.equal((await login('nobody', PW, solved())).code, 'BAD_LOGIN');
});
await test('不能借后台入口或省略入口绕过', async () => {
  await user('c'); await wrong('c', 2);
  assert.equal((await login('c', PW, { side: undefined })).code, 'CAPTCHA_REQUIRED');
  assert.equal((await login('c', PW, { side: 'admin' })).code, 'BAD_LOGIN');
  await user('d'); for (let i = 0; i < 2; i++) await login('d', 'wrong-password', { side: 'admin' });
  assert.equal((await login('d', PW)).code, 'CAPTCHA_REQUIRED');
});
await test('并发请求不能绕过', async () => {
  await user('e'); const rs = await Promise.all(Array.from({ length: 10 }, () => login('e', 'wrong-password')));
  assert.equal(rs.filter((r) => r.code === 'BAD_LOGIN').length, 2); assert.equal(rs.filter((r) => r.code === 'CAPTCHA_REQUIRED').length, 8);
});
await test('连续错误 5 次仍然锁定', async () => {
  await user('f'); await wrong('f', 2); await wrong('f', 3, solved);
  assert.equal((await login('f', PW, solved())).code, 'LOCKED');
});
await test('管理后台登录不受影响', async () => {
  await user('staff', 'compliance');
  for (let i = 0; i < 3; i++) { const r = await login('staff', 'wrong-password', { side: 'admin' }); assert.equal(r.code, 'BAD_LOGIN'); assert.equal(r.captcha, undefined); }
  assert.equal((await login('staff', PW, { side: 'admin' })).status, 200);
});
await test('新注册的账户不受之前的尝试影响;隔天重新计数', async () => {
  await wrong('newbie', 2); assert.equal((await post('/api/register', { username: 'newbie', password: PW, pin: '123456' })).status, 200);
  assert.equal((await login('newbie', PW)).status, 200);
  await user('g'); await wrong('g', 2); await q("UPDATE login_failures SET updated_at = now() - interval '25 hours'");
  assert.equal((await login('g', PW)).status, 200);
});
await test('取图接口返回 PNG 且不缓存,不含答案', async () => {
  const r = await app.inject('/api/captcha'), j = r.json();
  assert.equal(r.headers['cache-control'], 'no-store'); assert.deepEqual(Object.keys(j), ['id', 'image']); assert.match(j.image, /^data:image\/png;base64,iVBOR/);
});
await test('企业准入申请须填正确的统一社会信用代码,自然人不受影响', async () => {
  const apply = async (name: string, x: object) => {
    const r = await app.inject({ method: 'POST', url: '/api/login', payload: { username: name, password: PW, side: 'portal' } });
    const cookie = String(r.headers['set-cookie']).split(';')[0];
    const a = await app.inject({ method: 'POST', url: '/api/portal/application', headers: { cookie, 'idempotency-key': randomUUID() }, payload: { name: '示例企业', contact: 'a@example.invalid', beneficialOwner: '示例股东', noProxy: true, ...x } });
    return { status: a.statusCode, ...a.json() };
  };
  const saved = async (name: string) => JSON.parse(open((await q('SELECT i.pii_enc FROM investors i JOIN users u ON u.id=i.user_id WHERE u.username=$1', [name]))[0].pii_enc)).idNumber;
  await user('corp1'); await user('person1');
  for (const idNumber of ['440101000000001', '91000000MA00000001']) { const r = await apply('corp1', { kind: 'corporate', idNumber }); assert.equal(r.status, 400); assert.match(r.error, /统一社会信用代码不正确/); }
  assert.match((await apply('corp1', { kind: 'corporate', idNumber: '' })).error, /统一社会信用代码/);
  assert.equal((await apply('corp1', { kind: 'corporate', idNumber: ' 91000000 ma0000000n ' })).status, 200); assert.equal(await saved('corp1'), '91000000MA0000000N');
  assert.equal((await apply('person1', { kind: 'natural', idNumber: 'DEMO-person1' })).status, 200); assert.equal(await saved('person1'), 'DEMO-person1');
});
await app.close(); await closeDb(); fs.rmSync(process.env.DATA_DIR!, { recursive: true, force: true });
console.log(`\n通过 ${pass} 项,失败 ${failed} 项`);
process.exit(failed ? 1 : 0);
