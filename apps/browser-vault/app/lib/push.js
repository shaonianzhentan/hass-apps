import * as store from './store.js';

const CORE_API = process.env.CORE_API || 'http://supervisor/core/api';

/** 把登录态推给各集成注册的 webhook；失败只记日志，不影响本地快照 */
export async function pushPayload(payload, logger = () => {}) {
  const { ids } = store.hooks();
  if (!ids.length) return { ok: true, sent: 0, skipped: 'no hooks' };

  const token = process.env.SUPERVISOR_TOKEN || '';
  let sent = 0;
  const failed = [];

  for (const id of ids) {
    try {
      const response = await fetch(`${CORE_API}/webhook/${id}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(token ? { authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(5000),
      });
      if (response.ok) sent += 1;
      else failed.push(`${id}: HTTP ${response.status}`);
    } catch (err) {
      failed.push(`${id}: ${err.message}`);
    }
  }

  if (failed.length) logger(`[push] 部分推送失败 ${failed.join(' / ')}`);
  return { ok: failed.length === 0, sent, failed };
}
