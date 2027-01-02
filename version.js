export const APP_VERSION = '0.2.3';

/**
 * 比較兩個語意化版本字串（例："0.2.3" vs "0.2.2"）
 * 回傳 >0 代表 a 較新，0 代表相同，<0 代表 a 較舊
 */
export function compareVersions(a, b) {
  const pa = String(a || '')
    .replace(/^v/i, '')
    .split('.')
    .map((n) => parseInt(n, 10) || 0);
  const pb = String(b || '')
    .replace(/^v/i, '')
    .split('.')
    .map((n) => parseInt(n, 10) || 0);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i += 1) {
    const diff = (pa[i] || 0) - (pb[i] || 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

/**
 * 向伺服器請求 version.json（強制繞過瀏覽器快取），檢查是否有較新版本
 */
export async function checkForRemoteUpdate(fetchFn = globalThis.fetch, nowMs = Date.now()) {
  if (typeof fetchFn !== 'function') {
    return { ok: false, hasUpdate: false, currentVersion: APP_VERSION };
  }
  try {
    const res = await fetchFn(`./version.json?t=${nowMs}`, { cache: 'no-store' });
    if (!res.ok) {
      return { ok: false, hasUpdate: false, currentVersion: APP_VERSION };
    }
    const data = await res.json();
    const remoteVersion = typeof data?.version === 'string' ? data.version.trim() : '';
    if (!remoteVersion) {
      return { ok: false, hasUpdate: false, currentVersion: APP_VERSION };
    }
    const hasUpdate = compareVersions(remoteVersion, APP_VERSION) > 0;
    return {
      ok: true,
      hasUpdate,
      currentVersion: APP_VERSION,
      remoteVersion,
      notes: typeof data?.notes === 'string' ? data.notes : '',
    };
  } catch {
    return { ok: false, hasUpdate: false, currentVersion: APP_VERSION };
  }
}

/**
 * 組合帶新版本參數的強制重載網址（保留原有路徑與 hash，不影響 localStorage 存檔）
 */
export function buildCacheBustedUrl(currentHref, targetVersion, nowMs = Date.now()) {
  const url = new URL(currentHref);
  if (targetVersion) url.searchParams.set('v', String(targetVersion));
  url.searchParams.set('t', String(nowMs));
  return url.toString();
}
