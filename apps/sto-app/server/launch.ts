import { getMeta, setMeta } from './db.ts';
import { fail } from './errors.ts';
import { read } from './chain.ts';

/**
 * 系统是否已启用。启用前只开放初始化需要的操作，启用后初始化接口永久关闭，没有重新打开的接口。
 */
const KEY = 'live';
let cached = false;
export const isLive = async (): Promise<boolean> => (cached ||= Boolean(await getMeta(KEY)));
export const needLive = async () => { if (!(await isLive())) fail('系统还在初始化，启用后才能进行这项操作', 'NOT_LIVE', 409); };
export const needSetup = async () => { if (await isLive()) fail('系统已启用，初始化流程已永久关闭', 'SETUP_CLOSED', 409); };

/** 增加初始化流程之前就在使用的环境：合约里已有股权，但没有初始化记录，直接视为已启用 */
export async function adoptExisting(): Promise<void> {
  if (await getMeta(KEY) || await getMeta('company')) return;
  if (await read<bigint>('ShareToken', 'totalSupply') > 0n) await setMeta(KEY, JSON.stringify({ existing: true }));
}
