// 股东会:召集、通知、委托、投票、计票、会议记录、决议的强制执行和更换董事。需要一条本地链和一套新部署的合约。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'sto-meeting-'));
process.env.DATABASE_URL = process.env.E2E_DATABASE_URL ?? ''; // 必须是空的测试库
process.env.SEED_HOLDERS ??= '6';
const { boot, buildApp } = await import('../server/main.ts');
const { seed } = await import('../scripts/seed.ts');
const { propose } = await import('../server/gov.ts');
const { closeDb, one, q } = await import('../server/db.ts');
const { syncEvents } = await import('../server/indexer.ts');
const { startKeeper } = await import('../server/keeper.ts');
const { stepNow, totpAt } = await import('../server/totp.ts');
const { config } = await import('../server/config.ts');
const { Client, PASSWORD, PIN, Refused, until } = await import('../scripts/client.ts');
const { assembly } = await import('./assembly.ts');
if (process.env.SELF_CUSTODY === '1') { const { Device } = await import('./device.ts'), d = new Device(); Client.device = (ask) => d.sign(ask.frames); }

let pass = 0; const failed: string[] = [];
const test = async (name: string, f: () => Promise<void>) => { const t = Date.now(); try { await f(); pass++; console.log(`  通过 ${name}(${Date.now() - t} ms)`); } catch (e: any) { failed.push(name); console.log(`  失败 ${name}\n    ${e.stack}`); } };
const refused = async (p: Promise<unknown>, code: string) => { try { await p; } catch (e) { if (!(e instanceof Refused) && !(e as any).code) throw e; assert.equal((e as any).code, code, (e as Error).message); return; } assert.fail('应当被拒绝,但成功了:' + code); };

await boot(); console.log('写入虚构数据'); await seed(() => {}, { supply: 1_000_000, price: '10.00' });
const app = await buildApp();
const stop = startKeeper(JSON.parse(fs.readFileSync(config.keysFile, 'utf8')).service, 1, (m) => { if (process.env.VERBOSE) console.log('    ' + m); });
const as = (n: string) => new Client(app, n).login();
const [h1, h2, h3, h4, h5, h6, n1, n2, comp, tr, aud] = await Promise.all(['holder01', 'holder02', 'holder03', 'holder04', 'holder05', 'holder06', 'new01', 'new02', 'compliance', 'treasurer', 'auditor'].map(as));
const dir = await Promise.all(['director1', 'director2', 'director3', 'director4', 'director5'].map(as));
const { signAll, meeting, reach, convene } = assembly(app, dir.slice(0, 3));
const mine = async (c: any, id: number) => (await c.get('/portal/meetings')).list.find((m: any) => m.id === id);
const memberNo = async (c: any) => (await c.get('/portal/summary')).person.memberNo as string;
const invId = async (c: any) => { const no = await memberNo(c); return (await comp.get('/admin/investors')).list.find((r: any) => r.memberNo === no).id as number; };
const vote = (c: any, id: number, choices: number[], principal?: string) => c.post(`/portal/meetings/${id}/vote`, { choices, principal });
const doc = (c: any, h: string) => c.req('GET', '/docs/' + h).then((r: any) => r.text as string);
const general = (title: string, x: object = {}) => ({ matter: 'general', title, body: '虚构议案', ...x });
const { minNotice, minVoting } = (await dir[0].get('/admin/meetings')).rules;

await test('召集:只有董事能拟定,议案逐项检查,签满才生效', async () => {
  const b = { title: '示例', duration: minVoting, motions: [general('议案')] };
  for (const c of [comp, tr, h2]) await refused(c.post('/admin/meetings', b), 'FORBIDDEN');
  await refused(dir[0].post('/admin/meetings', { ...b, pin: '000000' }), 'BAD_SECRET');
  await refused(dir[0].post('/admin/meetings', { ...b, motions: [] }), 'BAD_REQUEST'); await refused(dir[0].post('/admin/meetings', { ...b, duration: minVoting - 1 }), 'BAD_REQUEST');
  await refused(dir[0].post('/admin/meetings', { ...b, motions: Array(11).fill(general('x')) }), 'BAD_REQUEST'); await refused(dir[0].post('/admin/meetings', { ...b, motions: [{ matter: 'split', title: 'x', body: 'x' }] }), 'BAD_REQUEST');
  await refused(dir[0].post('/admin/meetings', { ...b, motions: [{ matter: 'articles', title: 'x', body: 'x' }] }), 'BAD_REQUEST');
  await refused(dir[0].post('/admin/meetings', { ...b, motions: [{ matter: 'directors', title: 'x', body: 'x', candidate: { username: 'comp-new', name: (await one("SELECT display_name FROM users WHERE username='compliance'"))!.display_name } }] }), 'EXISTS');
  const { proposalId } = await dir[0].post('/admin/meetings', b); assert.equal((await dir[0].get('/admin/meetings')).waiting.length, 1); assert.equal((await h2.get('/portal/meetings')).list.length, 0);
  await dir[0].post(`/admin/proposals/${proposalId}/cancel`); assert.equal((await dir[0].get('/admin/meetings')).waiting.length, 0);
});

