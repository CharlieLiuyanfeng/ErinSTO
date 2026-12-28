import fs from 'node:fs';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { action, need, ROLES, str, type Role, type User } from './auth.ts';
import { ROOT } from './config.ts';
import { fail } from './errors.ts';
import { activate, importRoster, issueCodes, mySetup, proposeGenesis, saveCompany, setupState, signLaunch } from './init.ts';
import { needSetup } from './launch.ts';
import { document } from './routes-admin.ts';
import { cents, intId, qty } from './routes-portal.ts';
import type { RosterRow } from '../shared/roster.ts';

const STAFF = ROLES.filter((r) => r !== 'shareholder');
const FILES: Record<string, string> = { 'roster-template.xlsx': '股东名册模板.xlsx', 'roster-demo.xlsx': '虚构股东名册.xlsx' };

/** 系统初始化。除查看外，启用后全部关闭 */
export function initRoutes(app: FastifyInstance) {
  const post = (url: string, roles: Role[], fn: (u: User, b: any) => Promise<unknown>, x: { pin?: boolean; onceOnly?: object } = {}) =>
    action(app, '/api/admin/init' + url, roles, (req) => fn(req.user, req.body ?? {}), { ...x, when: 'setup' });

  app.get('/api/admin/init', { preHandler: need(...STAFF) }, (req) => setupState(req.user.role, req.user.id));
  app.get('/api/admin/init/files/:name', { preHandler: need(...STAFF) }, async (req: any, reply) => {
    const name = FILES[req.params.name] ?? fail('文件不存在', 'NOT_FOUND', 404);
    return reply.type('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet').header('content-disposition', `attachment; filename*=UTF-8''${encodeURIComponent(name)}`)
      .send(fs.readFileSync(path.join(ROOT, 'assets', req.params.name)));
  });
  app.get('/api/portal/init', { preHandler: need('shareholder') }, (req) => mySetup(req.user.id));

  post('/company', ['director'], async (u, b) => saveCompany(u.id, {
    legalName: str(b.legalName, '公司全称', 100), creditCode: str(b.creditCode, '统一社会信用代码', 40), custodyName: str(b.custodyName, '托管银行户名', 100),
    registeredCapital: cents(b.registeredCapital, '注册资本'), totalShares: qty(b.totalShares, '总股数'), issuePrice: cents(b.issuePrice, '每枚发行价'),
  }));
  post('/roster', ['director'], async (u, b) => {
    if (!Array.isArray(b.rows) || b.rows.length > 1000) fail('名册格式不正确');
    const s = (v: unknown, max = 200) => { const x = String(v ?? '').trim(); if (x.length > max) fail('名册里有内容过长'); return x; };
    return importRoster(u.id, b.rows.map((r: any): RosterRow => ({ kind: r?.kind === 'corporate' ? 'corporate' : 'natural', name: s(r?.name, 100), idNumber: s(r?.idNumber, 60), contact: s(r?.contact, 100), beneficialOwner: s(r?.beneficialOwner), shares: s(r?.shares, 40) })));
  });
  post('/codes', ['compliance'], async (u, b) => ({ codes: await issueCodes(u.id, b.id ? intId(b.id) : undefined) }), { onceOnly: { codes: [] } });
  post('/genesis', ['director'], async (u, b) => ({ id: await proposeGenesis(u.id, await document(b.evidenceHash, '股东名册或章程')) }));
  post('/live', ['director'], async (u) => signLaunch(u.id));

  app.post('/api/activate', async (req) => {
    await needSetup();
    const b = (req.body ?? {}) as any;
    await activate({ code: str(b.code, '激活码', 60), idTail: str(b.idTail, '证件号码后四位', 10), noProxy: b.noProxy === true, username: str(b.username, '用户名', 40), password: str(b.password, '登录密码'), pin: str(b.pin, '交易密码') });
    return { ok: true };
  });
}
