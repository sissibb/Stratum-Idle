import {
  startSkillAction,
  stopAction,
  tickSkillAction,
  equipItem,
  unequipSlot,
  sellItem,
  expandInventoryCapacity,
  sellPlainEquipmentBatch,
  sellDuplicateEquipment,
  saveCurrentToLoadout,
  applyLoadout,
  renameLoadout,
  setLoadoutIncludeConsumables,
  clearLoadout,
  derivePlayerStats,
  setPotionSlot,
  setAmmoSlot,
  spendMasteryPoolOnRecipe,
  addQueueItem,
  updateQueueItem,
  removeQueueItem,
  moveQueueItem,
  setQueueLoop,
  clearQueue,
  startQueue,
} from '../engine/actionRunner.js';
import { startCombat, tickCombat } from '../engine/combatEngine.js';
import {
  craftOrUpgradeGolem,
  startGolemSkillAction,
  stopGolemAction,
  addGolemQueueItem,
  updateGolemQueueItem,
  removeGolemQueueItem,
  moveGolemQueueItem,
  setGolemQueueLoop,
  clearGolemQueue,
  startGolemQueue,
  tickGolem,
} from '../engine/golemEngine.js';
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

const SKILL_NAMES = {
  mining: '地質勘探',
  foraging: '生態採集',
  smithing: '精煉鍛造',
  cooking: '營地烹飪',
  alchemy: '秘藥鍊金',
  combat: '深淵探索',
};

const SKIP_REASON_TEXT = {
  level_too_low: '等級不足',
  layer_locked: '層界未解鎖',
  insufficient_inputs: '原料不足',
  inventory_full: '倉庫已滿',
  invalid_recipe: '配方無效',
};

/**
 * 單一資料來源（Single Source of Truth）
 */
