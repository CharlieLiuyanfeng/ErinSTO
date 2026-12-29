// 一次性密码、首次登录、双重验证和正式环境限流的检查。只用临时数据库,不需要区块链。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'sto-first-'));
process.env.DATABASE_URL = process.env.E2E_DATABASE_URL ?? ''; // 必须是空的测试库
process.env.LOGIN_RATE = '200';
const { buildApp } = await import('../server/main.ts');
const { closeDb, one, openDb, q, setMeta } = await import('../server/db.ts');
const { createUser, resetLogin } = await import('../server/auth.ts');
const { matchTotp, stepNow, totpAt } = await import('../server/totp.ts');
const { matchStaff } = await import('../scripts/staff-production.ts');

let pass = 0, failed = 0;
const test = async (name: string, f: () => Promise<void>) => { try { await f(); pass++; console.log(`  通过 ${name}`); } catch (e: any) { failed++; console.log(`  失败 ${name}\n    ${e.stack}`); } };
await openDb(); await setMeta('live', '{}');
const app = await buildApp(), TEMP = 'temporary-password', PW = 'my-own-password', PIN = '604913';
const call = async (method: 'GET' | 'POST', url: string, cookie = '', payload?: object, ip = '10.0.0.1') => { const r = await app.inject({ method, url: '/api' + url, payload, headers: { cookie }, remoteAddress: ip }); return { status: r.statusCode, cookie: String(r.headers['set-cookie'] ?? '').split(';')[0], ...r.json() }; };
const login = (username: string, password: string, side: string, totp?: string) => call('POST', '/login', '', { username, password, side, totp });
/** 完成首次登录,返回验证器密钥 */
const open = async (username: string) => {
  const c = (await login(username, TEMP, 'admin')).cookie, { totp } = await call('GET', '/me/first', c);
  assert.equal((await call('POST', '/me/first', c, { password: PW, pin: PIN, code: totpAt(totp.secret, stepNow() - 1) })).status, 200);
  return { secret: totp.secret as string, cookie: c };
};

