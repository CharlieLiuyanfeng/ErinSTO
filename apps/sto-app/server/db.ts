import path from 'node:path';
import fs from 'node:fs';
import { config } from './config.ts';

export type Row = Record<string, any>;
export interface Q { query(sql: string, params?: unknown[]): Promise<Row[]> }
interface Db extends Q { tx<T>(fn: (q: Q) => Promise<T>): Promise<T>; close(): Promise<void> }

let db: Db;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (k text PRIMARY KEY, v text NOT NULL);
CREATE TABLE IF NOT EXISTS users (
  id serial PRIMARY KEY, username text UNIQUE NOT NULL, pw_hash text NOT NULL, pin_hash text NOT NULL,
  role text NOT NULL, display_name text NOT NULL, disabled boolean NOT NULL DEFAULT false,
  failures int NOT NULL DEFAULT 0, locked_until timestamptz, created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS sessions (token_hash text PRIMARY KEY, user_id int NOT NULL REFERENCES users(id), expires_at timestamptz NOT NULL);
-- 股东登录的连续失败次数,决定是否要图形验证码。按用户名的哈希记,不存在的用户名也记,以免泄露哪些账户存在
CREATE TABLE IF NOT EXISTS login_failures (name_hash text PRIMARY KEY, n int NOT NULL, updated_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS wallets (
  address text PRIMARY KEY, user_id int NOT NULL REFERENCES users(id), key_enc text NOT NULL,
  active boolean NOT NULL DEFAULT false, created_at timestamptz NOT NULL DEFAULT now());
CREATE UNIQUE INDEX IF NOT EXISTS one_active_wallet ON wallets(user_id) WHERE active;
-- 自持密钥的钱包没有 key_enc，只记硬件钱包上的派生路径和指纹；两者必有其一
ALTER TABLE wallets ALTER COLUMN key_enc DROP NOT NULL;
ALTER TABLE wallets ADD COLUMN IF NOT EXISTS path text;
ALTER TABLE wallets ADD COLUMN IF NOT EXISTS xfp text;
-- 等待硬件钱包签名的内容。tx 是待签交易，签名回来后按原样发送
CREATE TABLE IF NOT EXISTS sign_requests (
  id text PRIMARY KEY, user_id int NOT NULL REFERENCES users(id), digest text NOT NULL, tx text, created_at timestamptz NOT NULL DEFAULT now());
-- 准入档案。姓名、证件号等为密文;链上只有 kyc_hash 和 investor_id
CREATE TABLE IF NOT EXISTS investors (
  id serial PRIMARY KEY, user_id int UNIQUE NOT NULL REFERENCES users(id), member_no text UNIQUE,
  investor_id text UNIQUE, kind text NOT NULL, pii_enc text NOT NULL, salt text NOT NULL, kyc_hash text NOT NULL,
  kyc_expiry bigint NOT NULL DEFAULT 0, status text NOT NULL, reason text, decided_by int REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(), decided_at timestamptz);
CREATE TABLE IF NOT EXISTS documents (
  hash text PRIMARY KEY, name text NOT NULL, mime text NOT NULL, content bytea NOT NULL, visibility text NOT NULL DEFAULT 'staff',
  uploaded_by int REFERENCES users(id), created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS nav_reports (
  id serial PRIMARY KEY, period text NOT NULL, report_hash text NOT NULL REFERENCES documents(hash), cutoff_at bigint NOT NULL,
  effective_at bigint NOT NULL, nav_total text NOT NULL, included jsonb NOT NULL DEFAULT '[]', status text NOT NULL,
  auditor_sig text, signed_by int REFERENCES users(id), nav_id text, submitted_by int REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS deposits (
  id serial PRIMARY KEY, investor_ref int REFERENCES investors(id), account text NOT NULL, amount text NOT NULL, payer_enc text NOT NULL,
  bank_ref_enc text NOT NULL, bank_ref text, status text NOT NULL, note text, treasurer_id int REFERENCES users(id),
  reviewer_id int REFERENCES users(id), created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now());
-- 流水号由银行给定:被驳回的记录不再占用它,更正后可以重新录入。第一版建的是全表唯一约束,这里一并换掉
ALTER TABLE deposits DROP CONSTRAINT IF EXISTS deposits_bank_ref_key;
CREATE UNIQUE INDEX IF NOT EXISTS one_live_bank_ref ON deposits(bank_ref) WHERE status <> 'rejected';
CREATE TABLE IF NOT EXISTS withdrawals (
  request_id text PRIMARY KEY, bank_ref_enc text, bank_ref text, paid_by int REFERENCES users(id), paid_at timestamptz, note text);
CREATE TABLE IF NOT EXISTS gov_proposals (
  id serial PRIMARY KEY, kind text NOT NULL, title text NOT NULL, detail jsonb NOT NULL, target text NOT NULL, data text NOT NULL,
  evidence_hash text, status text NOT NULL DEFAULT 'open', tx_hash text, error text, created_by int REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(), closed_at timestamptz);
CREATE TABLE IF NOT EXISTS gov_signatures (
  proposal_id int NOT NULL REFERENCES gov_proposals(id), user_id int NOT NULL REFERENCES users(id), signer text NOT NULL,
  nonce text NOT NULL, signature text NOT NULL, created_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (proposal_id, signer, nonce));
CREATE TABLE IF NOT EXISTS wallet_requests (
  id serial PRIMARY KEY, user_id int NOT NULL REFERENCES users(id), old_wallet text NOT NULL, new_wallet text NOT NULL, reason text NOT NULL,
  status text NOT NULL, case_id text, created_at timestamptz NOT NULL DEFAULT now());
-- 增资、回购、减资。offered 是邀请的数量,shares 是本人确认的数量;consent 是本人签名
CREATE TABLE IF NOT EXISTS corporate_actions (
  id serial PRIMARY KEY, kind text NOT NULL, name text NOT NULL, price text NOT NULL, shares text NOT NULL, closes_at bigint NOT NULL DEFAULT 0,
  resolution_hash text NOT NULL REFERENCES documents(hash), status text NOT NULL, proposal_id int REFERENCES gov_proposals(id),
  tx_hash text, executed_at bigint, created_by int REFERENCES users(id), created_at timestamptz NOT NULL DEFAULT now());
-- 减资公示期(秒)。closes_at 对减资是公示截止时间。旧版发起的减资两项都是 0
ALTER TABLE corporate_actions ADD COLUMN IF NOT EXISTS notice_seconds bigint NOT NULL DEFAULT 0;
-- 所依据的股东会决议编号(链上),resolution_hash 是对应的决议文件。有股东会功能之前的记录为空
ALTER TABLE corporate_actions ADD COLUMN IF NOT EXISTS resolution_id text;
CREATE UNIQUE INDEX IF NOT EXISTS one_live_resolution ON corporate_actions(resolution_id) WHERE status <> 'cancelled';
-- 股东会。票数和结果都以合约为准,这里只存文字和文件。chain_id 是合约里的会议编号
CREATE TABLE IF NOT EXISTS meetings (
  id serial PRIMARY KEY, chain_id int UNIQUE, title text NOT NULL, notice_hash text UNIQUE NOT NULL REFERENCES documents(hash), minutes_hash text REFERENCES documents(hash),
  status text NOT NULL, proposal_id int REFERENCES gov_proposals(id), created_by int NOT NULL REFERENCES users(id), created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS meeting_motions (
  meeting_id int NOT NULL REFERENCES meetings(id), idx int NOT NULL, matter text NOT NULL, title text NOT NULL, body text NOT NULL,
  evidence_hash text REFERENCES documents(hash), terms jsonb NOT NULL, decision_hash text REFERENCES documents(hash), PRIMARY KEY (meeting_id, idx));
-- 股东第一次打开会议通知的时间
CREATE TABLE IF NOT EXISTS meeting_views (
  meeting_id int NOT NULL REFERENCES meetings(id), investor_ref int NOT NULL REFERENCES investors(id), viewed_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (meeting_id, investor_ref));
CREATE TABLE IF NOT EXISTS corporate_items (
  action_id int NOT NULL REFERENCES corporate_actions(id), investor_ref int NOT NULL REFERENCES investors(id), offered text NOT NULL, shares text,
  status text NOT NULL, wallet text, consent text, responded_at timestamptz, PRIMARY KEY (action_id, investor_ref));
-- 初始股东名册，只在系统启用前可以修改。资料为密文；激活码只存哈希。user_id 在本人激活后写入
CREATE TABLE IF NOT EXISTS init_roster (
  id serial PRIMARY KEY, seq int NOT NULL, kind text NOT NULL, pii_enc text NOT NULL, shares text NOT NULL,
  user_id int UNIQUE REFERENCES users(id), code_hash text UNIQUE, code_expires_at timestamptz, code_tries int NOT NULL DEFAULT 0);
-- 董事对启用系统的签名。message 写明所核对的内容，净值等有变化时须重新签署
CREATE TABLE IF NOT EXISTS launch_signatures (
  signer text NOT NULL, message text NOT NULL, user_id int NOT NULL REFERENCES users(id), signature text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (signer, message));
-- 附件可能含股东资料，新上传的都加密保存；以前上传的保持原样
ALTER TABLE documents ADD COLUMN IF NOT EXISTS sealed boolean NOT NULL DEFAULT false;
-- temp_until 非空:当前是一次性密码,到期作废;登录后必须先设自己的密码。totp 是双重验证的密钥(密文),totp_step 防止同一验证码用两次
ALTER TABLE users ADD COLUMN IF NOT EXISTS temp_until timestamptz;
-- 只重置登录密码时为 true：首次登录不改交易密码
ALTER TABLE users ADD COLUMN IF NOT EXISTS temp_keep_pin boolean NOT NULL DEFAULT false;
ALTER TABLE users ADD COLUMN IF NOT EXISTS totp_enc text;
ALTER TABLE users ADD COLUMN IF NOT EXISTS totp_new_enc text;
ALTER TABLE users ADD COLUMN IF NOT EXISTS totp_step bigint NOT NULL DEFAULT 0;
-- 股东忘记密码的重置申请。note 是合规官核实身份的方式，可能含个人信息，存密文
CREATE TABLE IF NOT EXISTS login_resets (
  id serial PRIMARY KEY, user_id int NOT NULL REFERENCES users(id), kind text NOT NULL, note_enc text NOT NULL, status text NOT NULL, reason text,
  requested_by int NOT NULL REFERENCES users(id), reviewed_by int REFERENCES users(id), created_at timestamptz NOT NULL DEFAULT now(),
  reviewed_at timestamptz, done_at timestamptz, expires_at timestamptz NOT NULL);
CREATE UNIQUE INDEX IF NOT EXISTS one_live_reset ON login_resets(user_id, kind) WHERE status IN ('pending','approved');
-- 证件扫描件，内容为密文。不进 documents 表，因为那里的附件其他岗位也能看
CREATE TABLE IF NOT EXISTS kyc_files (
  id serial PRIMARY KEY, investor_ref int NOT NULL REFERENCES investors(id), kind text NOT NULL, mime text NOT NULL, size int NOT NULL,
  content bytea NOT NULL, uploaded_by int NOT NULL REFERENCES users(id), created_at timestamptz NOT NULL DEFAULT now());
CREATE INDEX IF NOT EXISTS kyc_files_investor ON kyc_files(investor_ref);
-- 股东的收款银行账号，开户行和账号为密文。同一人最多一个待核对、一个已核对；旧的保留备查
CREATE TABLE IF NOT EXISTS bank_accounts (
  id serial PRIMARY KEY, investor_ref int NOT NULL REFERENCES investors(id), account_enc text NOT NULL, status text NOT NULL, reason text,
  decided_by int REFERENCES users(id), created_at timestamptz NOT NULL DEFAULT now(), decided_at timestamptz);
CREATE UNIQUE INDEX IF NOT EXISTS one_live_bank_account ON bank_accounts(investor_ref, status) WHERE status IN ('pending','confirmed');
-- 登记付款时用的是哪个收款账号
ALTER TABLE withdrawals ADD COLUMN IF NOT EXISTS bank_account_id int REFERENCES bank_accounts(id);
CREATE TABLE IF NOT EXISTS tx_log (
  id serial PRIMARY KEY, user_id int REFERENCES users(id), idem_key text, contract text NOT NULL, fn text NOT NULL, args jsonb NOT NULL,
  status text NOT NULL, tx_hash text, error text, created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS idempotency (user_id int NOT NULL, key text NOT NULL, status int, body text, created_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (user_id, key));
CREATE TABLE IF NOT EXISTS events (
  block bigint NOT NULL, log_index int NOT NULL, ts bigint NOT NULL, tx_hash text NOT NULL, contract text NOT NULL, name text NOT NULL,
  args jsonb NOT NULL, PRIMARY KEY (block, log_index));
CREATE INDEX IF NOT EXISTS events_name ON events(contract, name);
CREATE TABLE IF NOT EXISTS audit (
  id serial PRIMARY KEY, user_id int REFERENCES users(id), action text NOT NULL, detail jsonb NOT NULL DEFAULT '{}', created_at timestamptz NOT NULL DEFAULT now());
`;

export async function openDb(): Promise<void> {
  if (config.databaseUrl) {
    const { default: pg } = await import('pg');
    const pool = new pg.Pool({ connectionString: config.databaseUrl, max: 8 });
    db = {
      query: async (s, p) => (await pool.query(s, p as any[])).rows,
      tx: async (fn) => {
        const c = await pool.connect();
        try { await c.query('BEGIN'); const r = await fn({ query: async (s, p) => (await c.query(s, p as any[])).rows }); await c.query('COMMIT'); return r; }
        catch (e) { await c.query('ROLLBACK'); throw e; } finally { c.release(); }
      },
      close: () => pool.end(),
    };
    await pool.query(SCHEMA);
  } else {
    const { PGlite } = await import('@electric-sql/pglite');
    const dir = path.join(config.dataDir, 'pg');
    fs.mkdirSync(dir, { recursive: true });
    const lite = await PGlite.create(dir);
    db = {
      query: async (s, p) => (await lite.query(s, p as any[])).rows as Row[],
      tx: (fn) => lite.transaction((t) => fn({ query: async (s, p) => (await t.query(s, p as any[])).rows as Row[] })) as Promise<any>,
      close: () => lite.close(),
    };
    await lite.exec(SCHEMA);
  }
}
export const q = (sql: string, params?: unknown[]) => db.query(sql, params);
export const one = async (sql: string, params?: unknown[]): Promise<Row | undefined> => (await db.query(sql, params))[0];
export const tx = <T>(fn: (q: Q) => Promise<T>) => db.tx(fn);
export const closeDb = () => db.close();
export const getMeta = async (k: string) => (await one('SELECT v FROM meta WHERE k=$1', [k]))?.v as string | undefined;
export const setMeta = (k: string, v: string) => q('INSERT INTO meta VALUES ($1,$2) ON CONFLICT (k) DO UPDATE SET v=$2', [k, v]);
export const audit = (userId: number | null, action: string, detail: Row = {}) =>
  q('INSERT INTO audit(user_id,action,detail) VALUES ($1,$2,$3)', [userId, action, JSON.stringify(detail)]);
