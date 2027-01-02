export const SAVE_VERSION = 1;
export const STORAGE_KEY = 'stratum_idle_save_v1';
export const BACKUP_STORAGE_KEY = 'stratum_idle_save_backup_v1';
const EQUIP_SLOTS = ['weapon', 'head', 'body', 'hands', 'feet', 'accessory'];

function finiteNumber(v, fallback) { return typeof v === 'number' && Number.isFinite(v) ? v : fallback; }
function clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }
function nonNegInt(v, fallback = 0) { const n = finiteNumber(v, fallback); return Math.max(0, Math.floor(n)); }
function stringOrNull(v) { return typeof v === 'string' && v.length > 0 ? v : null; }
function stringArray(v) { return Array.isArray(v) ? [...new Set(v.filter((x) => typeof x === 'string' && x.length > 0))] : []; }

const DEFAULT_SKILLS = ['mining', 'foraging', 'smithing', 'cooking', 'alchemy', 'combat'];

function createDefaultLoadouts() {
  return [1, 2, 3].map((n) => ({
    id: `set_${n}`,
    name: `套組 ${n}`,
    equipped: { weapon: null, head: null, body: null, hands: null, feet: null, accessory: null },
    itemIds: { weapon: null, head: null, body: null, hands: null, feet: null, accessory: null },
    includeConsumables: true,
    foodItemId: null,
    potionItemId: null,
    ammoItemId: null,
  }));
}

function createDefaultGolem() {
  return {
    unlocked: false,
    level: 0,
    activeAction: {
      type: 'idle',
      skillId: null,
      recipeId: null,
      progressMs: 0,
    },
    actionQueue: {
      items: [],
      loop: false,
      activeItemId: null,
      nextQueueUid: 1,
    },
  };
}

/**
 * 建立初始存檔狀態（符合規格 5.5 saveState.json 結構）
 */
export function createInitialSaveState(nowMs = Date.now()) {
  return {
    saveVersion: SAVE_VERSION,
    meta: {
      createdAt: nowMs,
      lastSavedAt: nowMs,
      totalPlayTimeMs: 0,
    },
    progression: {
      gold: 0,
      unlockedLayers: ['layer_1'],
      defeatedBosses: [],
    },
    skills: {
      mining: { level: 1, xp: 0, masteryPoolXp: 0, mastery: {} },
      foraging: { level: 1, xp: 0, masteryPoolXp: 0, mastery: {} },
      smithing: { level: 1, xp: 0, masteryPoolXp: 0, mastery: {} },
      cooking: { level: 1, xp: 0, masteryPoolXp: 0, mastery: {} },
      alchemy: { level: 1, xp: 0, masteryPoolXp: 0, mastery: {} },
      combat: { level: 1, xp: 0, masteryPoolXp: 0, mastery: {} },
    },
    inventory: {
      capacity: 40,
      nextEquipUid: 1,
      stackables: {},
      equipmentInstances: {},
    },
    player: {
      hp: 100,
      equipped: {
        weapon: null,
        head: null,
        body: null,
        hands: null,
        feet: null,
        accessory: null,
      },
      foodSlot: { itemId: null, autoEatThreshold: 0.4 },
      potionSlot: { itemId: null, remainingCharges: 0 },
      ammoSlot: { itemId: null },
      activeLoadoutId: null,
      loadouts: createDefaultLoadouts(),
    },
    activeAction: {
      type: 'idle',
      skillId: null,
      recipeId: null,
      monsterId: null,
      progressMs: 0,
      combatState: null,
    },
    actionQueue: {
      nextId: 1,
      loop: false,
      activeItemId: null,
      items: [],
    },
    golem: createDefaultGolem(),
    golems: [],
    settings: {
      offlineCapHours: 24,
      autoRetreatOnLowFood: true,
    },
  };
}