await test('动态验证码符合 RFC 6238 的示例', async () => {
  const s = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
  assert.equal(totpAt(s, Math.floor(59 / 30)), '287082'); assert.equal(totpAt(s, Math.floor(1111111109 / 30)), '081804'); assert.equal(totpAt(s, Math.floor(20000000000 / 30)), '353130');
  assert.equal(matchTotp(s, totpAt(s, stepNow() - 3)), 0); assert.equal(matchTotp(s, ''), 0);
});
await test('一次性密码登录后,设好密码前什么都不能做', async () => {
  await createUser({ username: 'boss', role: 'director', displayName: '董事', password: TEMP, pin: 'x', tempDays: 7 });
  const r = await login('boss', TEMP, 'admin'); assert.equal(r.status, 200);
  assert.equal((await call('GET', '/me', r.cookie)).first, true);
  for (const u of ['/admin/overview', '/admin/init']) { const x = await call('GET', u, r.cookie); if (x.status !== 404) assert.equal(x.code, 'FIRST_LOGIN', u); }
  assert.equal((await call('POST', '/me/password', r.cookie, { current: TEMP, password: PW })).code, 'FIRST_LOGIN');
  const { totp } = await call('GET', '/me/first', r.cookie), code = totpAt(totp.secret, stepNow());
  assert.equal((await call('GET', '/me/first', r.cookie)).totp.secret, totp.secret, '刷新页面不能换密钥');
  assert.match(totp.qr, /^data:image\/svg/);
  const set = (b: object) => call('POST', '/me/first', r.cookie, { password: PW, pin: PIN, code, ...b });
  assert.equal((await set({ password: TEMP })).status, 400); assert.equal((await set({ password: 'short' })).status, 400);
  assert.equal((await set({ pin: '123456' })).status, 400); assert.equal((await set({ pin: '888888' })).status, 400);
  assert.equal((await set({ code: undefined })).status, 400); assert.equal((await set({ code: totpAt(totp.secret, stepNow() - 5) })).code, 'BAD_TOTP');
  assert.equal((await set({})).status, 200); assert.equal((await call('GET', '/me', r.cookie)).first, false);
  assert.equal((await set({})).code, 'NOT_FIRST'); assert.equal((await call('GET', '/me/first', r.cookie)).code, 'NOT_FIRST');
});
await test('以后登录必须有动态验证码,同一个码只能用一次', async () => {
  await createUser({ username: 'comp', role: 'compliance', displayName: '合规', password: TEMP, pin: 'x', tempDays: 7 });
  const { secret } = await open('comp');
  assert.equal((await login('comp', TEMP, 'admin')).code, 'BAD_LOGIN'); assert.equal((await login('comp', PW, 'admin')).code, 'TOTP_REQUIRED');
  assert.equal((await login('comp', PW, 'admin', '000000')).code, 'BAD_TOTP');
  const code = totpAt(secret, stepNow()); assert.equal((await login('comp', PW, 'admin', code)).status, 200); assert.equal((await login('comp', PW, 'admin', code)).code, 'BAD_TOTP');
  assert.notEqual((await one("SELECT totp_enc FROM users WHERE username='comp'"))!.totp_enc, secret, '密钥应加密保存');
});
await test('知道密码也不能无限试动态验证码', async () => {
  await createUser({ username: 'tres', role: 'treasurer', displayName: '出纳', password: TEMP, pin: 'x', tempDays: 7 });
  const { secret } = await open('tres'); let last: any;
  for (let i = 0; i < 6; i++) { await login('tres', PW, 'admin'); last = await login('tres', PW, 'admin', '000000'); }
  assert.equal(last.code, 'LOCKED'); assert.equal((await login('tres', PW, 'admin', totpAt(secret, stepNow()))).code, 'LOCKED');
});
await test('一次性密码过期作废;补发后旧密码、验证器和登录全部失效', async () => {
  await createUser({ username: 'late', role: 'auditor', displayName: '审计', password: TEMP, pin: 'x', tempDays: 7 });
  await q("UPDATE users SET temp_until=now() - interval '1 minute' WHERE username='late'"); assert.equal((await login('late', TEMP, 'admin')).code, 'TEMP_EXPIRED');
  await resetLogin('late', TEMP, 3); const { cookie } = await open('late');
  await resetLogin('late', 'another-temporary', 3);
  assert.equal((await call('GET', '/me', cookie)).code, 'UNAUTHENTICATED'); assert.equal((await login('late', PW, 'admin')).code, 'BAD_LOGIN'); assert.equal((await login('late', 'another-temporary', 'admin')).status, 200);
  await assert.rejects(resetLogin('nobody', TEMP, 3), /不存在/);
});
await test('股东补发密码后不需要绑定验证器', async () => {
  await createUser({ username: 'holder', role: 'shareholder', displayName: '股东', password: 'old-password', pin: PIN }); await resetLogin('holder', TEMP, 3);
  const { cookie } = await login('holder', TEMP, 'portal'); assert.equal((await call('GET', '/me/first', cookie)).totp, null);
  assert.equal((await call('POST', '/me/first', cookie, { password: 'eight888', pin: PIN })).status, 200); assert.equal((await login('holder', 'eight888', 'portal')).status, 200);
});
await test('管理人员改密码也要 12 位', async () => {
  await createUser({ username: 'rev', role: 'treasury_reviewer', displayName: '复核', password: PW, pin: PIN }); const { cookie } = await login('rev', PW, 'admin');
  assert.equal((await call('POST', '/me/password', cookie, { current: PW, password: 'only8chr' })).status, 400);
});
await test('管理人员名单:缺人、重名、一人两岗都不接受', async () => {
  const keys = { compliance: '0x3', navSubmitter: '0x4', navReviewer: '0x5', treasurer: '0x7', treasuryReviewer: '0x8', reconciler: '0x9' };
  const roles = ['director', 'director', 'compliance', 'nav_submitter', 'nav_reviewer', 'auditor', 'treasurer', 'treasury_reviewer', 'reconciler'] as const;
  const list = roles.map((role, i) => ({ username: `user${i}`, role, name: `人员${i}` }));
  assert.equal(matchStaff(list, keys, 2).find((x) => x.row.role === 'treasurer')!.key, '0x7');
  assert.throws(() => matchStaff(list.slice(1), keys, 2), /董事应为 2 人/); assert.throws(() => matchStaff(list.map((r, i) => i ? r : { ...r, name: '人员3' }), keys, 2), /两个岗位/);
  assert.throws(() => matchStaff(list.map((r) => ({ ...r, username: 'same' })), keys, 2), /用户名重复/); assert.throws(() => matchStaff(list.map((r) => r.role === 'auditor' ? { ...r, role: 'treasurer' as const } : r), keys, 2), /有且只有 1 人/);
});
await test('同一 IP 登录过于频繁会被拒绝,不影响其他 IP', async () => {
  let r: any; for (let i = 0; i < 205; i++) r = await call('GET', '/captcha', '', undefined, '10.9.9.9');
  assert.equal(r.code, 'TOO_MANY'); assert.equal((await call('GET', '/captcha', '', undefined, '10.9.9.8')).status, 200);
});
await test('附件:无关岗位不能下载,能下载的留下记录', async () => {
  const as = async (role: any) => { await createUser({ username: `doc_${role}`, role, displayName: role, password: PW, pin: PIN }); return (await login(`doc_${role}`, PW, 'admin')).cookie; };
  const [comp, tre] = [await as('compliance'), await as('treasurer')], get = (h: string, c: string) => app.inject({ method: 'GET', url: '/api/docs/' + h, headers: { cookie: c } });
  const by = async (n: string) => (await q('SELECT id FROM users WHERE username=$1', [n]))[0].id;
  const add = async (h: string, who: string) => q("INSERT INTO documents(hash,name,mime,content,uploaded_by,sealed) VALUES ($1,'f.txt','text/plain',$2,$3,false)", [h, Buffer.from('虚构证件'), await by(who)]);
  await add('0xaa', 'doc_compliance'); await add('0xbb', 'doc_treasurer');
  assert.equal((await get('0xaa', tre)).json().code, 'FORBIDDEN'); assert.equal((await get('0xbb', tre)).statusCode, 200); assert.equal((await get('0xaa', comp)).body, '虚构证件');
  const log = await q("SELECT user_id, detail FROM audit WHERE action='下载附件' ORDER BY id"); assert.deepEqual(log.map((r) => [r.user_id, r.detail.hash]), [[await by('doc_treasurer'), '0xbb'], [await by('doc_compliance'), '0xaa']]);
});
await test('其他网站的页面不能代发操作,即使是同一主域名', async () => {
  const from = async (site?: string, method: 'GET' | 'POST' = 'POST') => (await app.inject({ method, url: '/api/login', payload: method === 'POST' ? {} : undefined, headers: site ? { 'sec-fetch-site': site } : {} })).json().code;
  for (const s of ['same-site', 'cross-site', 'none']) assert.equal(await from(s), 'CROSS_SITE', s);
  assert.notEqual(await from('same-origin'), 'CROSS_SITE'); assert.notEqual(await from(), 'CROSS_SITE');
});
await app.close(); await closeDb(); fs.rmSync(process.env.DATA_DIR!, { recursive: true, force: true });
console.log(`\n${pass} 项通过,${failed} 项失败`); process.exit(failed ? 1 : 0);
