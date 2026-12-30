export const SAVE_VERSION = 1;
export const STORAGE_KEY = 'stratum_idle_save_v1';

const DEFAULT_SKILLS = ['mining', 'foraging', 'smithing', 'cooking', 'combat'];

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
    },
    activeAction: {
      type: 'idle',
      skillId: null,
      recipeId: null,
      monsterId: null,
      progressMs: 0,
      combatState: null,
    },
    golems: [],
    settings: {
      offlineCapHours: 24,
      autoRetreatOnLowFood: true,
    },
  };
}

export function migrateSaveState(raw, nowMs = Date.now()) {
  if (!raw || typeof raw !== 'object') {
    return createInitialSaveState(nowMs);
  }

  const base = createInitialSaveState(nowMs);

  const state = {
    ...base,
    saveVersion: SAVE_VERSION,
    meta: {
      ...base.meta,
      ...(raw.meta || {}),
    },
    progression: {
      ...base.progression,
      ...(raw.progression || {}),
      unlockedLayers: Array.isArray(raw.progression?.unlockedLayers) && raw.progression.unlockedLayers.length > 0
        ? [...new Set(raw.progression.unlockedLayers)]
        : ['layer_1'],
      defeatedBosses: Array.isArray(raw.progression?.defeatedBosses)
        ? [...new Set(raw.progression.defeatedBosses)]
        : [],
    },
    skills: { ...base.skills },
    inventory: {
      ...base.inventory,
      ...(raw.inventory || {}),
      stackables: {},
      equipmentInstances: { ...(raw.inventory?.equipmentInstances || {}) },
    },
    player: {
      ...base.player,
      ...(raw.player || {}),
      equipped: {
        ...base.player.equipped,
        ...(raw.player?.equipped || {}),
      },
      foodSlot: {
        ...base.player.foodSlot,
        ...(raw.player?.foodSlot || {}),
      },
      potionSlot: {
        ...base.player.potionSlot,
        ...(raw.player?.potionSlot || {}),
      },
    },
    activeAction: {
      ...base.activeAction,
      ...(raw.activeAction || {}),
    },
    golems: Array.isArray(raw.golems) ? raw.golems : [],
    settings: {
      ...base.settings,
      ...(raw.settings || {}),
    },
  };

  for (const skillId of DEFAULT_SKILLS) {
    const src = raw.skills?.[skillId];
    state.skills[skillId] = {
      level: Number.isInteger(src?.level) && src.level >= 1 ? src.level : 1,
      xp: typeof src?.xp === 'number' && src.xp >= 0 ? src.xp : 0,
      masteryPoolXp: typeof src?.masteryPoolXp === 'number' && src.masteryPoolXp >= 0 ? src.masteryPoolXp : 0,
      mastery: src?.mastery && typeof src.mastery === 'object' ? { ...src.mastery } : {},
    };
  }

  for (const [itemId, qty] of Object.entries(raw.inventory?.stackables || {})) {
    if (Number.isInteger(qty) && qty > 0) {
      state.inventory.stackables[itemId] = qty;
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
  state.meta.lastSavedAt = nowMs;
  storage.setItem(STORAGE_KEY, JSON.stringify(state));
  return true;
}

export function loadFromLocalStorage(storage = globalThis.localStorage, nowMs = Date.now()) {
  if (!storage) return null;
  const raw = storage.getItem(STORAGE_KEY);
  if (!raw) return null;
  try {
    return migrateSaveState(JSON.parse(raw), nowMs);
  } catch {
    return null;
  }
}

export function clearLocalStorage(storage = globalThis.localStorage) {
  if (!storage) return false;
  storage.removeItem(STORAGE_KEY);
  return true;
}