export function migrateSaveState(raw, nowMs = Date.now()) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return createInitialSaveState(nowMs);
  }

  const base = createInitialSaveState(nowMs);
  const rawMeta = raw.meta && typeof raw.meta === 'object' ? raw.meta : {};
  const rawProg = raw.progression && typeof raw.progression === 'object' ? raw.progression : {};
  const rawInv = raw.inventory && typeof raw.inventory === 'object' ? raw.inventory : {};
  const rawPlayer = raw.player && typeof raw.player === 'object' ? raw.player : {};
  const rawAction = raw.activeAction && typeof raw.activeAction === 'object' ? raw.activeAction : {};
  const rawSettings = raw.settings && typeof raw.settings === 'object' ? raw.settings : {};

  // 裝備實例：只保留形狀正確的條目，uid 以鍵名為準
  const equipmentInstances = {};
  if (rawInv.equipmentInstances && typeof rawInv.equipmentInstances === 'object') {
    for (const [uid, inst] of Object.entries(rawInv.equipmentInstances)) {
      if (!inst || typeof inst !== 'object') continue;
      const itemId = stringOrNull(inst.itemId);
      if (!itemId) continue;
      equipmentInstances[uid] = {
        uid,
        itemId,
        affixes: Array.isArray(inst.affixes) ? inst.affixes.filter((a) => a && typeof a === 'object') : [],
      };
    }
  }

  // 穿戴槽：值必須是存在的實例 uid，同一 uid 只能穿在一個槽
  const equipped = { ...base.player.equipped };
  const seenUids = new Set();
  if (rawPlayer.equipped && typeof rawPlayer.equipped === 'object') {
    for (const slot of EQUIP_SLOTS) {
      const uid = stringOrNull(rawPlayer.equipped[slot]);
      if (uid && equipmentInstances[uid] && !seenUids.has(uid)) {
        equipped[slot] = uid;
        seenUids.add(uid);
      }
    }
  }

  // nextEquipUid 必須大於所有既有 eq_N，避免新裝備撞號覆寫舊裝備
  let maxUidNum = 0;
  for (const uid of Object.keys(equipmentInstances)) {
    const m = /^eq_(\d+)$/.exec(uid);
    if (m) maxUidNum = Math.max(maxUidNum, Number(m[1]));
  }
  const nextEquipUid = Math.max(nonNegInt(rawInv.nextEquipUid, 1), maxUidNum + 1, 1);

  const stackables = {};
  if (rawInv.stackables && typeof rawInv.stackables === 'object') {
    for (const [itemId, qty] of Object.entries(rawInv.stackables)) {
      if (Number.isInteger(qty) && qty > 0) stackables[itemId] = qty;
    }
  }

  const rawFood = rawPlayer.foodSlot && typeof rawPlayer.foodSlot === 'object' ? rawPlayer.foodSlot : {};
  const rawPotion = rawPlayer.potionSlot && typeof rawPlayer.potionSlot === 'object' ? rawPlayer.potionSlot : {};
  const rawAmmo = rawPlayer.ammoSlot && typeof rawPlayer.ammoSlot === 'object' ? rawPlayer.ammoSlot : {};
  const rawCombat = rawAction.combatState && typeof rawAction.combatState === 'object' ? rawAction.combatState : null;
  const actionType = ['idle', 'skill', 'combat'].includes(rawAction.type) ? rawAction.type : 'idle';

  const rawQueue = raw.actionQueue && typeof raw.actionQueue === 'object' ? raw.actionQueue : {};
  const validModes = ['count', 'max', 'infinite'];
  const queueItems = [];
  const seenQueueIds = new Set();
  let maxQueueIdNum = 0;
  if (Array.isArray(rawQueue.items)) {
    for (const entry of rawQueue.items) {
      if (queueItems.length >= 20) break;
      if (!entry || typeof entry !== 'object') continue;
      const skillId = stringOrNull(entry.skillId);
      const recipeId = stringOrNull(entry.recipeId);
      if (!skillId || !recipeId || skillId === 'combat') continue;
      let id = stringOrNull(entry.id);
      if (!id || seenQueueIds.has(id)) {
        id = `q_${++maxQueueIdNum}`;
      }
      const idMatch = /^q_(\d+)$/.exec(id);
      if (idMatch) maxQueueIdNum = Math.max(maxQueueIdNum, Number(idMatch[1]));
      seenQueueIds.add(id);

      const mode = validModes.includes(entry.mode) ? entry.mode : 'count';
      const targetCount = mode === 'count' ? clamp(nonNegInt(entry.targetCount, 1) || 1, 1, 999999) : null;
      const completedCount = nonNegInt(entry.completedCount, 0);
      queueItems.push({
        id,
        skillId,
        recipeId,
        mode,
        targetCount,
        completedCount,
        lastSkipReason: stringOrNull(entry.lastSkipReason),
      });
    }
  }
  const nextQueueId = Math.max(nonNegInt(rawQueue.nextId, 1), maxQueueIdNum + 1, 1);
  const rawActiveQId = stringOrNull(rawQueue.activeItemId);
  const activeQueueItemId =
    actionType === 'skill' && rawActiveQId && seenQueueIds.has(rawActiveQId) ? rawActiveQId : null;

  // 遷移魔偶工匠狀態與獨立佇列（V0.3）
  const rawGolem = raw.golem && typeof raw.golem === 'object' ? raw.golem : {};
  const golemLevel = clamp(nonNegInt(rawGolem.level, 0), 0, 6);
  const golemUnlocked = golemLevel >= 1;
  const rawGolemAct = rawGolem.activeAction && typeof rawGolem.activeAction === 'object' ? rawGolem.activeAction : {};
  const golemActType = golemUnlocked && rawGolemAct.type === 'skill' ? 'skill' : 'idle';
  const rawGolemQ = rawGolem.actionQueue && typeof rawGolem.actionQueue === 'object' ? rawGolem.actionQueue : {};
  const golemQItems = [];
  const seenGolemQIds = new Set();
  let maxGolemQNum = 0;
  if (Array.isArray(rawGolemQ.items)) {
    for (const entry of rawGolemQ.items) {
      if (golemQItems.length >= 20) break;
      if (!entry || typeof entry !== 'object') continue;
      const skillId = stringOrNull(entry.skillId);
      const recipeId = stringOrNull(entry.recipeId);
      if (!skillId || !recipeId || skillId === 'combat') continue;
      let id = stringOrNull(entry.id);
      if (!id || seenGolemQIds.has(id)) {
        id = `gq_${++maxGolemQNum}`;
      }
      const m = /^gq_(\d+)$/.exec(id);
      if (m) maxGolemQNum = Math.max(maxGolemQNum, Number(m[1]));
      seenGolemQIds.add(id);
      const mode = validModes.includes(entry.mode) ? entry.mode : 'count';
      const targetCount = mode === 'count' ? clamp(nonNegInt(entry.targetCount, 1) || 1, 1, 999999) : null;
      golemQItems.push({
        id,
        skillId,
        recipeId,
        mode,
        targetCount,
        completedCount: nonNegInt(entry.completedCount, 0),
        status: ['pending', 'running', 'completed', 'skipped'].includes(entry.status) ? entry.status : 'pending',
        lastError: stringOrNull(entry.lastError),
      });
    }
  }
  const nextGolemQUid = Math.max(nonNegInt(rawGolemQ.nextQueueUid, 1), maxGolemQNum + 1, 1);
  const rawActiveGolemQId = stringOrNull(rawGolemQ.activeItemId);
  const activeGolemQId =
    golemActType === 'skill' && rawActiveGolemQId && seenGolemQIds.has(rawActiveGolemQId) ? rawActiveGolemQId : null;

  const rawLoadouts = Array.isArray(rawPlayer.loadouts) ? rawPlayer.loadouts : [];
  const defaultLoadouts = createDefaultLoadouts();
  const loadouts = defaultLoadouts.map((def, idx) => {
    const src = rawLoadouts.find((l) => l && typeof l === 'object' && l.id === def.id) || rawLoadouts[idx];
    if (!src || typeof src !== 'object') return def;
    const lEq = {};
    const lIds = {};
    for (const slot of EQUIP_SLOTS) {
      const uid = stringOrNull(src.equipped?.[slot]);
      lEq[slot] = uid && equipmentInstances[uid] ? uid : null;
      const itemId = stringOrNull(src.itemIds?.[slot]);
      lIds[slot] = itemId || (lEq[slot] ? equipmentInstances[lEq[slot]].itemId : null);
    }
    const cleanName = typeof src.name === 'string' && src.name.trim() ? src.name.trim().slice(0, 16) : def.name;
    return {
      id: def.id,
      name: cleanName,
      equipped: lEq,
      itemIds: lIds,
      includeConsumables: src.includeConsumables !== false,
      foodItemId: stringOrNull(src.foodItemId),
      potionItemId: stringOrNull(src.potionItemId),
      ammoItemId: stringOrNull(src.ammoItemId),
    };
  });
  const rawActiveLoadoutId = stringOrNull(rawPlayer.activeLoadoutId);
  const activeLoadoutId = loadouts.some((l) => l.id === rawActiveLoadoutId) ? rawActiveLoadoutId : null;

  const state = {
    saveVersion: SAVE_VERSION,
    meta: {
      createdAt: finiteNumber(rawMeta.createdAt, nowMs),
      lastSavedAt: finiteNumber(rawMeta.lastSavedAt, nowMs),
      totalPlayTimeMs: nonNegInt(rawMeta.totalPlayTimeMs, 0),
    },
    progression: {
      gold: nonNegInt(rawProg.gold, 0),
      unlockedLayers: stringArray(rawProg.unlockedLayers).length > 0 ? stringArray(rawProg.unlockedLayers) : ['layer_1'],
      defeatedBosses: stringArray(rawProg.defeatedBosses),
    },
    skills: { ...base.skills },
    inventory: {
      capacity: clamp(nonNegInt(rawInv.capacity, base.inventory.capacity) || base.inventory.capacity, 1, 10000),
      nextEquipUid,
      stackables,
      equipmentInstances,
    },
    player: {
      hp: clamp(finiteNumber(rawPlayer.hp, base.player.hp), 0, 1e9),
      equipped,
      foodSlot: {
        itemId: stringOrNull(rawFood.itemId),
        autoEatThreshold: clamp(finiteNumber(rawFood.autoEatThreshold, 0.4), 0.1, 0.9),
      },
      potionSlot: {
        itemId: stringOrNull(rawPotion.itemId),
        remainingCharges: nonNegInt(rawPotion.remainingCharges, 0),
      },
      ammoSlot: {
        itemId: stringOrNull(rawAmmo.itemId),
      },
      activeLoadoutId,
      loadouts,
    },
    activeAction: {
      type: actionType,
      skillId: stringOrNull(rawAction.skillId),
      recipeId: stringOrNull(rawAction.recipeId),
      monsterId: stringOrNull(rawAction.monsterId),
      progressMs: nonNegInt(rawAction.progressMs, 0),
      combatState: rawCombat
        ? {
            monsterHp: clamp(finiteNumber(rawCombat.monsterHp, 0), 0, 1e12),
            playerAttackTimerMs: nonNegInt(rawCombat.playerAttackTimerMs, 0),
            monsterAttackTimerMs: nonNegInt(rawCombat.monsterAttackTimerMs, 0),
            hazardTimerMs: nonNegInt(rawCombat.hazardTimerMs, 0),
            respawnTimerMs: nonNegInt(rawCombat.respawnTimerMs, 0),
            inRespawn: rawCombat.inRespawn === true,
          }
        : null,
    },
    actionQueue: {
      nextId: nextQueueId,
      loop: rawQueue.loop === true,
      activeItemId: activeQueueItemId,
      items: queueItems,
    },
    golem: {
      unlocked: golemUnlocked,
      level: golemLevel,
      activeAction: {
        type: golemActType,
        skillId: golemActType === 'skill' ? stringOrNull(rawGolemAct.skillId) : null,
        recipeId: golemActType === 'skill' ? stringOrNull(rawGolemAct.recipeId) : null,
        progressMs: golemActType === 'skill' ? nonNegInt(rawGolemAct.progressMs, 0) : 0,
      },
      actionQueue: {
        items: golemQItems,
        loop: rawGolemQ.loop === true,
        activeItemId: activeGolemQId,
        nextQueueUid: nextGolemQUid,
      },
    },
    golems: Array.isArray(raw.golems) ? raw.golems.filter((g) => g && typeof g === 'object') : [],
    settings: {
      offlineCapHours: clamp(finiteNumber(rawSettings.offlineCapHours, 24), 0, 24),
      autoRetreatOnLowFood: rawSettings.autoRetreatOnLowFood !== false,
    },
  };

  for (const skillId of DEFAULT_SKILLS) {
    const src = raw.skills?.[skillId];
    const mastery = {};
    if (src?.mastery && typeof src.mastery === 'object') {
      for (const [recipeId, entry] of Object.entries(src.mastery)) {
        if (!entry || typeof entry !== 'object') continue;
        mastery[recipeId] = {
          level: clamp(Math.floor(finiteNumber(entry.level, 1)) || 1, 1, 99),
          xp: Math.max(0, finiteNumber(entry.xp, 0)),
        };
      }
    }
    state.skills[skillId] = {
      level: clamp(Math.floor(finiteNumber(src?.level, 1)) || 1, 1, 99),
      xp: Math.max(0, finiteNumber(src?.xp, 0)),
      masteryPoolXp: Math.max(0, finiteNumber(src?.masteryPoolXp, 0)),
      mastery,
    };
  }

  return state;
}