let first = 0;
await test('通知:股东看到议案和通知文件,记录查看时间;开始前可以由董事会取消', async () => {
  const id = await convene([general('<img src=x>示例')], { startsAt: Math.floor(Date.now() / 1000) + 86400 }), m = await mine(h2, id); first = id;
  assert.equal(m.phase, 'notice'); assert.equal(m.mine.viewed, false); assert.equal((await h2.get('/portal/summary')).meetings.notice, 1); assert.ok(m.startsAt > Date.now() / 1000 + 80000);
  const text = await doc(h2, m.noticeHash); assert.ok(text.includes('&#60;img src=x&#62;') && !text.includes('<img')); assert.ok(!text.includes('示例股东02'));
  assert.equal((await n1.get('/portal/meetings')).list.length, 0); await refused(doc(n1, m.noticeHash), 'NOT_FOUND'); await refused(n2.get('/portal/meetings'), 'NOT_APPROVED');
  await h2.post(`/portal/meetings/${id}/view`); assert.equal((await h2.get('/portal/summary')).meetings.notice, 0); assert.ok((await dir[0].get(`/admin/meetings/${id}/roll`)).list.some((r: any) => r.viewedAt)); await refused(tr.get(`/admin/meetings/${id}/roll`), 'FORBIDDEN');
  await refused(vote(h2, id, [1]), 'WrongPhase'); await signAll((await dir[0].post(`/admin/meetings/${id}/cancel`)).proposalId); assert.equal((await meeting(id)).phase, 'cancelled');
});

