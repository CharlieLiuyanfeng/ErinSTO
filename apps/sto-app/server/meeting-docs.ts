/** 股东会通知、会议记录和决议文件。生成后不再改动，哈希与链上对应 */
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
export const group = (v: bigint) => v.toString().replace(/\B(?=(\d{3})+$)/g, ',');
export const yuan = (v: bigint) => `${group(v / 100n)}.${String(v % 100n).padStart(2, '0')}`;
/** 文件内容固定写北京时间，不随服务器时区变化 */
export const stamp = (ts: number) => `${new Date(ts * 1000 + 8 * 3600_000).toISOString().slice(0, 19).replace('T', ' ')}（北京时间）`;
export const table = (head: string[], rows: string[][]) => `<h2>各股东投票情况</h2><table><thead><tr>${head.map((h) => `<th>${esc(h)}</th>`).join('')}</tr></thead><tbody>${rows.map((r) => `<tr>${r.map((c) => `<td>${esc(c)}</td>`).join('')}</tr>`).join('')}</tbody></table>`;
export const page = (title: string, facts: [string, string][], sections: { title: string; lines: string[] }[], tail = '') => `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>${esc(title)}</title>
<style>body{max-width:820px;margin:40px auto;padding:0 20px;font:15px/1.7 system-ui,"PingFang SC","Microsoft YaHei",sans-serif;color:#1d2329;overflow-wrap:anywhere}h1{font-size:24px}h2{font-size:18px;margin:28px 0 8px}p{margin:4px 0;white-space:pre-wrap}table{border-collapse:collapse;width:100%}td,th{border:1px solid #c5ccd3;padding:6px 10px;text-align:left;vertical-align:top}</style></head>
<body><h1>${esc(title)}</h1><table><tbody>${facts.map(([k, v]) => `<tr><th>${esc(k)}</th><td>${esc(v)}</td></tr>`).join('')}</tbody></table>
${sections.map((s) => `<h2>${esc(s.title)}</h2>${s.lines.map((l) => `<p>${esc(l)}</p>`).join('')}`).join('\n')}
${tail}</body></html>
`;