/**
 * 依靜態資料表清除存檔中不存在的物品／錯槽穿戴，
 * 避免未知物品在倉庫看不到、賣不掉卻照樣佔格位。
 */
export function pruneUnknownItems(state, gameData) {
  if (!gameData?.items) return state;
  for (const itemId of Object.keys(state.inventory.stackables)) {
    if (!gameData.items[itemId]?.stackable) delete state.inventory.stackables[itemId];
  }
  for (const [uid, inst] of Object.entries(state.inventory.equipmentInstances)) {
    if (!gameData.items[inst.itemId]?.equipment) delete state.inventory.equipmentInstances[uid];
  }
  for (const slot of EQUIP_SLOTS) {
    const uid = state.player.equipped[slot];
    if (!uid) continue;
    const inst = state.inventory.equipmentInstances[uid];
    if (!inst || gameData.items[inst.itemId]?.equipment?.slot !== slot) {
      state.player.equipped[slot] = null;
    }
  }
  if (state.player.foodSlot.itemId && !gameData.items[state.player.foodSlot.itemId]?.consumable?.healAmount) {
    state.player.foodSlot.itemId = null;
  }
  if (state.player.potionSlot?.itemId && !gameData.items[state.player.potionSlot.itemId]?.consumable?.potion) {
    state.player.potionSlot = { itemId: null, remainingCharges: 0 };
  }
  if (state.player.ammoSlot?.itemId && !gameData.items[state.player.ammoSlot.itemId]?.consumable?.ammo) {
    state.player.ammoSlot = { itemId: null };
  }
  if (Array.isArray(state.player.loadouts)) {
    for (const loadout of state.player.loadouts) {
      for (const slot of EQUIP_SLOTS) {
        const uid = loadout.equipped?.[slot];
        if (uid) {
          const inst = state.inventory.equipmentInstances[uid];
          if (!inst || gameData.items[inst.itemId]?.equipment?.slot !== slot) {
            loadout.equipped[slot] = null;
          }
        }
        const itemId = loadout.itemIds?.[slot];
        if (itemId && gameData.items[itemId]?.equipment?.slot !== slot) {
          loadout.itemIds[slot] = null;
        }
      }
      if (loadout.foodItemId && !gameData.items[loadout.foodItemId]?.consumable?.healAmount) {
        loadout.foodItemId = null;
      }
      if (loadout.potionItemId && !gameData.items[loadout.potionItemId]?.consumable?.potion) {
        loadout.potionItemId = null;
      }
      if (loadout.ammoItemId && !gameData.items[loadout.ammoItemId]?.consumable?.ammo) {
        loadout.ammoItemId = null;
      }
    }
  }
  if (state.actionQueue && Array.isArray(state.actionQueue.items) && gameData.recipes) {
    state.actionQueue.items = state.actionQueue.items.filter((q) => {
      const r = gameData.recipes[q.recipeId];
      return Boolean(r && r.skillId === q.skillId);
    });
    if (
      state.actionQueue.activeItemId &&
      !state.actionQueue.items.some((q) => q.id === state.actionQueue.activeItemId)
    ) {
      state.actionQueue.activeItemId = null;
    }
  }
  if (state.golem && gameData.recipes) {
    if (state.golem.activeAction?.type === 'skill') {
      const gr = gameData.recipes[state.golem.activeAction.recipeId];
      if (!gr || gr.skillId !== state.golem.activeAction.skillId) {
        state.golem.activeAction = { type: 'idle', skillId: null, recipeId: null, progressMs: 0 };
      }
    }
    if (Array.isArray(state.golem.actionQueue?.items)) {
      state.golem.actionQueue.items = state.golem.actionQueue.items.filter((q) => {
        const r = gameData.recipes[q.recipeId];
        return Boolean(r && r.skillId === q.skillId);
      });
      if (
        state.golem.actionQueue.activeItemId &&
        !state.golem.actionQueue.items.some((q) => q.id === state.golem.actionQueue.activeItemId)
      ) {
        state.golem.actionQueue.activeItemId = null;
      }
    }
  }
  return state;
}