let voted = 0, minutes = '';
await test('投票:一枚一票,可以委托,被冻结也能投;不能重复投;计票前不泄露选择', async () => {
  const i1 = await invId(h1), n6 = await memberNo(h6), n5 = await memberNo(h5), ev = await comp.doc('依据.txt', '虚构');
  const { caseId } = await comp.post('/admin/cases/freeze', { investor: String(await invId(h4)), evidenceHash: ev }); await aud.post(`/admin/cases/${caseId}/review`, { approve: true });
  const art = await dir[0].doc('新章程.txt', '虚构的新章程');
  // h1 占 42%,单独不同意就能否决特别事项
  const id = await convene([general('普通事项'), { matter: 'articles', title: '修改章程', body: '虚构议案', evidenceHash: art }, { matter: 'issue', title: '被否决的增资', body: '虚构议案', price: '9', offers: [{ investor: i1, shares: '10' }] }]); voted = id;
  await h5.post(`/portal/meetings/${id}/proxy`, { memberNo: n6 }); await refused(h5.post(`/portal/meetings/${id}/proxy`, { memberNo: n5 }), 'BAD_REQUEST'); await refused(h5.post(`/portal/meetings/${id}/proxy`, { memberNo: 'S-999' }), 'BAD_REQUEST');
  await h4.post(`/portal/meetings/${id}/proxy`, { memberNo: n6 }); await h4.post(`/portal/meetings/${id}/proxy`, { memberNo: '' });
  await reach(id, 'voting'); assert.equal((await h2.get('/portal/summary')).meetings.vote, 1);
  await refused(vote(n1, id, [1, 1, 1]), 'NoVotingPower'); await refused(vote(h1, id, [1, 1]), 'InvalidChoices'); await refused(vote(h1, id, [1, 1, 4]), 'BAD_REQUEST'); await refused(vote(h6, id, [1, 1, 1], await memberNo(h4)), 'NotProxy');
  await vote(h1, id, [1, 1, 2]); await refused(vote(h1, id, [1, 1, 1]), 'AlreadyVoted');
  await vote(h6, id, [3, 1, 1], n5); await refused(vote(h5, id, [1, 1, 1]), 'AlreadyVoted'); await vote(h4, id, [1, 1, 1]);
  // 计票之前谁都看不到票数和选择
  const p = await mine(h2, id), a = await meeting(id); assert.ok(p.motions.every((x: any) => x.votes === null) && a.motions.every((x: any) => x.votes === null)); assert.ok(BigInt(p.votedWeight) > 0n); assert.equal(p.proposer, undefined);
  assert.ok((await dir[0].get(`/admin/meetings/${id}/roll`)).list.every((r: any) => r.choices === null)); assert.ok((await tr.get('/admin/events')).chain.filter((e: any) => e.name === 'VotesCast').every((e: any) => e.args.choices === '计票后显示')); assert.match((await tr.get('/admin/events.csv')).text, /计票后显示/);
  await vote(h2, id, [2, 1, 1]); await vote(h3, id, [1, 1, 1]); await vote(h6, id, [1, 1, 1]); await reach(id, 'finalized');
  const m = await meeting(id); assert.deepEqual(m.motions.map((x: any) => x.state), ['passed', 'passed', 'rejected']); assert.equal(m.votedWeight, '1000000');
  const x = m.motions[0].votes; assert.equal(BigInt(x.for) + BigInt(x.against) + BigInt(x.abstain), 1000000n); assert.equal(m.motions[2].votes.against, (await h1.get('/portal/summary')).position.balance); assert.equal((await dir[0].get('/admin/meetings')).articlesHash, art);
  assert.ok((await tr.get('/admin/events')).chain.some((e: any) => e.name === 'VotesCast' && Array.isArray(e.args.choices)));
});
await test('强制执行:没有通过的决议,后台和合约都拒绝', async () => {
  const m = await meeting(voted), rid = m.motions[2].resolutionId, none = await dir[0].get('/admin/capital'); assert.equal(none.resolutions.length, 0);
  await refused(dir[0].post('/admin/capital', { resolutionId: rid, closesAt: Math.floor(Date.now() / 1000) + 3600 }), 'NoResolution');
  const uid = (await one("SELECT id FROM users WHERE username='director1'"))!.id;
  // 绕过后台,直接构造合约调用
  const w = (await h2.get('/portal/summary')).position.wallets[0];
  await refused(propose(uid, { kind: 'corporate', title: 'x', detail: {}, contract: 'CorporateActions', fn: 'reduceCapital', args: [[w], [1n], 100n, rid] }), 'ResolutionNotUsable');
  await refused(propose(uid, { kind: 'corporate', title: 'x', detail: {}, contract: 'CorporateActions', fn: 'reduceCapital', args: [[w], [1n], 100n, m.motions[0].resolutionId] }), 'ResolutionMismatch');
});
await test('会议记录:自动生成,股东核对后签名;不参会的岗位和外人看不到', async () => {
  await until('会议记录生成', async () => Boolean((await meeting(voted)).minutesHash)); const m = await meeting(voted); minutes = m.minutesHash;
  const t = await doc(h2, minutes); for (const s of ['示例股东05', '委托过', '结果：未通过', '普通事项', '占 100.00%']) assert.ok(t.includes(s), s);
  const d = await doc(h2, m.motions[1].decisionHash); assert.ok(d.includes('修改章程') && !d.includes('示例股东05')); assert.equal(m.motions[2].decisionHash, null);
  await refused(doc(n1, minutes), 'NOT_FOUND'); await refused(doc(tr, minutes), 'FORBIDDEN'); assert.ok(await doc(tr, m.motions[1].decisionHash)); assert.ok(await doc(comp, minutes));
  await h2.post(`/portal/meetings/${voted}/sign-minutes`); await refused(h2.post(`/portal/meetings/${voted}/sign-minutes`), 'AlreadySigned'); await refused(n1.post(`/portal/meetings/${voted}/sign-minutes`), 'NoVotingPower');
  assert.equal((await mine(h2, voted)).mine.signed, true); assert.equal((await meeting(voted)).minutesHash, minutes);
});
await test('股东召集:满十分之一表决权才召开,董事会不能取消,只能引用自己的附件', async () => {
  const b = { title: '股东提议', duration: minVoting, motions: [general('股东议案')] };
  // 持股最少的一人不足十分之一
  const poor = [h5, h6, h4, h3, h2], bal = await Promise.all(poor.map(async (c) => BigInt((await c.get('/portal/summary')).position.balance))), low = poor[bal.indexOf(bal.reduce((x, y) => (y < x ? y : x)))];
  await refused(n1.post('/portal/meetings', b), 'NoVotingPower'); await refused(h2.post('/portal/meetings', { ...b, motions: [{ matter: 'issue', title: 'x', body: 'x', price: '1', offers: [{ investor: 1, shares: '1' }] }] }), 'BAD_REQUEST');
  await refused(h2.post('/portal/meetings', { ...b, motions: [general('x', { evidenceHash: await dir[0].doc('内部.txt', '内部文件') })] }), 'BAD_REQUEST');
  assert.ok(bal.reduce((x, y) => (y < x ? y : x)) < 100000n);
  const { hash } = await low.post('/portal/documents', { name: '附件.txt', mime: 'text/plain', content: Buffer.from('股东附件').toString('base64') });
  await low.post('/portal/meetings', { ...b, motions: [general('股东议案', { evidenceHash: hash })] }); const id = (await dir[0].get('/admin/meetings')).list[0].id; assert.equal((await meeting(id)).phase, 'draft');
  await refused(low.post('/portal/meetings', b), 'DraftAlreadyOpen'); await refused(low.post(`/portal/meetings/${id}/support`), 'AlreadySupported'); await refused(h1.post(`/portal/meetings/${id}/withdraw`), 'NotProposer');
  assert.equal(await doc(h1, hash), '股东附件');
  await h1.post(`/portal/meetings/${id}/support`); assert.equal((await meeting(id)).phase, 'notice'); await refused(dir[0].post(`/admin/meetings/${id}/cancel`), 'NotConvenedByBoard');
  // 没人投票也会到时计票,结果是不通过
  await reach(id, 'finalized'); assert.equal((await meeting(id)).motions[0].state, 'rejected');
});
await test('更换董事:决议通过后自动执行;离任者退出登录且签名作废,新董事能签', async () => {
  const before = (await dir[0].get('/admin/meetings')).directors, out = before.find((d: any) => d.name === before[0].name);
  const outUser = (await one('SELECT u.username, u.id FROM users u JOIN wallets w ON w.user_id=u.id WHERE lower(w.address)=lower($1)', [out.address]))!, gone = dir[Number(outUser.username.slice(-1)) - 1], stay = dir.filter((d) => d !== gone);
  const pending = (await stay[0].post('/admin/proposals', { kind: 'cap', max: '49' })).id; await gone.post(`/admin/proposals/${pending}/sign`); // 离任前签的名
  const { adopt: pass3 } = assembly(app, stay.slice(0, 3));
  const [r] = await pass3([{ matter: 'directors', title: '更换董事', body: '虚构议案', removed: out.address, candidate: { username: 'director9', name: '示例新董事' } }]);
  assert.equal(r.special, false); await until('更换董事执行', async () => (await stay[0].get('/admin/meetings')).directors.some((d: any) => d.name === '示例新董事'));
  await until('离任者停用', async () => (await one('SELECT disabled FROM users WHERE id=$1', [outUser.id]))!.disabled); await refused(gone.get('/admin/overview'), 'UNAUTHENTICATED'); await refused(as(outUser.username), 'BAD_LOGIN');
  const now = await stay[0].get('/admin/meetings'); assert.equal(now.directors.length, before.length); assert.equal(now.newDirectors.length, 1); assert.equal((await comp.get('/admin/overview')).todos.find((t: any) => t.page === 'meetings').n, 1);
  await refused(stay[0].post(`/admin/directors/${now.newDirectors[0].id}/password`), 'FORBIDDEN'); await refused(comp.post(`/admin/directors/${(await one("SELECT id FROM users WHERE username=$1", [stay[0].name]))!.id}/password`), 'CLOSED');
  const { password } = await comp.post(`/admin/directors/${now.newDirectors[0].id}/password`), x = new Client(app, 'director9'), s = await x.req('POST', '/login', { username: 'director9', password, side: 'admin' }); x.cookie = String(s.$cookie).split(';')[0];
  const { totp } = await x.get('/me/first'); await x.post('/me/first', { password: PASSWORD, pin: '730518', code: totpAt(totp.secret, stepNow()) }); await refused(comp.post(`/admin/directors/${now.newDirectors[0].id}/password`), 'CLOSED');
  // 离任者的旧签名不计入,要三名现任董事签
  const sign = (c: any, pin = PIN) => c.post(`/admin/proposals/${pending}/sign`, { pin }); assert.equal((await sign(stay[0])).executed, false); assert.equal((await sign(stay[1])).executed, false); assert.equal((await sign(x, '730518')).executed, true);
});
await test('从头重放链上事件:会议、董事账户和股东会记录不变', async () => {
  const snap = async () => JSON.stringify([(await comp.get('/admin/meetings')).list.map((m: any) => [m.id, m.phase, m.title, m.minutesHash]), await q("SELECT username, disabled FROM users WHERE role='director' ORDER BY id")]);
  const a = await snap(); await q("DELETE FROM meta WHERE k='indexed'"); await syncEvents(); assert.equal(await snap(), a); assert.ok(first && minNotice);
});
stop(); await app.close(); await closeDb(); fs.rmSync(process.env.DATA_DIR!, { recursive: true, force: true });
console.log(`\n通过 ${pass} 项,失败 ${failed.length} 项${failed.length ? ':' + failed.join(';') : ''}`);
process.exit(failed.length ? 1 : 0);
