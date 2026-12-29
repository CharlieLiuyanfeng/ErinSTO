// 登记硬件钱包的独立网页。不需要数据库、区块链和密钥，正式部署合约之前就能运行。
import fs from 'node:fs';
import path from 'node:path';
import Fastify from 'fastify';
import fstatic from '@fastify/static';
import { ROOT } from '../server/config.ts';
import { enrollRoutes } from '../server/enroll.ts';
import { AppError } from '../server/errors.ts';

const chainId = Number(process.env.CHAIN_ID ?? 20260), port = Number(process.env.PORT ?? 4600), host = process.env.HOST ?? '127.0.0.1', dist = path.join(ROOT, 'dist');
if (!Number.isSafeInteger(chainId) || chainId <= 0) throw new Error('CHAIN_ID 无效');
if (!fs.existsSync(path.join(dist, 'wallet/index.html'))) throw new Error('请先运行 npm run build');
const app = Fastify({ logger: { level: 'warn' }, bodyLimit: 1024 * 1024 });
app.addHook('onSend', async (_req, reply) => {
  reply.header('x-content-type-options', 'nosniff').header('x-frame-options', 'DENY').header('referrer-policy', 'no-referrer')
    .header('content-security-policy', "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
});
app.setErrorHandler((e, _req, reply) => { const x = e instanceof AppError ? e : null; if (!x) console.error(e); void reply.status(x?.status ?? 500).send({ error: x?.message ?? '系统内部错误，请稍后重试', code: x?.code ?? 'INTERNAL' }); });
enrollRoutes(app, chainId);
app.get('/api/health', async () => ({ ok: true }));
await app.register(fstatic, { root: dist, serve: false });
app.get('/wallet/', (_r, reply) => reply.sendFile('wallet/index.html'));
app.get('/assets/:file', (req: any, reply) => reply.sendFile(`assets/${path.basename(req.params.file)}`));
app.get('/', (_r, reply) => reply.redirect('/wallet/'));
await app.listen({ port, host });
console.log(`登记硬件钱包 http://${host}:${port}/wallet/ ，链编号 ${chainId}`);
for (const s of ['SIGINT', 'SIGTERM'] as const) process.on(s, () => void app.close().then(() => process.exit(0)));
