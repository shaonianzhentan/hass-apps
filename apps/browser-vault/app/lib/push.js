import * as store from './store.js';
import { normalizeDomain } from './cookies.js';

const CORE_API = process.env.CORE_API || 'http://supervisor/core/api';

/** 登记的 hook 关心哪些域名；没声明就全收（兼容老版本登记） */
function hookWants(entry, domain) {
  const list = Array.isArray(entry.domains) ? entry.domains : [];
  if (!list.length) return true;
  const target = normalizeDomain(domain);
  if (!target) return false;
  return list.some((item) => {
    const known = normalizeDomain(item);
    if (!known) return false;
    return target === known || target.endsWith(`.${known}`) || known.endsWith(`.${target}`);
  });
}

/** 把登录态推给各集成注册的 webhook；失败只记日志，不影响本地快照 */
export async function pushPayload(payload, logger = () => {}) {
  const { entries } = store.hooks();
  const targets = entries.filter((entry) => hookWants(entry, payload.domain));
  if (!targets.length) return { ok: true, sent: 0, skipped: 'no hooks' };

  const token = process.env.SUPERVISOR_TOKEN || '';
  let sent = 0;
  const failed = [];

  for (const entry of targets) {
    try {
      const response = await fetch(`${CORE_API}/webhook/${entry.id}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(token ? { authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(5000),
      });
      if (response.ok) sent += 1;
      else failed.push(`${entry.id.slice(0, 8)}: HTTP ${response.status}`);
    } catch (err) {
      failed.push(`${entry.id.slice(0, 8)}: ${err.message}`);
    }
  }

  if (failed.length) logger(`[push] 部分推送失败 ${failed.join(' / ')}`);
  return { ok: failed.length === 0, sent, failed };
}