export function createStore(gameData, { storage = globalThis.localStorage, nowFn = () => Date.now() } = {}) {
  const listeners = new Set();
  const effectListeners = new Set();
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
    skillLayerTabs: {},
    combatLayerTab: null,
    queueViewTarget: 'player',
    inventorySubTab: 'equipment',
    inventoryFilter: 'all',
    inventoryTierFilter: 'all',
    equipPickerSlot: null,
    masteryModalSkillId: null,
    masterySafeLock: true,
    availableUpdate: null,
    showOfflineModal: Boolean(offlineSummary),
    showSaveModal: false,
  };

  function notify() {
    const snap = getSnapshot();
    for (const listener of listeners) {
      listener(snap);
    }
  }

  function emitEffect(effect) {
    for (const listener of effectListeners) {
      listener(effect);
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

  function formatQueueLabel(recipeId, mode, targetCount) {
    const name = gameData.recipes[recipeId]?.name || recipeId;
    if (mode === 'count') return `${name} ×${targetCount}`;
    if (mode === 'max') return `${name}（耗盡原料）`;
    return `${name}（無限）`;
  }

  return {
    subscribe(listener) {
      listeners.add(listener);
      listener(getSnapshot());
      return () => listeners.delete(listener);
    },

    subscribeEffects(listener) {
      effectListeners.add(listener);
      return () => effectListeners.delete(listener);
    },

    getState() {
      return state;
    },

    getSnapshot,

    setTab(tab) {
      uiState = { ...uiState, activeTab: tab, equipPickerSlot: null, masteryModalSkillId: null };
      notify();
    },

    setSkillLayerTab(skillId, layerId) {
      uiState = {
        ...uiState,
        skillLayerTabs: { ...uiState.skillLayerTabs, [skillId]: layerId },
      };
      notify();
    },

    setCombatLayerTab(layerId) {
      uiState = { ...uiState, combatLayerTab: layerId };
      notify();
    },

    setQueueViewTarget(target) {
      uiState = { ...uiState, queueViewTarget: target === 'golem' ? 'golem' : 'player' };
      notify();
    },

    setInventorySubTab(subTab) {
      uiState = { ...uiState, inventorySubTab: subTab, equipPickerSlot: null };
      notify();
    },

    setInventoryFilter(filter) {
      uiState = { ...uiState, inventoryFilter: filter };
      notify();
    },

    setInventoryTierFilter(tier) {
      uiState = { ...uiState, inventoryTierFilter: tier };
      notify();
    },

    setEquipPickerSlot(slot) {
      uiState = { ...uiState, equipPickerSlot: slot || null, masteryModalSkillId: null };
      notify();
    },

    setMasteryModalSkill(skillId) {
      uiState = { ...uiState, masteryModalSkillId: skillId || null, equipPickerSlot: null };
      notify();
    },

    setMasterySafeLock(enabled) {
      uiState = { ...uiState, masterySafeLock: Boolean(enabled) };
      notify();
    },

    setAvailableUpdate(updateInfo, { forceShow = false } = {}) {
      if (!updateInfo?.version) return;
      const prev = uiState.availableUpdate;
      const sameVersion = prev?.version === updateInfo.version;
      const dismissed = !forceShow && sameVersion ? Boolean(prev.dismissed) : false;
      uiState = {
        ...uiState,
        availableUpdate: {
          version: updateInfo.version,
          notes: updateInfo.notes || '',
          dismissed,
        },
      };
      if (!sameVersion || forceShow) {
        pushNotification(`🎉 發現新版本 V${updateInfo.version}！點選頂部橫幅即可存檔並更新。`, 'success');
      }
      notify();
    },

    dismissUpdateBanner() {
      if (!uiState.availableUpdate) return;
      uiState = {
        ...uiState,
        availableUpdate: { ...uiState.availableUpdate, dismissed: true },
      };
      notify();
    },

    pushToast(text, tone = 'info') {
      pushNotification(text, tone);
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

    addToQueue({ skillId, recipeId, mode = 'count', targetCount = 10, autoStart = false }) {
      const res = addQueueItem(state, { skillId, recipeId, mode, targetCount }, gameData);
      if (!res.ok) {
        const msgMap = {
          queue_full: '佇列已達上限（20 項），請先移除部分項目。',
          layer_locked: '尚未解鎖對應層界，無法加入佇列。',
          invalid_recipe: '無法將此配方加入佇列。',
        };
        pushNotification(msgMap[res.reason] || '無法加入佇列。', 'warn');
        notify();
        return res;
      }

      const label = formatQueueLabel(res.item.recipeId, res.item.mode, res.item.targetCount);
      if (autoStart && state.activeAction.type === 'idle') {
        const startRes = startQueue(state, gameData);
        if (startRes.ok) {
          pushNotification(`📋 已加入並啟動佇列：${label}`, 'success');
        } else {
          pushNotification(`📋 已加入佇列：${label}（目前暫時無法啟動）`, 'warn');
        }
      } else {
        pushNotification(`📋 已加入佇列：${label}`, 'info');
      }
      notify();
      return res;
    },

    updateQueueItem(itemId, patch) {
      const res = updateQueueItem(state, itemId, patch);
      notify();
      return res;
    },

    removeQueueItem(itemId) {
      const res = removeQueueItem(state, itemId, gameData);
      notify();
      return res;
    },

    moveQueueItem(itemId, direction) {
      const res = moveQueueItem(state, itemId, direction);
      notify();
      return res;
    },

    setQueueLoop(enabled) {
      const res = setQueueLoop(state, enabled);
      pushNotification(res.loop ? '🔁 已開啟佇列循環模式' : '⏹️ 已關閉佇列循環模式', 'info');
      notify();
      return res;
    },

    clearQueue() {
      clearQueue(state);
      pushNotification('已清空動作佇列。', 'info');
      notify();
    },

    startQueue(startFromItemId = null) {
      const res = startQueue(state, gameData, startFromItemId);
      if (res.ok) {
        const name = gameData.recipes[res.item.recipeId]?.name || res.item.recipeId;
        const skippedCount = res.events.filter((e) => e.type === 'skipped').length;
        const suffix = skippedCount > 0 ? `（已自動略過 ${skippedCount} 項暫時無法執行的配方）` : '';
        pushNotification(`▶️ 佇列啟動：開始「${name}」${suffix}`, 'success');
      } else if (res.reason === 'queue_empty') {
        pushNotification('動作佇列目前為空，請先加入生活技能配方。', 'warn');
      } else {
        pushNotification('佇列中所有項目皆因原料不足、滿倉或等級不足而無法執行。', 'warn');
      }
      notify();
      return res;
    },

    startCombat(monsterId) {
      const res = startCombat(state, monsterId, gameData);
      if (!res.ok) {
        if (res.reason === 'missing_ammo') {
          const needLabel = res.combatStyle === 'ranged' ? '🏹 箭矢' : '🔮 符文';
          pushNotification(`請先在「彈藥／符文槽」裝備對應且有庫存的 ${needLabel}！`, 'warn');
        } else {
          pushNotification('尚未解鎖此層界或目標無效。', 'warn');
        }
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
      if (!res.ok) {
        pushNotification('無法穿戴該裝備。', 'warn');
      } else {
        const inst = state.inventory.equipmentInstances[uid];
        const name = inst ? gameData.items[inst.itemId]?.name : '';
        if (name) pushNotification(`🛡️ 已穿戴「${name}」`, 'success');
      }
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
      if (itemId && !gameData.items[itemId]?.consumable?.healAmount) return;
      state.player.foodSlot.itemId = itemId || null;
      notify();
    },

    setPotionSlot(itemId) {
      const res = setPotionSlot(state, itemId || null, gameData);
      if (!res.ok) {
        pushNotification('無效的秘藥項目。', 'warn');
      } else if (!itemId) {
        pushNotification('已卸下秘藥槽。', 'info');
      } else {
        const name = gameData.items[itemId]?.name || itemId;
        pushNotification(
          res.remainingCharges > 0
            ? `🧪 已裝備「${name}」（剩餘 ${res.remainingCharges} 次）`
            : `🧪 已指定「${name}」（庫存為 0，鍊製後自動生效）`,
          res.remainingCharges > 0 ? 'success' : 'warn'
        );
      }
      notify();
      return res;
    },

    setAmmoSlot(itemId) {
      const res = setAmmoSlot(state, itemId || null, gameData);
      if (!res.ok) {
        pushNotification('無效的彈藥／符文項目。', 'warn');
      } else if (!itemId) {
        pushNotification('已卸下彈藥／符文槽。', 'info');
      } else {
        const def = gameData.items[itemId];
        const icon = def?.subCategory === 'rune' ? '🔮' : '🏹';
        pushNotification(`${icon} 已裝備「${def?.name || itemId}」`, 'success');
      }
      notify();
      return res;
    },

    craftOrUpgradeGolem() {
      const res = craftOrUpgradeGolem(state, gameData);
      if (!res.ok) {
        const msg =
          res.reason === 'layer_locked'
            ? '需先解鎖第 3 層「齒輪廢都」才能組裝魔偶。'
            : res.reason === 'max_level'
              ? '魔偶工匠已達最高階（Lv.6 · 100% 效率）！'
              : res.reason === 'insufficient_gold'
                ? `金幣不足（需要 ${res.nextTier.goldCost.toLocaleString()} 金幣）。`
                : '組裝／升級素材不足，請先在第 3 層收集齒輪與核心。';
        pushNotification(msg, 'warn');
      } else {
        const pct = Math.round(res.tier.speedRatio * 100);
        pushNotification(
          res.level === 1
            ? `🤖 成功組裝「${res.tier.name}」（效率 ${pct}%）！現在可與玩家同時雙佇列運作！`
            : `🤖 魔偶升級至 Lv.${res.level}「${res.tier.name}」（效率提升至 ${pct}%）！`,
          'success'
        );
      }
      notify();
      return res;
    },

    startGolemSkill(skillId, recipeId) {
      const res = startGolemSkillAction(state, skillId, recipeId, gameData);
      if (!res.ok) {
        const msgMap = {
          golem_locked: '請先在「魔偶工坊」組裝魔偶。',
          level_too_low: '技能等級不足，魔偶無法執行此配方。',
          layer_locked: '尚未解鎖對應層界。',
          insufficient_inputs: '原料不足，魔偶無法開始加工。',
          inventory_full: '倉庫已滿，魔偶無法開始動作。',
        };
        pushNotification(msgMap[res.reason] || '魔偶無法執行此動作。', 'warn');
      } else {
        const name = gameData.recipes[recipeId]?.name || recipeId;
        pushNotification(`🤖 魔偶已開始執行：「${name}」`, 'success');
      }
      notify();
      return res;
    },

    stopGolemAction() {
      stopGolemAction(state);
      pushNotification('🤖 已停止魔偶動作。', 'info');
      notify();
    },

    addToGolemQueue({ skillId, recipeId, mode = 'count', targetCount = 50, autoStart = false }) {
      const res = addGolemQueueItem(state, { skillId, recipeId, mode, targetCount }, gameData);
      if (!res.ok) {
        const msgMap = {
          golem_locked: '請先在「魔偶工坊」組裝魔偶。',
          queue_full: '魔偶佇列已達上限（20 項）。',
          invalid_recipe: '無法將此配方加入魔偶佇列。',
        };
        pushNotification(msgMap[res.reason] || '無法加入魔偶佇列。', 'warn');
        notify();
        return res;
      }
      const label = formatQueueLabel(res.item.recipeId, res.item.mode, res.item.targetCount);
      if (autoStart && state.golem?.activeAction?.type === 'idle') {
        const startRes = startGolemQueue(state, gameData);
        pushNotification(
          startRes.ok ? `🤖 已加入並啟動魔偶佇列：${label}` : `🤖 已加入魔偶佇列：${label}`,
          startRes.ok ? 'success' : 'info'
        );
      } else {
        pushNotification(`🤖 已加入魔偶佇列：${label}`, 'info');
      }
      notify();
      return res;
    },

    updateGolemQueueItem(itemId, patch) {
      const res = updateGolemQueueItem(state, itemId, patch);
      notify();
      return res;
    },

    removeGolemQueueItem(itemId) {
      const res = removeGolemQueueItem(state, itemId, gameData);
      notify();
      return res;
    },

    moveGolemQueueItem(itemId, direction) {
      const res = moveGolemQueueItem(state, itemId, direction);
      notify();
      return res;
    },

    setGolemQueueLoop(enabled) {
      const res = setGolemQueueLoop(state, enabled);
      pushNotification(res.loop ? '🤖 已開啟魔偶佇列循環模式' : '🤖 已關閉魔偶佇列循環模式', 'info');
      notify();
      return res;
    },

    clearGolemQueue() {
      clearGolemQueue(state);
      pushNotification('🤖 已清空魔偶佇列。', 'info');
      notify();
    },

    startGolemQueue() {
      const res = startGolemQueue(state, gameData);
      if (res.ok) {
        const name = gameData.recipes[res.item.recipeId]?.name || res.item.recipeId;
        pushNotification(`🤖 魔偶佇列啟動：「${name}」`, 'success');
      } else if (res.reason === 'golem_locked') {
        pushNotification('請先在第 3 層組裝魔偶。', 'warn');
      } else if (res.reason === 'queue_empty') {
        pushNotification('魔偶佇列目前為空，請先加入生產配方。', 'warn');
      } else {
        pushNotification('魔偶佇列內項目皆暫時無法執行（原料不足或滿倉）。', 'warn');
      }
      notify();
      return res;
    },

    spendMasteryPool(skillId, recipeId, levels = 1, { respectSafeFloor = uiState.masterySafeLock } = {}) {
      const res = spendMasteryPoolOnRecipe(state, skillId, recipeId, gameData, {
        levels,
        respectSafeFloor,
      });
      if (!res.ok) {
        const msg =
          res.reason === 'max_level'
            ? '此配方熟練度已達上限。'
            : res.reason === 'below_milestone'
              ? `🛡️ 已由安全線攔截：花費 ${Math.ceil(res.needed).toLocaleString()} XP 會跌破 ${res.droppedMilestone} 里程碑（安全可用 ${res.safeSpendableXp.toLocaleString()} XP）。`
              : res.reason === 'insufficient_pool'
                ? `熟練公共池不足（需要 ${Math.ceil(res.needed).toLocaleString()} XP）。`
                : '無法灌注熟練度。';
        pushNotification(msg, 'warn');
      } else {
        const rName = gameData.recipes[recipeId]?.name || recipeId;
        const lvTxt = res.levelsGained > 1 ? `連升 ${res.levelsGained} 級至 Lv.${res.newMasteryLevel}` : `升至 Lv.${res.newMasteryLevel}`;
        const dropTxt = res.droppedMilestone ? `（已跌破 ${res.droppedMilestone} 里程碑）` : '';
        pushNotification(`★ 已從公共池灌注，「${rName}」熟練度${lvTxt}！${dropTxt}`, res.droppedMilestone ? 'warn' : 'success');
      }
      notify();
      return res;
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

    expandBag() {
      const res = expandInventoryCapacity(state);
      if (!res.ok) {
        const msg =
          res.reason === 'max_capacity'
            ? '倉庫容量已達目前上限！'
            : `金幣不足，擴充需要 ${res.cost.toLocaleString()} 金幣。`;
        pushNotification(msg, 'warn');
      } else {
        pushNotification(`🎒 已花費 ${res.cost.toLocaleString()} 金幣，倉庫擴充至 ${res.newCapacity} 格！`, 'success');
      }
      notify();
      return res;
    },

    sellPlainEquipBatch(itemId, qty) {
      const res = sellPlainEquipmentBatch(state, itemId, qty, gameData);
      if (res.ok && res.goldGained > 0) {
        const name = gameData.items[itemId]?.name || itemId;
        pushNotification(`售出 ${name} ×${res.soldCount}，獲得 ${res.goldGained.toLocaleString()} 金幣。`, 'success');
      }
      notify();
      return res;
    },

    sellDuplicateEquip() {
      const res = sellDuplicateEquipment(state, gameData);
      if (!res.ok) {
        pushNotification('目前沒有多餘的重複裝備可出售。', 'info');
      } else {
        pushNotification(`🧹 已清理重複裝備 ${res.soldCount} 件，獲得 ${res.goldGained.toLocaleString()} 金幣！`, 'success');
      }
      notify();
      return res;
    },

    saveLoadout(loadoutId) {
      const res = saveCurrentToLoadout(state, loadoutId, gameData);
      if (res.ok) {
        pushNotification(`💾 已將目前配裝儲存至「${res.loadout.name}」`, 'success');
      }
      notify();
      return res;
    },

    applyLoadout(loadoutId) {
      const res = applyLoadout(state, loadoutId, gameData);
      if (!res.ok) {
        const msg =
          res.reason === 'inventory_full'
            ? '倉庫空間不足，無法收起卸下的裝備，請先清理或擴充倉庫。'
            : '無法套用此配裝套組。';
        pushNotification(msg, 'warn');
      } else if (res.missingCount > 0) {
        pushNotification(
          `⚡ 已切換「${res.loadout.name}」（裝備 ${res.equippedCount} 件，有 ${res.missingCount} 件原裝備已不存在而留空）`,
          'warn'
        );
      } else {
        pushNotification(`⚡ 已一鍵切換配裝：「${res.loadout.name}」`, 'success');
      }
      notify();
      return res;
    },

    renameLoadout(loadoutId, newName) {
      const res = renameLoadout(state, loadoutId, newName);
      if (!res.ok) {
        pushNotification('套組名稱不可為空白。', 'warn');
      } else {
        pushNotification(`✏️ 套組已更名為「${res.loadout.name}」`, 'info');
      }
      notify();
      return res;
    },

    toggleLoadoutConsumables(loadoutId, enabled) {
      const res = setLoadoutIncludeConsumables(state, loadoutId, enabled);
      notify();
      return res;
    },

    clearLoadout(loadoutId) {
      const res = clearLoadout(state, loadoutId);
      if (res.ok) {
        pushNotification(`已清空配裝套組「${res.loadout.name}」。`, 'info');
      }
      notify();
      return res;
    },

    tick(dtMs) {
      if (dtMs <= 0) return;
      state.meta.totalPlayTimeMs = (state.meta.totalPlayTimeMs || 0) + Math.floor(dtMs);

      const pendingEffects = [];

      if (state.activeAction.type === 'skill') {
        const res = tickSkillAction(state, dtMs, gameData);
        for (const [skillId, lvGained] of Object.entries(res.levelsGainedBySkill || {})) {
          if (lvGained > 0) {
            const name = SKILL_NAMES[skillId] || skillId;
            pushNotification(`✨ ${name} 提升至 Lv.${state.skills[skillId].level}！`, 'success');
          }
        }
        if (res.potionExhausted) {
          const pName = gameData.items[res.potionExhausted]?.name || res.potionExhausted;
          pushNotification(`🧪 秘藥「${pName}」已全部耗盡。`, 'warn');
        }
        for (const qEv of res.queueEvents || []) {
          const rName = qEv.recipeId ? gameData.recipes[qEv.recipeId]?.name || qEv.recipeId : '';
          if (qEv.type === 'switched') {
            pushNotification(`📋 佇列自動切換：「${rName}」`, 'info');
          } else if (qEv.type === 'skipped') {
            const reasonTxt = SKIP_REASON_TEXT[qEv.reason] || '無法執行';
            pushNotification(`⏭️ 佇列略過「${rName}」（${reasonTxt}）`, 'warn');
          } else if (qEv.type === 'queue_finished') {
            pushNotification('✅ 動作佇列已全部完成！', 'success');
          } else if (qEv.type === 'queue_blocked') {
            pushNotification('⚠️ 佇列內所有項目皆暫時無法執行，已自動停止。', 'warn');
          }
        }
        if (res.stoppedReason === 'insufficient_inputs') {
          pushNotification('原料已耗盡，自動停止加工。', 'warn');
        } else if (res.stoppedReason === 'inventory_full') {
          pushNotification('倉庫已滿，自動停止動作。', 'warn');
        }
        for (const eff of res.completionEffects || []) {
          pendingEffects.push({ effectType: 'skill_complete', ...eff });
        }
      } else if (state.activeAction.type === 'combat') {
        const res = tickCombat(state, dtMs, gameData);
        if (res.events.length > 0) {
          pushCombatLog(res.events.slice(-4));
        }
        if (res.levelsGained > 0) {
          pushNotification(`✨ 深淵探索提升至 Lv.${state.skills.combat.level}！`, 'success');
        }
        if (res.potionExhausted) {
          const pName = gameData.items[res.potionExhausted]?.name || res.potionExhausted;
          pushNotification(`🧪 秘藥「${pName}」已全部耗盡，請注意抗性與戰力！`, 'warn');
        }
        if (res.bossFirstDefeated) {
          const bossName = gameData.monsters[res.bossDefeatedId]?.name || '守門首領';
          pushNotification(`🎉 首次擊敗守門首領「${bossName}」！`, 'success');
        }
        for (const layerId of res.unlockedLayers) {
          const layer = gameData.layers[layerId];
          pushNotification(`🔓 已解鎖新層界：第 ${layer.order} 層「${layer.name}」！`, 'success');
        }
        if (res.playerDied) {
          pushNotification('生命耗盡，已緊急撤回營地休整。', 'danger');
        } else if (res.ammoExhausted) {
          pushNotification('⚠️ 箭矢／符文已耗盡，已自動撤回營地補充。', 'warn');
        } else if (res.retreated) {
          pushNotification('口糧耗盡且生命低於安全線，已自動撤退。', 'warn');
        }
        for (const eff of res.hitEffects || []) {
          pendingEffects.push({ effectType: 'combat_hit', ...eff });
        }
        if (res.levelsGained > 0) {
          pendingEffects.push({ effectType: 'combat_levelup', level: state.skills.combat.level });
        }
      } else {
        const derived = derivePlayerStats(state, gameData);
        if (state.player.hp < derived.maxHp) {
          const regen = (derived.maxHp * 0.02 * dtMs) / 1000;
          state.player.hp = Math.min(derived.maxHp, state.player.hp + regen);
        }
      }

      // 魔偶工匠獨立並行推進（與玩家戰鬥或技能動作同時執行）
      if (state.golem?.unlocked && state.golem?.activeAction?.type === 'skill') {
        const gRes = tickGolem(state, dtMs, gameData);
        if (gRes.stoppedReason === 'queue_finished') {
          pushNotification('🤖 魔偶佇列已全部完成！', 'success');
        } else if (gRes.stoppedReason === 'insufficient_inputs') {
          pushNotification('🤖 魔偶原料不足，已暫停作業。', 'warn');
        } else if (gRes.stoppedReason === 'inventory_full') {
          pushNotification('🤖 倉庫已滿，魔偶已暫停作業。', 'warn');
        } else if (gRes.stoppedReason === 'queue_blocked') {
          pushNotification('🤖 魔偶佇列目前全部受阻，已自動停止。', 'warn');
        }
      }

      notify();
      for (const eff of pendingEffects) {
        emitEffect(eff);
      }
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
