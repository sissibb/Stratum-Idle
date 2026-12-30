import {
  startSkillAction,
  stopAction,
  tickSkillAction,
  equipItem,
  unequipSlot,
  sellItem,
  derivePlayerStats,
} from '../engine/actionRunner.js';
import { startCombat, tickCombat } from '../engine/combatEngine.js';
import { calculateOfflineProgress } from '../engine/offlineCalc.js';
import {
  createInitialSaveState,
  exportSaveBase64,
  importSaveBase64,
  saveToLocalStorage,
  loadFromLocalStorage,
  clearLocalStorage,
  backupToLocalStorage,
  pruneUnknownItems,
} from './saveManager.js';

/**
 * 單一資料來源（Single Source of Truth）
 */
export function createStore(gameData, { storage = globalThis.localStorage, nowFn = () => Date.now() } = {}) {
  const listeners = new Set();
  const combatLogs = [];
  const notifications = [];

  const loaded = loadFromLocalStorage(storage, nowFn());
  let state = pruneUnknownItems(loaded || createInitialSaveState(nowFn()), gameData);

  let offlineSummary = null;
  if (loaded) {
    const summary = calculateOfflineProgress(state, nowFn(), gameData);
    if (summary.clockRollback || summary.effectiveMs >= 5000) {
      offlineSummary = summary;
    }
    saveToLocalStorage(state, storage, nowFn());
  }

  let uiState = {
    activeTab: 'mining',
    inventoryFilter: 'all',
    showOfflineModal: Boolean(offlineSummary),
    showSaveModal: false,
  };

  function notify() {
    for (const listener of listeners) {
      listener(getSnapshot());
    }
  }

  function pushNotification(text, tone = 'info') {
    notifications.unshift({ id: `${nowFn()}_${Math.random()}`, text, tone, time: nowFn() });
    if (notifications.length > 6) notifications.length = 6;
  }

  function pushCombatLog(lines) {
    for (const line of lines) {
      combatLogs.unshift(line);
    }
    if (combatLogs.length > 25) combatLogs.length = 25;
  }

  function getSnapshot() {
    return {
      state,
      gameData,
      derivedStats: derivePlayerStats(state, gameData),
      uiState,
      offlineSummary,
      combatLogs,
      notifications,
    };
  }

  return {
    subscribe(listener) {
      listeners.add(listener);
      listener(getSnapshot());
      return () => listeners.delete(listener);
    },

    getState() {
      return state;
    },

    getSnapshot,

    setTab(tab) {
      uiState = { ...uiState, activeTab: tab };
      notify();
    },

    setInventoryFilter(filter) {
      uiState = { ...uiState, inventoryFilter: filter };
      notify();
    },

    closeOfflineModal() {
      uiState = { ...uiState, showOfflineModal: false };
      notify();
    },

    setSaveModal(open) {
      uiState = { ...uiState, showSaveModal: open };
      notify();
    },

    startSkill(skillId, recipeId) {
      const res = startSkillAction(state, skillId, recipeId, gameData);
      if (!res.ok) {
        const msgMap = {
          level_too_low: '技能等級不足，無法開始此配方。',
          layer_locked: '尚未解鎖對應層界。',
          insufficient_inputs: '原料不足，無法開始加工。',
          inventory_full: '倉庫空間已滿，請先清理或穿戴裝備。',
        };
        pushNotification(msgMap[res.reason] || '無法開始此動作。', 'warn');
      }
      notify();
      return res;
    },

    startCombat(monsterId) {
      const res = startCombat(state, monsterId, gameData);
      if (!res.ok) {
        pushNotification('尚未解鎖此層界或目標無效。', 'warn');
      } else {
        const mon = gameData.monsters[monsterId];
        pushCombatLog([`進入戰鬥：遭遇 ${mon.name}！`]);
      }
      notify();
      return res;
    },

    stopAction() {
      stopAction(state);
      notify();
    },

    equip(uid) {
      const res = equipItem(state, uid, gameData);
      if (!res.ok) pushNotification('無法穿戴該裝備。', 'warn');
      notify();
      return res;
    },

    unequip(slot) {
      const res = unequipSlot(state, slot, gameData);
      if (!res.ok && res.reason === 'inventory_full') {
        pushNotification('倉庫已滿，無法卸下裝備。', 'warn');
      }
      notify();
      return res;
    },

    setFoodSlot(itemId) {
      if (itemId && !gameData.items[itemId]?.consumable) return;
      state.player.foodSlot.itemId = itemId || null;
      notify();
    },

    setAutoEatThreshold(ratio) {
      const clamped = Math.max(0.1, Math.min(0.9, Number(ratio)));
      state.player.foodSlot.autoEatThreshold = Number(clamped.toFixed(2));
      notify();
    },

    toggleAutoRetreat(enabled) {
      state.settings.autoRetreatOnLowFood = Boolean(enabled);
      notify();
    },

    restAtCamp() {
      if (state.activeAction.type === 'combat') {
        pushNotification('戰鬥中無法在營地休息，請先停止戰鬥。', 'warn');
        notify();
        return;
      }
      const derived = derivePlayerStats(state, gameData);
      state.player.hp = derived.maxHp;
      pushNotification('在營地休整完畢，生命值已完全回復。', 'success');
      notify();
    },

    sell(args) {
      const res = sellItem(state, args, gameData);
      if (res.ok && res.goldGained > 0) {
        pushNotification(`售出獲得 ${res.goldGained} 金幣。`, 'success');
      }
      notify();
      return res;
    },

    tick(dtMs) {
      if (dtMs <= 0) return;
      state.meta.totalPlayTimeMs = (state.meta.totalPlayTimeMs || 0) + Math.floor(dtMs);

      if (state.activeAction.type === 'skill') {
        const res = tickSkillAction(state, dtMs, gameData);
        if (res.levelsGained > 0) {
          pushNotification(`技能等級提升！`, 'success');
        }
        if (res.stoppedReason === 'insufficient_inputs') {
          pushNotification('原料已耗盡，自動停止加工。', 'warn');
        } else if (res.stoppedReason === 'inventory_full') {
          pushNotification('倉庫已滿，自動停止動作。', 'warn');
        }
      } else if (state.activeAction.type === 'combat') {
        const res = tickCombat(state, dtMs, gameData);
        if (res.events.length > 0) {
          pushCombatLog(res.events.slice(-4));
        }
        if (res.bossFirstDefeated) {
          pushNotification('🎉 首次擊敗守門首領「苔甲巨蟹」！', 'success');
        }
        for (const layerId of res.unlockedLayers) {
          const layer = gameData.layers[layerId];
          pushNotification(`🔓 已解鎖新層界標記：第 ${layer.order} 層「${layer.name}」！`, 'success');
        }
        if (res.playerDied) {
          pushNotification('生命耗盡，已緊急撤回營地休整。', 'danger');
        } else if (res.retreated) {
          pushNotification('口糧耗盡且生命低於安全線，已自動撤退。', 'warn');
        }
      } else {
        const derived = derivePlayerStats(state, gameData);
        if (state.player.hp < derived.maxHp) {
          const regen = (derived.maxHp * 0.02 * dtMs) / 1000;
          state.player.hp = Math.min(derived.maxHp, state.player.hp + regen);
        }
      }

      notify();
    },

    // 分頁背景／電腦睡眠醒來後，用離線結算補齊整段時間，避免只補一小段就覆寫 lastSavedAt
    catchUp(elapsedMs) {
      if (!(elapsedMs > 0)) return null;
      const now = nowFn();
      state.meta.lastSavedAt = now - Math.floor(elapsedMs);
      const summary = calculateOfflineProgress(state, now, gameData);
      if (summary.clockRollback || summary.effectiveMs >= 5000) {
        offlineSummary = summary;
        uiState = { ...uiState, showOfflineModal: true };
      }
      saveToLocalStorage(state, storage, now);
      notify();
      return summary;
    },

    // 另一個分頁存檔後同步過來，避免多分頁互覆進度
    reloadFromStorage() {
      const fresh = loadFromLocalStorage(storage, nowFn());
      if (!fresh) return false;
      state = pruneUnknownItems(fresh, gameData);
      notify();
      return true;
    },

    saveNow(silent = false) {
      saveToLocalStorage(state, storage, nowFn());
      if (!silent) {
        pushNotification('已儲存遊戲進度。', 'success');
        notify();
      }
    },

    exportBase64() {
      state.meta.lastSavedAt = nowFn();
      return exportSaveBase64(state);
    },

    importBase64(b64) {
      const imported = pruneUnknownItems(importSaveBase64(b64, nowFn()), gameData);
      backupToLocalStorage(state, storage);
      state = imported;
      offlineSummary = null;
      combatLogs.length = 0;
      saveToLocalStorage(state, storage, nowFn());
      pushNotification('成功匯入 Base64 存檔！', 'success');
      uiState = { ...uiState, showSaveModal: false };
      notify();
    },

    resetGame() {
      backupToLocalStorage(state, storage);
      clearLocalStorage(storage);
      state = createInitialSaveState(nowFn());
      offlineSummary = null;
      combatLogs.length = 0;
      saveToLocalStorage(state, storage, nowFn());
      pushNotification('已重置為全新存檔。', 'info');
      uiState = { ...uiState, activeTab: 'mining', showSaveModal: false, showOfflineModal: false };
      notify();
    },
  };
}
