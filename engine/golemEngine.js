import { MIN_ACTION_TIME_MS } from './formulas.js';
import {
  addSkillXp,
  addRecipeMasteryXp,
  addStackable,
  addEquipmentInstance,
  removeStackable,
  getItemCount,
  getUsedInventorySlots,
  canRunSkillRecipe,
} from './actionRunner.js';

export const GOLEM_MAX_LEVEL = 6;
export const GOLEM_MAX_QUEUE_ITEMS = 20;
export const GOLEM_UNLOCK_LAYER_ID = 'layer_3';

/**
 * 魔偶工匠 6 階速度成長表：Lv.1 (50%) → Lv.6 (100% 玩家基準速度)
 * 魔偶獨立於玩家熟練度公共池里程碑與技能秘藥之外運作。
 */
export const GOLEM_UPGRADE_TIERS = [
  {
    level: 1,
    name: '原型採集魔偶',
    speedRatio: 0.5,
    goldCost: 500,
    materials: [
      { itemId: 'mat_gear_part', qty: 8 },
      { itemId: 'mat_power_core', qty: 2 },
    ],
    desc: '基礎發條驅動，動作效率為基準 50%（耗時 2.0x）。',
  },
  {
    level: 2,
    name: '齒輪傳動魔偶',
    speedRatio: 0.6,
    goldCost: 1200,
    materials: [
      { itemId: 'mat_gear_part', qty: 15 },
      { itemId: 'ore_volt_copper', qty: 12 },
    ],
    desc: '升級雙軸齒輪組，動作效率提升至 60%。',
  },
  {
    level: 3,
    name: '銅芯工匠魔偶',
    speedRatio: 0.7,
    goldCost: 2500,
    materials: [
      { itemId: 'mat_gear_part', qty: 25 },
      { itemId: 'mat_power_core', qty: 6 },
    ],
    desc: '導入伏特銅線圈穩壓，動作效率提升至 70%。',
  },
  {
    level: 4,
    name: '秘銀連桿魔偶',
    speedRatio: 0.8,
    goldCost: 4500,
    materials: [
      { itemId: 'ore_mithril_gear', qty: 18 },
      { itemId: 'mat_power_core', qty: 10 },
    ],
    desc: '以秘銀連桿減重，動作效率提升至 80%。',
  },
  {
    level: 5,
    name: '精密超頻魔偶',
    speedRatio: 0.9,
    goldCost: 8000,
    materials: [
      { itemId: 'mat_precision_core', qty: 2 },
      { itemId: 'mat_power_core', qty: 15 },
    ],
    desc: '安裝首領級精密核心，動作效率逼近玩家（90%）。',
  },
  {
    level: 6,
    name: '終極魔偶工匠',
    speedRatio: 1.0,
    goldCost: 15000,
    materials: [
      { itemId: 'mat_precision_core', qty: 5 },
      { itemId: 'ore_mithril_gear', qty: 30 },
    ],
    desc: '完美同步的齒輪大師，達到 100% 基準效率！',
  },
];