export function exportSaveBase64(state) {
  const json = JSON.stringify(state);
  if (typeof Buffer !== 'undefined' && typeof Buffer.from === 'function') {
    return Buffer.from(json, 'utf8').toString('base64');
  }
  const bytes = new TextEncoder().encode(json);
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

export function importSaveBase64(base64Str, nowMs = Date.now()) {
  const cleaned = String(base64Str || '').trim();
  if (!cleaned) {
    throw new Error('存檔字串為空');
  }

  let json = '';
  if (typeof Buffer !== 'undefined' && typeof Buffer.from === 'function') {
    json = Buffer.from(cleaned, 'base64').toString('utf8');
  } else {
    const binary = atob(cleaned);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
      bytes[i] = binary.charCodeAt(i);
    }
    json = new TextDecoder().decode(bytes);
  }

  const parsed = JSON.parse(json);
  if (!parsed || typeof parsed !== 'object' || typeof parsed.saveVersion !== 'number') {
    throw new Error('無效的《層界拾荒錄》存檔格式');
  }
  return migrateSaveState(parsed, nowMs);
}

export function saveToLocalStorage(state, storage = globalThis.localStorage, nowMs = Date.now()) {
  if (!storage) return false;
  try {
    state.meta.lastSavedAt = nowMs;
    storage.setItem(STORAGE_KEY, JSON.stringify(state));
    return true;
  } catch {
    return false;
  }
}

export function loadFromLocalStorage(storage = globalThis.localStorage, nowMs = Date.now()) {
  if (!storage) return null;
  try {
    const raw = storage.getItem(STORAGE_KEY);
    if (!raw) return null;
    return migrateSaveState(JSON.parse(raw), nowMs);
  } catch {
    return null;
  }
}

export function clearLocalStorage(storage = globalThis.localStorage) {
  if (!storage) return false;
  try {
    storage.removeItem(STORAGE_KEY);
    return true;
  } catch {
    return false;
  }
}

/** 匯入／重置前把目前存檔備份到備份鍵，失敗不阻擋主流程。 */
export function backupToLocalStorage(state, storage = globalThis.localStorage) {
  if (!storage) return false;
  try {
    storage.setItem(BACKUP_STORAGE_KEY, JSON.stringify(state));
    return true;
  } catch {
    return false;
  }
}
