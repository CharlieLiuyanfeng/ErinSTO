import fs from 'node:fs';
import path from 'node:path';
import Fastify from 'fastify';
import cookie from '@fastify/cookie';
import fstatic from '@fastify/static';
import type { Hex } from 'viem';
import { config, ROOT } from './config.ts';
import { audit, closeDb, getMeta, one, openDb, setMeta } from './db.ts';
import { connect, dep, explain, onAfterTx, pub } from './chain.ts';
import { checkSameChain, syncEvents } from './indexer.ts';
import { checkProduction, limitLogins } from './production.ts';
import { authRoutes, big, need } from './auth.ts';
import { portalRoutes } from './routes-portal.ts';
import { adminRoutes } from './routes-admin.ts';
import { maySeeResolution, staffMaySee } from './corporate.ts';
import { isMeetingDoc, maySeeMeeting } from './meeting.ts';
import { personOfUser } from './views.ts';
import { startKeeper } from './keeper.ts';
import { AppError } from './errors.ts';
import { openBytes, randomHex32 } from './crypto.ts';
import { adoptExisting } from './launch.ts';
import { initRoutes } from './routes-init.ts';
import { resetRoutes } from './resets.ts';
import { kycRoutes } from './kyc.ts';
import { CHAIN_NAME } from '../shared/chain-name.ts';

export async function boot() {
  await openDb();
  await connect();
  await checkSameChain();
  if (config.production) await checkProduction();
  if (!(await getMeta('bank_salt'))) await setMeta('bank_salt', randomHex32());
  if (!(await getMeta('company_name'))) await setMeta('company_name', process.env.COMPANY_NAME ?? '示例公司');
  await adoptExisting();
  onAfterTx(syncEvents);
  await syncEvents();
}

export async function buildApp() {
  const app = Fastify({ logger: { level: process.env.LOG_LEVEL ?? 'warn' }, bodyLimit: 15 * 1024 * 1024, trustProxy: config.production && ((_addr: string, hop: number) => hop < 1) }); // 正式环境只有反向代理能访问本服务。只信最近一层，访客自己填的来源地址不算
  app.setReplySerializer((p) => JSON.stringify(p, big));
  await app.register(cookie);
  limitLogins(app);
  // 同一主域名下的其他网站也算“同站”，SameSite 拦不住，所以只接受本网站页面发起的操作
  app.addHook('onRequest', async (req) => {
    const from = req.headers['sec-fetch-site'];
    if (req.method !== 'GET' && from && from !== 'same-origin') throw new AppError('请从本系统的页面操作', 'CROSS_SITE', 403);
  });
  app.addHook('onSend', async (_req, reply) => {
    reply.header('x-content-type-options', 'nosniff').header('x-frame-options', 'DENY').header('referrer-policy', 'no-referrer')
      .header('content-security-policy', "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
  });
  app.setErrorHandler((e, req, reply) => {
    const x = (e as any).validation || (e as any).statusCode < 500 && !(e instanceof AppError) ? new AppError('请求格式不正确', 'BAD_REQUEST', (e as any).statusCode ?? 400) : explain(e);
    if (x.status >= 500) req.log.error(e);
    // 内部错误不把细节返回给浏览器
    reply.status(x.status).send({ error: x.code === 'INTERNAL' ? '系统内部错误，请稍后重试' : x.message, code: x.code, ...(x.captcha ? { captcha: true } : {}), ...(x.wallet ? { wallet: x.wallet } : {}) });
  });
  authRoutes(app); portalRoutes(app); adminRoutes(app); initRoutes(app); resetRoutes(app); kycRoutes(app);
  app.get('/api/docs/:hash', { preHandler: need() }, async (req: any, reply) => {
    const d = await one(`SELECT d.name,d.mime,d.content,d.sealed,EXISTS(SELECT 1 FROM nav_reports r WHERE r.report_hash=d.hash AND r.status='approved') AS public FROM documents d WHERE hash=$1`, [String(req.params.hash).toLowerCase()]);
    // 股东只能下载已通过复核的净值报告,以及与自己有关的增资、回购、减资决议和股东会文件
    if (!d || (req.user.role === 'shareholder' && !d.public && !(await maySeeResolution(req.user.id, String(req.params.hash).toLowerCase())) && !(await maySeeMeeting(await personOfUser(req.user.id), String(req.params.hash).toLowerCase())))) throw new AppError('文件不存在', 'NOT_FOUND', 404);
    if (req.user.role !== 'shareholder' && !d.public) {
      if (!(await staffMaySee(req.user, String(req.params.hash).toLowerCase())) && !(await isMeetingDoc(String(req.params.hash).toLowerCase()))) throw new AppError('你的岗位不能查看这份附件', 'FORBIDDEN', 403);
      await audit(req.user.id, '下载附件', { hash: String(req.params.hash).toLowerCase() });
    }
    return reply.type('application/octet-stream').header('content-disposition', `attachment; filename*=UTF-8''${encodeURIComponent(d.name)}`).send(d.sealed ? openBytes(Buffer.from(d.content)) : Buffer.from(d.content));
  });
  app.get('/api/health', async (_req, reply) => {
    const b = await pub.getBlock(), ok = !config.production || Date.now() / 1000 - Number(b.timestamp) < 120; // 两分钟没有新区块即视为停链
    return reply.status(ok ? 200 : 503).send({ ok, block: b.number.toString(), chainId: dep.chainId, chainName: CHAIN_NAME });
  });
  const dist = path.join(ROOT, 'dist');
  if (fs.existsSync(dist)) {
    await app.register(fstatic, { root: dist });
    app.get('/', (_r, reply) => reply.redirect('/portal/'));
  }
  return app;
}

if (import.meta.main) {
  await boot();
  const app = await buildApp();
  const keys = fs.existsSync(config.keysFile) ? JSON.parse(fs.readFileSync(config.keysFile, 'utf8')) : {};
  const stop = keys.service ? startKeeper(keys.service as Hex, config.keeperSeconds, (m) => console.log(new Date().toISOString(), m)) : () => {};
  await app.listen({ port: config.port, host: config.host });
  console.log(`股东门户 http://${config.host}:${config.port}/portal/\n管理后台 http://${config.host}:${config.port}/admin/`);
  const bye = async () => { stop(); await app.close(); await closeDb(); process.exit(0); };
  process.on('SIGINT', bye); process.on('SIGTERM', bye);
}
