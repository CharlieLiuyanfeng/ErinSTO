// 种子脚本和联调测试共用:通过真实 HTTP 路由操作,不绕过权限检查。
import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';

export const PASSWORD = 'sto-demo-2026', PIN = '123456';
export class Refused extends Error { code: string; status: number; wallet?: any; constructor(m: string, c: string, s: number, wallet?: any) { super(m); this.code = c; this.status = s; this.wallet = wallet; } }
export class Client {
  app: FastifyInstance; name: string; cookie = '';
  /** 模拟硬件钱包：收到待签二维码，返回签名二维码。不设置时遇到签名要求会报错 */
  static device?: (ask: any) => Promise<string[]>;
  constructor(app: FastifyInstance, name: string) { this.app = app; this.name = name; }
  async req(method: 'GET' | 'POST', url: string, body?: object, key: string = randomUUID()): Promise<any> {
    const r = await this.app.inject({ method, url: '/api' + url, payload: body, headers: { cookie: this.cookie, 'idempotency-key': key } });
    const j = r.headers['content-type']?.toString().includes('json') ? r.json() : r.body;
    if (j.wallet && Client.device && !(body as any)?.walletSig) return this.req(method, url, { ...body, walletSig: { id: j.wallet.id, parts: await Client.device(j.wallet) } }, key);
    if (r.statusCode >= 400) throw new Refused(`${this.name} ${method} ${url}:${j.error ?? r.statusCode}`, j.code, r.statusCode, j.wallet);
    return Object.assign(j, {}) && { ...(Array.isArray(j) ? { list: j } : typeof j === 'object' ? j : { text: j }), $cookie: r.headers['set-cookie'] };
  }
  get = (u: string) => this.req('GET', u);
  post = (u: string, b: object = {}, key?: string) => this.req('POST', u, { pin: PIN, ...b }, key);
  async login(side?: string) { const r = await this.req('POST', '/login', { username: this.name, password: PASSWORD, side }); this.cookie = String(r.$cookie).split(';')[0]; return this; }
  doc = async (name: string, text: string) => (await this.post('/admin/documents', { name, mime: 'text/plain', content: Buffer.from(text).toString('base64') })).hash as string;
}
export const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
export async function until(what: string, f: () => Promise<boolean>, ms = 90_000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await f()) return; await wait(700); }
  throw new Error('等待超时:' + what);
}