export function createDefaultGolemState() {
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

export function ensureGolemState(state) {
  if (!state.golem || typeof state.golem !== 'object') {
    state.golem = createDefaultGolemState();
  }
  if (!state.golem.activeAction || typeof state.golem.activeAction !== 'object') {
    state.golem.activeAction = { type: 'idle', skillId: null, recipeId: null, progressMs: 0 };
  }
  if (!state.golem.actionQueue || typeof state.golem.actionQueue !== 'object') {
    state.golem.actionQueue = { items: [], loop: false, activeItemId: null, nextQueueUid: 1 };
  }
  if (!Array.isArray(state.golem.actionQueue.items)) {
    state.golem.actionQueue.items = [];
  }
  if (typeof state.golem.actionQueue.nextQueueUid !== 'number' || state.golem.actionQueue.nextQueueUid < 1) {
    state.golem.actionQueue.nextQueueUid = 1;
  }
  state.golem.level = Math.max(0, Math.min(GOLEM_MAX_LEVEL, Math.floor(state.golem.level || 0)));
  state.golem.unlocked = state.golem.level >= 1;
  return state.golem;
}

export function getGolemTier(level) {
  return GOLEM_UPGRADE_TIERS.find((t) => t.level === level) || null;
}

export function getNextGolemTier(state) {
  const golem = ensureGolemState(state);
  if (golem.level >= GOLEM_MAX_LEVEL) return null;
  return getGolemTier(golem.level + 1);
}

export function getGolemSpeedRatio(level) {
  const tier = getGolemTier(level);
  return tier ? tier.speedRatio : 0;
}

/**
 * 魔偶單次配方耗時（僅依配方基礎時間與魔偶速度倍率計算，不套用玩家公共池／裝備／秘藥）
 */
export function getGolemActionTimeMs(state, recipe) {
  const golem = ensureGolemState(state);
  const ratio = getGolemSpeedRatio(golem.level);
  if (!recipe || ratio <= 0) return recipe?.baseTimeMs || 3000;
  return Math.max(MIN_ACTION_TIME_MS, Math.round(recipe.baseTimeMs / ratio));
}

export function canCraftOrUpgradeGolem(state, gameData) {
  const golem = ensureGolemState(state);
  if (!state.progression?.unlockedLayers?.includes(GOLEM_UNLOCK_LAYER_ID)) {
    return { ok: false, reason: 'layer_locked', nextTier: getGolemTier(1), missingMaterials: [] };
  }
  const nextTier = getNextGolemTier(state);
  if (!nextTier) {
    return { ok: false, reason: 'max_level', nextTier: null, missingMaterials: [] };
  }

  const missingMaterials = [];
  for (const mat of nextTier.materials) {
    const owned = getItemCount(state, mat.itemId);
    if (owned < mat.qty) {
      missingMaterials.push({
        itemId: mat.itemId,
        name: gameData?.items?.[mat.itemId]?.name || mat.itemId,
        need: mat.qty,
        owned,
      });
    }
  }
  const goldOwned = state.progression?.gold || 0;
  if (goldOwned < nextTier.goldCost) {
    return { ok: false, reason: 'insufficient_gold', nextTier, missingMaterials };
  }
  if (missingMaterials.length > 0) {
    return { ok: false, reason: 'insufficient_materials', nextTier, missingMaterials };
  }
  return { ok: true, reason: null, nextTier, missingMaterials: [] };
}

export function craftOrUpgradeGolem(state, gameData) {
  const check = canCraftOrUpgradeGolem(state, gameData);
  if (!check.ok || !check.nextTier) {
    return check;
  }
  const tier = check.nextTier;
  state.progression.gold -= tier.goldCost;
  for (const mat of tier.materials) {
    removeStackable(state, mat.itemId, mat.qty);
  }
  const golem = ensureGolemState(state);
  golem.level = tier.level;
  golem.unlocked = true;
  return { ok: true, level: golem.level, tier };
}

export function stopGolemAction(state) {
  const golem = ensureGolemState(state);
  golem.activeAction = {
    type: 'idle',
    skillId: null,
    recipeId: null,
    progressMs: 0,
  };
  golem.actionQueue.activeItemId = null;
}

export function startGolemSkillAction(state, skillId, recipeId, gameData, options = {}) {
  const golem = ensureGolemState(state);
  if (!golem.unlocked || golem.level < 1) {
    return { ok: false, reason: 'golem_locked' };
  }
  const check = canRunSkillRecipe(state, skillId, recipeId, gameData);
  if (!check.ok) return check;

  if (!options.keepQueueActive) {
    golem.actionQueue.activeItemId = null;
  }

  golem.activeAction = {
    type: 'skill',
    skillId,
    recipeId,
    progressMs: 0,
  };
  return { ok: true };
}

export function getActiveGolemQueueItem(state) {
  const golem = ensureGolemState(state);
  const q = golem.actionQueue;
  if (!q?.activeItemId) return null;
  return q.items.find((item) => item.id === q.activeItemId) || null;
}

export function addGolemQueueItem(state, { skillId, recipeId, mode = 'count', targetCount = 50 }, gameData) {
  const golem = ensureGolemState(state);
  if (!golem.unlocked || golem.level < 1) {
    return { ok: false, reason: 'golem_locked' };
  }
  const recipe = gameData?.recipes?.[recipeId];
  if (!recipe || recipe.skillId !== skillId) {
    return { ok: false, reason: 'invalid_recipe' };
  }
  const q = golem.actionQueue;
  if (q.items.length >= GOLEM_MAX_QUEUE_ITEMS) {
    return { ok: false, reason: 'queue_full' };
  }
  const normalizedMode = ['count', 'max', 'infinite'].includes(mode) ? mode : 'count';
  const normalizedTarget =
    normalizedMode === 'count' ? Math.max(1, Math.min(999999, Math.floor(Number(targetCount) || 1))) : null;

  const item = {
    id: `gq_${q.nextQueueUid++}`,
    skillId,
    recipeId,
    mode: normalizedMode,
    targetCount: normalizedTarget,
    completedCount: 0,
    status: 'pending',
    lastError: null,
  };
  q.items.push(item);
  return { ok: true, item };
}

export function updateGolemQueueItem(state, queueItemId, patch = {}) {
  const golem = ensureGolemState(state);
  const item = golem.actionQueue.items.find((it) => it.id === queueItemId);
  if (!item) return { ok: false, reason: 'not_found' };

  if (patch.mode && ['count', 'max', 'infinite'].includes(patch.mode)) {
    item.mode = patch.mode;
    if (item.mode !== 'count') {
      item.targetCount = null;
    } else if (!item.targetCount || item.targetCount < 1) {
      item.targetCount = 50;
    }
  }
  if (patch.targetCount !== undefined && item.mode === 'count') {
    item.targetCount = Math.max(1, Math.min(999999, Math.floor(Number(patch.targetCount) || 1)));
  }
  if (patch.resetProgress) {
    item.completedCount = 0;
    item.status = 'pending';
    item.lastError = null;
  }
  return { ok: true, item };
}

export function removeGolemQueueItem(state, queueItemId, gameData) {
  const golem = ensureGolemState(state);
  const q = golem.actionQueue;
  const idx = q.items.findIndex((it) => it.id === queueItemId);
  if (idx === -1) return { ok: false, reason: 'not_found' };

  const wasActive = q.activeItemId === queueItemId;
  q.items.splice(idx, 1);

  if (wasActive) {
    q.activeItemId = null;
    if (q.items.length > 0 && gameData) {
      const next = activateNextRunnableGolemItem(state, idx, gameData);
      if (!next.ok) stopGolemAction(state);
    } else {
      stopGolemAction(state);
    }
  }
  return { ok: true };
}

export function moveGolemQueueItem(state, queueItemId, direction) {
  const golem = ensureGolemState(state);
  const items = golem.actionQueue.items;
  const idx = items.findIndex((it) => it.id === queueItemId);
  if (idx === -1) return { ok: false, reason: 'not_found' };
  const targetIdx = direction === 'up' ? idx - 1 : idx + 1;
  if (targetIdx < 0 || targetIdx >= items.length) return { ok: false, reason: 'out_of_bounds' };
  const [moved] = items.splice(idx, 1);
  items.splice(targetIdx, 0, moved);
  return { ok: true };
}

export function setGolemQueueLoop(state, enabled) {
  const golem = ensureGolemState(state);
  golem.actionQueue.loop = Boolean(enabled);
  return { ok: true, loop: golem.actionQueue.loop };
}

export function clearGolemQueue(state) {
  const golem = ensureGolemState(state);
  if (golem.actionQueue.activeItemId) {
    stopGolemAction(state);
  }
  golem.actionQueue.items = [];
  golem.actionQueue.activeItemId = null;
  return { ok: true };
}

function activateNextRunnableGolemItem(state, startIndex, gameData) {
  const golem = ensureGolemState(state);
  const q = golem.actionQueue;
  const len = q.items.length;
  if (len === 0) return { ok: false, reason: 'queue_empty', skipped: [] };

  const skipped = [];
  const checkAndActivate = (item) => {
    const check = canRunSkillRecipe(state, item.skillId, item.recipeId, gameData);
    if (!check.ok) {
      item.status = 'skipped';
      item.lastError = check.reason;
      skipped.push({ item, reason: check.reason });
      return false;
    }
    item.status = 'running';
    item.lastError = null;
    q.activeItemId = item.id;
    startGolemSkillAction(state, item.skillId, item.recipeId, gameData, { keepQueueActive: true });
    return true;
  };

  for (let i = Math.max(0, startIndex); i < len; i += 1) {
    const item = q.items[i];
    if (item.status === 'completed') continue;
    if (checkAndActivate(item)) {
      return { ok: true, item, skipped, looped: false };
    }
  }

  if (q.loop) {
    for (const it of q.items) {
      it.completedCount = 0;
      it.status = 'pending';
      it.lastError = null;
    }
    for (let i = 0; i < len; i += 1) {
      const item = q.items[i];
      if (checkAndActivate(item)) {
        return { ok: true, item, skipped, looped: true };
      }
    }
  }

  return { ok: false, reason: skipped.length > 0 ? 'queue_blocked' : 'queue_finished', skipped };
}

export function startGolemQueue(state, gameData) {
  const golem = ensureGolemState(state);
  if (!golem.unlocked || golem.level < 1) {
    return { ok: false, reason: 'golem_locked' };
  }
  const q = golem.actionQueue;
  if (q.items.length === 0) {
    return { ok: false, reason: 'queue_empty' };
  }

  const hasRunnable = q.items.some((it) => it.status === 'pending' || it.status === 'running');
  if (!hasRunnable) {
    for (const it of q.items) {
      it.completedCount = 0;
      it.status = 'pending';
      it.lastError = null;
    }
  }

  const res = activateNextRunnableGolemItem(state, 0, gameData);
  if (!res.ok) {
    stopGolemAction(state);
  }
  return res;
}

export function advanceGolemQueueAfterItem(state, currentItemId, finishStatus, reason, gameData) {
  const golem = ensureGolemState(state);
  const q = golem.actionQueue;
  const idx = q.items.findIndex((it) => it.id === currentItemId);
  if (idx === -1) {
    stopGolemAction(state);
    return { switched: false, stoppedReason: 'queue_finished', nextItem: null, skipped: [] };
  }
  const current = q.items[idx];
  current.status = finishStatus;
  current.lastError = finishStatus === 'skipped' ? reason : null;
  q.activeItemId = null;

  const next = activateNextRunnableGolemItem(state, idx + 1, gameData);
  if (next.ok) {
    return {
      switched: true,
      nextItem: next.item,
      looped: next.looped,
      skipped: next.skipped,
      stoppedReason: null,
    };
  }
  stopGolemAction(state);
  return {
    switched: false,
    nextItem: null,
    looped: false,
    skipped: next.skipped,
    stoppedReason: next.reason,
  };
}

/**
 * 魔偶線上每幀推進（與玩家動作獨立並行，不吃公共池里程碑與技能秘藥）
 */
export function tickGolem(state, dtMs, gameData, rng = Math.random) {
  const result = {
    completions: 0,
    xpGained: 0,
    levelsGained: 0,
    gainedItems: {},
    consumedItems: {},
    stoppedReason: null,
    queueEvents: [],
    completedSkills: {},
  };

  const golem = ensureGolemState(state);
  if (!golem.unlocked || golem.level < 1 || golem.activeAction.type !== 'skill' || dtMs <= 0) {
    return result;
  }

  let remainingMs = dtMs;
  const MAX_STEPS = 200;
  let guard = 0;

  while (remainingMs > 0 && golem.activeAction.type === 'skill' && guard < MAX_STEPS) {
    guard += 1;
    const { skillId, recipeId } = golem.activeAction;
    const recipe = gameData.recipes[recipeId];
    if (!recipe) {
      stopGolemAction(state);
      result.stoppedReason = 'invalid_recipe';
      break;
    }

    const qItem = getActiveGolemQueueItem(state);
    const check = canRunSkillRecipe(state, skillId, recipeId, gameData);
    if (!check.ok) {
      if (qItem) {
        const isMaxDone =
          qItem.mode === 'max' &&
          qItem.completedCount > 0 &&
          (check.reason === 'insufficient_inputs' || check.reason === 'inventory_full');
        const adv = advanceGolemQueueAfterItem(
          state,
          qItem.id,
          isMaxDone ? 'completed' : 'skipped',
          check.reason,
          gameData
        );
        result.queueEvents.push({
          type: isMaxDone ? 'completed' : 'skipped',
          recipeId,
          reason: check.reason,
          nextRecipeId: adv.nextItem?.recipeId || null,
          looped: adv.looped,
        });
        if (!adv.switched) {
          result.stoppedReason = adv.stoppedReason;
          break;
        }
        continue;
      }
      stopGolemAction(state);
      result.stoppedReason = check.reason;
      break;
    }

    const actionTimeMs = getGolemActionTimeMs(state, recipe);
    const neededMs = Math.max(0, actionTimeMs - golem.activeAction.progressMs);

    if (remainingMs < neededMs) {
      golem.activeAction.progressMs += remainingMs;
      remainingMs = 0;
      break;
    }

    remainingMs -= neededMs;
    golem.activeAction.progressMs = 0;

    for (const input of recipe.inputs || []) {
      removeStackable(state, input.itemId, input.qty);
      result.consumedItems[input.itemId] = (result.consumedItems[input.itemId] || 0) + input.qty;
    }

    for (const output of recipe.outputs || []) {
      if (output.chance < 1.0 && rng() >= output.chance) continue;
      const itemDef = gameData.items[output.itemId];
      if (!itemDef) continue;
      if (itemDef.stackable) {
        if (addStackable(state, output.itemId, output.qty)) {
          result.gainedItems[output.itemId] = (result.gainedItems[output.itemId] || 0) + output.qty;
        }
      } else {
        for (let i = 0; i < output.qty; i += 1) {
          if (addEquipmentInstance(state, output.itemId)) {
            result.gainedItems[output.itemId] = (result.gainedItems[output.itemId] || 0) + 1;
          }
        }
      }
    }

    const xpRes = addSkillXp(state, skillId, recipe.xp);
    addRecipeMasteryXp(state, skillId, recipeId, recipe.masteryXp);

    result.completions += 1;
    result.xpGained += recipe.xp;
    result.levelsGained += xpRes.levelsGained;
    result.completedSkills[skillId] = (result.completedSkills[skillId] || 0) + 1;

    if (qItem) {
      qItem.completedCount += 1;
      if (qItem.mode === 'count' && qItem.completedCount >= qItem.targetCount) {
        const adv = advanceGolemQueueAfterItem(state, qItem.id, 'completed', null, gameData);
        result.queueEvents.push({
          type: 'completed',
          recipeId,
          nextRecipeId: adv.nextItem?.recipeId || null,
          looped: adv.looped,
        });
        if (!adv.switched) {
          result.stoppedReason = adv.stoppedReason;
          break;
        }
      }
    }
  }

  return result;
}

function sampleBinomialLocal(trials, chance, rng) {
  if (trials <= 0 || chance <= 0) return 0;
  if (chance >= 1) return trials;
  if (trials <= 200) {
    let successes = 0;
    for (let i = 0; i < trials; i += 1) {
      if (rng() < chance) successes += 1;
    }
    return successes;
  }
  const mean = trials * chance;
  const stdDev = Math.sqrt(trials * chance * (1 - chance));
  const u1 = Math.max(1e-12, rng());
  const u2 = rng();
  const z = Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
  return Math.max(0, Math.min(trials, Math.round(mean + z * stdDev)));
}

function calcOfflineGolemLimit(state, recipe, effectiveMs, gameData, maxTargetCount = Infinity) {
  const golem = ensureGolemState(state);
  const actionTimeMs = getGolemActionTimeMs(state, recipe);
  const totalTimeMs = effectiveMs + (golem.activeAction.progressMs || 0);
  const timeLimitCount = Math.floor(totalTimeMs / actionTimeMs);

  let inputLimitCount = Infinity;
  for (const input of recipe.inputs || []) {
    const owned = getItemCount(state, input.itemId);
    inputLimitCount = Math.min(inputLimitCount, Math.floor(owned / input.qty));
  }

  const usedSlots = getUsedInventorySlots(state);
  const capacity = state.inventory.capacity;
  let newStackableSlotsNeeded = 0;
  let equipOutputsPerAction = 0;
  const seenNewStackables = new Set();

  for (const output of recipe.outputs || []) {
    const itemDef = gameData.items[output.itemId];
    if (!itemDef) continue;
    if (itemDef.stackable) {
      if (getItemCount(state, output.itemId) === 0 && !seenNewStackables.has(output.itemId)) {
        seenNewStackables.add(output.itemId);
        newStackableSlotsNeeded += 1;
      }
    } else {
      equipOutputsPerAction += output.qty;
    }
  }

  const candidateMax = Math.min(timeLimitCount, inputLimitCount, maxTargetCount);
  if (candidateMax <= 0) {
    let reason = null;
    if (maxTargetCount <= 0) reason = 'target_reached';
    else if (inputLimitCount <= 0) reason = 'insufficient_inputs';
    return { completions: 0, actionTimeMs, stoppedReason: reason };
  }

  let freedIfExhausted = 0;
  if (Number.isFinite(inputLimitCount) && candidateMax === inputLimitCount) {
    for (const input of recipe.inputs || []) {
      const owned = getItemCount(state, input.itemId);
      if (owned > 0 && owned === input.qty * inputLimitCount) {
        freedIfExhausted += 1;
      }
    }
  }

  const baseFreeSlots = capacity - usedSlots;

  if (equipOutputsPerAction === 0) {
    if (baseFreeSlots >= newStackableSlotsNeeded) {
      let stoppedReason = null;
      if (
        Number.isFinite(maxTargetCount) &&
        candidateMax === maxTargetCount &&
        maxTargetCount <= timeLimitCount &&
        maxTargetCount <= inputLimitCount
      ) {
        stoppedReason = 'target_reached';
      } else if (Number.isFinite(inputLimitCount) && candidateMax === inputLimitCount && inputLimitCount < timeLimitCount) {
        stoppedReason = 'insufficient_inputs';
      }
      return { completions: candidateMax, actionTimeMs, stoppedReason };
    }
    if (
      Number.isFinite(inputLimitCount) &&
      candidateMax === inputLimitCount &&
      baseFreeSlots + freedIfExhausted >= newStackableSlotsNeeded
    ) {
      const stoppedReason =
        Number.isFinite(maxTargetCount) && candidateMax === maxTargetCount ? 'target_reached' : 'insufficient_inputs';
      return { completions: candidateMax, actionTimeMs, stoppedReason };
    }
    return { completions: 0, actionTimeMs, stoppedReason: 'inventory_full' };
  }

  const availableWithoutFree = baseFreeSlots - newStackableSlotsNeeded;
  let equipSlotLimitCount = availableWithoutFree >= 0 ? Math.floor(availableWithoutFree / equipOutputsPerAction) : 0;
  if (Number.isFinite(inputLimitCount) && candidateMax === inputLimitCount) {
    const availableWithFree = baseFreeSlots + freedIfExhausted - newStackableSlotsNeeded;
    if (availableWithFree >= inputLimitCount * equipOutputsPerAction) {
      equipSlotLimitCount = Math.max(equipSlotLimitCount, inputLimitCount);
    }
  }

  const completions = Math.max(0, Math.min(timeLimitCount, inputLimitCount, equipSlotLimitCount, maxTargetCount));
  let stoppedReason = null;
  if (Number.isFinite(maxTargetCount) && completions === maxTargetCount) {
    stoppedReason = 'target_reached';
  } else if (completions < Math.min(timeLimitCount, maxTargetCount)) {
    stoppedReason = inputLimitCount <= equipSlotLimitCount ? 'insufficient_inputs' : 'inventory_full';
  }
  return { completions, actionTimeMs, stoppedReason };
}

function applyOfflineGolemCompletions(state, recipe, completions, gameData, rng, golemSummary) {
  if (completions <= 0) return { xpGained: 0, levelsGained: 0 };

  for (const input of recipe.inputs || []) {
    const totalNeed = input.qty * completions;
    removeStackable(state, input.itemId, totalNeed);
    golemSummary.consumedItems[input.itemId] = (golemSummary.consumedItems[input.itemId] || 0) + totalNeed;
  }

  for (const output of recipe.outputs || []) {
    const procs = sampleBinomialLocal(completions, output.chance, rng);
    const totalQty = procs * output.qty;
    if (totalQty <= 0) continue;

    const itemDef = gameData.items[output.itemId];
    if (!itemDef) continue;

    if (itemDef.stackable) {
      if (addStackable(state, output.itemId, totalQty)) {
        golemSummary.gainedItems[output.itemId] = (golemSummary.gainedItems[output.itemId] || 0) + totalQty;
      } else {
        golemSummary.lostItems[output.itemId] = (golemSummary.lostItems[output.itemId] || 0) + totalQty;
      }
    } else {
      let added = 0;
      for (let i = 0; i < totalQty; i += 1) {
        if (addEquipmentInstance(state, output.itemId)) added += 1;
        else break;
      }
      if (added > 0) {
        golemSummary.gainedItems[output.itemId] = (golemSummary.gainedItems[output.itemId] || 0) + added;
      }
      if (added < totalQty) {
        golemSummary.lostItems[output.itemId] = (golemSummary.lostItems[output.itemId] || 0) + (totalQty - added);
      }
    }
  }

  const totalXp = recipe.xp * completions;
  const totalMasteryXp = recipe.masteryXp * completions;
  const xpRes = addSkillXp(state, recipe.skillId, totalXp);
  addRecipeMasteryXp(state, recipe.skillId, recipe.id, totalMasteryXp);

  golemSummary.xpGained += totalXp;
  golemSummary.levelsGained += xpRes.levelsGained;
  golemSummary.completions += completions;
  return { xpGained: totalXp, levelsGained: xpRes.levelsGained };
}

/**
 * 魔偶離線進度結算（與玩家主動作並行計算，獨立於公共池與技能秘藥）
 */
export function calculateOfflineGolemProgress(state, effectiveMs, gameData, rng = Math.random) {
  const golem = ensureGolemState(state);
  const golemSummary = {
    active: false,
    actionName: '',
    completions: 0,
    xpGained: 0,
    levelsGained: 0,
    gainedItems: {},
    lostItems: {},
    consumedItems: {},
    stoppedReason: null,
    usedQueue: false,
    queueSteps: [],
  };

  if (!golem.unlocked || golem.level < 1 || golem.activeAction.type !== 'skill' || effectiveMs <= 0) {
    return golemSummary;
  }

  golemSummary.active = true;
  const initialQueueItem = getActiveGolemQueueItem(state);

  if (!initialQueueItem) {
    const recipe = gameData.recipes[golem.activeAction.recipeId];
    if (!recipe) {
      stopGolemAction(state);
      return golemSummary;
    }
    golemSummary.actionName = recipe.name;
    const { completions, actionTimeMs, stoppedReason } = calcOfflineGolemLimit(state, recipe, effectiveMs, gameData);
    golemSummary.stoppedReason = stoppedReason;
    applyOfflineGolemCompletions(state, recipe, completions, gameData, rng, golemSummary);

    if (stoppedReason) {
      stopGolemAction(state);
    } else {
      const totalTimeMs = effectiveMs + (golem.activeAction.progressMs || 0);
      golem.activeAction.progressMs = totalTimeMs - completions * actionTimeMs;
    }
    return golemSummary;
  }

  golemSummary.usedQueue = true;
  let remainingMs = effectiveMs;
  const MAX_SEGMENTS = 3000;
  let segments = 0;
  let zeroProgressStreak = 0;
  const isLoopMode = Boolean(golem.actionQueue.loop);
  const mergedByRecipe = new Map();

  const recordStep = ({ recipe, completions, durationMs, xpGained, levelsGained, status, reason = null }) => {
    if (isLoopMode) {
      const existing = mergedByRecipe.get(recipe.id);
      if (existing) {
        existing.completions += completions;
        existing.durationMs += durationMs;
        existing.xpGained += xpGained;
        existing.levelsGained += levelsGained;
        if (completions > 0) existing.runs += 1;
        existing.status = status;
        existing.reason = reason;
        return;
      }
      const entry = {
        recipeId: recipe.id,
        skillId: recipe.skillId,
        recipeName: recipe.name,
        completions,
        durationMs,
        xpGained,
        levelsGained,
        runs: completions > 0 ? 1 : 0,
        status,
        reason,
      };
      mergedByRecipe.set(recipe.id, entry);
      golemSummary.queueSteps.push(entry);
      return;
    }
    golemSummary.queueSteps.push({
      recipeId: recipe.id,
      skillId: recipe.skillId,
      recipeName: recipe.name,
      completions,
      durationMs,
      xpGained,
      levelsGained,
      runs: 1,
      status,
      reason,
    });
  };

  while (remainingMs > 0 && golem.activeAction.type === 'skill' && segments < MAX_SEGMENTS) {
    segments += 1;
    const qItem = getActiveGolemQueueItem(state);
    if (!qItem) break;

    const recipe = gameData.recipes[qItem.recipeId];
    if (!recipe) {
      const adv = advanceGolemQueueAfterItem(state, qItem.id, 'skipped', 'invalid_recipe', gameData);
      if (!adv.switched) {
        golemSummary.stoppedReason = adv.stoppedReason;
        break;
      }
      continue;
    }

    const preCheck = canRunSkillRecipe(state, qItem.skillId, qItem.recipeId, gameData);
    if (!preCheck.ok) {
      zeroProgressStreak += 1;
      const isMaxDone =
        qItem.mode === 'max' &&
        qItem.completedCount > 0 &&
        (preCheck.reason === 'insufficient_inputs' || preCheck.reason === 'inventory_full');
      if (!isMaxDone) {
        recordStep({
          recipe,
          completions: 0,
          durationMs: 0,
          xpGained: 0,
          levelsGained: 0,
          status: 'skipped',
          reason: preCheck.reason,
        });
      }
      if (zeroProgressStreak > (golem.actionQueue.items.length || 1)) {
        stopGolemAction(state);
        golemSummary.stoppedReason = 'queue_blocked';
        break;
      }
      const adv = advanceGolemQueueAfterItem(
        state,
        qItem.id,
        isMaxDone ? 'completed' : 'skipped',
        preCheck.reason,
        gameData
      );
      if (!adv.switched) {
        golemSummary.stoppedReason = adv.stoppedReason;
        break;
      }
      continue;
    }

    const maxTarget = qItem.mode === 'count' ? Math.max(0, qItem.targetCount - qItem.completedCount) : Infinity;
    if (maxTarget === 0) {
      const adv = advanceGolemQueueAfterItem(state, qItem.id, 'completed', null, gameData);
      if (!adv.switched) {
        golemSummary.stoppedReason = adv.stoppedReason;
        break;
      }
      continue;
    }

    const prevProgressMs = golem.activeAction.progressMs || 0;
    const { completions, actionTimeMs, stoppedReason } = calcOfflineGolemLimit(
      state,
      recipe,
      remainingMs,
      gameData,
      maxTarget
    );

    let segXp = 0;
    let segLevels = 0;
    if (completions > 0) {
      zeroProgressStreak = 0;
      const res = applyOfflineGolemCompletions(state, recipe, completions, gameData, rng, golemSummary);
      segXp = res.xpGained;
      segLevels = res.levelsGained;
      qItem.completedCount += completions;
    }

    const hitTarget = qItem.mode === 'count' && qItem.completedCount >= qItem.targetCount;
    if (hitTarget) {
      const usedMs = Math.max(0, Math.min(remainingMs, completions * actionTimeMs - prevProgressMs));
      remainingMs -= usedMs;
      recordStep({
        recipe,
        completions,
        durationMs: usedMs,
        xpGained: segXp,
        levelsGained: segLevels,
        status: 'completed',
      });
      const adv = advanceGolemQueueAfterItem(state, qItem.id, 'completed', null, gameData);
      if (!adv.switched) {
        golemSummary.stoppedReason = adv.stoppedReason;
        break;
      }
      continue;
    }

    if (stoppedReason === 'insufficient_inputs' || stoppedReason === 'inventory_full') {
      const usedMs = Math.max(0, Math.min(remainingMs, completions * actionTimeMs - prevProgressMs));
      remainingMs -= usedMs;
      if (completions === 0) zeroProgressStreak += 1;
      const isMaxDone = qItem.mode === 'max' && qItem.completedCount > 0;
      recordStep({
        recipe,
        completions,
        durationMs: usedMs,
        xpGained: segXp,
        levelsGained: segLevels,
        status: isMaxDone ? 'completed' : 'skipped',
        reason: stoppedReason,
      });
      if (zeroProgressStreak > (golem.actionQueue.items.length || 1)) {
        stopGolemAction(state);
        golemSummary.stoppedReason = 'queue_blocked';
        break;
      }
      const adv = advanceGolemQueueAfterItem(
        state,
        qItem.id,
        isMaxDone ? 'completed' : 'skipped',
        stoppedReason,
        gameData
      );
      if (!adv.switched) {
        golemSummary.stoppedReason = adv.stoppedReason;
        break;
      }
      continue;
    }

    const totalTimeMs = remainingMs + prevProgressMs;
    golem.activeAction.progressMs = totalTimeMs - completions * actionTimeMs;
    recordStep({
      recipe,
      completions,
      durationMs: remainingMs,
      xpGained: segXp,
      levelsGained: segLevels,
      status: 'in_progress',
    });
    remainingMs = 0;
    break;
  }

  golemSummary.actionName =
    golemSummary.queueSteps.length > 1
      ? `魔偶佇列（${golemSummary.queueSteps.length} 項）`
      : golemSummary.queueSteps[0]?.recipeName || '魔偶佇列';
  return golemSummary;
}
