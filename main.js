import { loadGameDataBrowser } from './data/dataLoader.js';
import { createStore } from './state/store.js';
import { mountApp } from './ui/renderApp.js';
import { STORAGE_KEY } from './state/saveManager.js';
import { APP_VERSION, checkForRemoteUpdate } from './version.js';

const TICK_INTERVAL_MS = 100;
const AUTO_SAVE_INTERVAL_MS = 15000;
const UPDATE_CHECK_INTERVAL_MS = 180000;

async function bootstrap() {
  const rootEl = document.getElementById('app');
  try {
    const gameData = await loadGameDataBrowser('./data', APP_VERSION);
    const store = createStore(gameData);
    mountApp(rootEl, store);

    let lastTickAt = Date.now();
    let autoSaveAccMs = 0;

    setInterval(() => {
      const now = Date.now();
      const dtMs = Math.max(0, now - lastTickAt);
      lastTickAt = now;

      if (dtMs > 60 * 1000) {
        // 背景分頁／睡眠醒來：整段時間走離線結算，不要截斷後又覆寫 lastSavedAt 吃掉進度
        store.catchUp(dtMs);
        autoSaveAccMs = 0;
      } else if (dtMs > 0) {
        store.tick(dtMs);
        autoSaveAccMs += dtMs;
        if (autoSaveAccMs >= AUTO_SAVE_INTERVAL_MS) {
          autoSaveAccMs = 0;
          store.saveNow(true);
        }
      }
    }, TICK_INTERVAL_MS);

    let lastUpdateCheckAt = 0;
    const runSilentUpdateCheck = async () => {
      const now = Date.now();
      if (now - lastUpdateCheckAt < 15000) return;
      lastUpdateCheckAt = now;
      const res = await checkForRemoteUpdate();
      if (res.ok && res.hasUpdate) {
        store.setAvailableUpdate({ version: res.remoteVersion, notes: res.notes });
      }
    };

    setTimeout(runSilentUpdateCheck, 3000);
    setInterval(runSilentUpdateCheck, UPDATE_CHECK_INTERVAL_MS);

    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') {
        store.saveNow(true);
      } else if (document.visibilityState === 'visible') {
        runSilentUpdateCheck();
      }
    });

    window.addEventListener('storage', (e) => {
      if (e.key === STORAGE_KEY) store.reloadFromStorage();
    });

    window.addEventListener('beforeunload', () => {
      store.saveNow(true);
    });
  } catch (err) {
    rootEl.innerHTML = `
      <div style="max-width:560px;margin:48px auto;padding:20px;background:#192429;border:1px solid #e05a5a;border-radius:10px;color:#e6f0f2;font-family:sans-serif;">
        <h2 style="margin-top:0;color:#ff8080;">無法啟動《層界拾荒錄》</h2>
        <p>${String(err?.message || err).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))}</p>
        <p style="color:#8fa3ab;font-size:0.9rem;">
          提醒：瀏覽器安全原則不允許直接以 <code>file://</code> 協議載入 ES Modules 與 JSON。請在專案資料夾內啟動本地伺服器（例如執行 <code>start.bat</code>、<code>python -m http.server 8080</code> 或 <code>npx serve</code>）後再開啟瀏覽器。
        </p>
      </div>
    `;
  }
}

bootstrap();
