import {
  MAX_LEVEL,
  MASTERY_POOL_RATIO,
  xpForNextLevel,
  masteryXpForNextLevel,
  getMasterySpeedBonus,
  calcActionTimeMs,
  derivePlayerStats,
} from './formulas.js';

export { derivePlayerStats, calcActionTimeMs, xpForNextLevel, masteryXpForNextLevel };

/**
 * 取得目前已穿戴裝備的 UID 集合
 */
export function getEquippedUidSet(state) {
  const set = new Set();
  for (const uid of Object.values(state.player?.equipped || {})) {
    if (uid) set.add(uid);
  }
  return set;
}

/**
 * 計算倉庫已佔用格數（規格 4.2）：
 * - stackables 中數量 > 0 的獨立 itemId 各佔 1 格
 * - equipmentInstances 中未穿戴的實例各佔 1 格（穿在身上的不佔格）
 */
export function getUsedInventorySlots(state) {
  let used = 0;
  for (const qty of Object.values(state.inventory.stackables)) {
    if (qty > 0) used += 1;
  }
  const equippedSet = getEquippedUidSet(state);
  for (const uid of Object.keys(state.inventory.equipmentInstances)) {
    if (!equippedSet.has(uid)) {
      used += 1;
    }
  }
  return used;
}

export function getFreeInventorySlots(state) {
  return Math.max(0, state.inventory.capacity - getUsedInventorySlots(state));
}

export function getItemCount(state, itemId) {
  return state.inventory.stackables[itemId] || 0;
}

/**
 * 增加可堆疊物品（自動維護非負守恆）
 */
export function addStackable(state, itemId, qty) {
  if (!Number.isInteger(qty) || qty <= 0) return false;
  const current = state.inventory.stackables[itemId] || 0;
  if (current === 0 && getFreeInventorySlots(state) < 1) {
    return false;
  }
  state.inventory.stackables[itemId] = current + qty;
  return true;
}

/**
 * 扣除可堆疊物品（歸零立刻刪除該鍵，規格 4.2）
 */
export function removeStackable(state, itemId, qty) {
  if (!Number.isInteger(qty) || qty <= 0) return false;
  const current = state.inventory.stackables[itemId] || 0;
  if (current < qty) return false;
  const remaining = current - qty;
  if (remaining <= 0) {
    delete state.inventory.stackables[itemId];
  } else {
    state.inventory.stackables[itemId] = remaining;
  }
  return true;
}

/**
 * 新增一件裝備實例至倉庫（需有剩餘格位）
 */
export function addEquipmentInstance(state, itemId) {
  if (getFreeInventorySlots(state) < 1) return null;
  const uid = `eq_${state.inventory.nextEquipUid++}`;
  state.inventory.equipmentInstances[uid] = {
    uid,
    itemId,
    affixes: [],
  };
  return uid;
}

/**
 * 移除一件未穿戴的裝備實例
 */
export function removeEquipmentInstance(state, uid) {
  const equippedSet = getEquippedUidSet(state);
  if (equippedSet.has(uid)) return false;
  if (!state.inventory.equipmentInstances[uid]) return false;
  delete state.inventory.equipmentInstances[uid];
  return true;
}

/**
 * 穿戴倉庫中的裝備（若該槽位已有裝備，交換穿戴不額外佔格）
 */
export function equipItem(state, uid, gameData) {
  const inst = state.inventory.equipmentInstances[uid];
  if (!inst) return { ok: false, reason: 'not_found' };
  const itemDef = gameData.items[inst.itemId];
  if (!itemDef?.equipment) return { ok: false, reason: 'not_equipment' };

  const slot = itemDef.equipment.slot;
  if (state.player.equipped[slot] === uid) {
    return { ok: true, swappedUid: null };
  }
  const prevUid = state.player.equipped[slot] || null;
  state.player.equipped[slot] = uid;

  const derived = derivePlayerStats(state, gameData);
  if (state.player.hp > derived.maxHp) {
    state.player.hp = derived.maxHp;
  }
  return { ok: true, swappedUid: prevUid };
}

/**
 * 卸下裝備至倉庫（檢查是否有空餘格位）
 */
export function unequipSlot(state, slot, gameData) {
  const uid = state.player.equipped[slot];
  if (!uid) return { ok: false, reason: 'slot_empty' };
  if (getFreeInventorySlots(state) < 1) {
    return { ok: false, reason: 'inventory_full' };
  }
  state.player.equipped[slot] = null;
  const derived = derivePlayerStats(state, gameData);
  if (state.player.hp > derived.maxHp) {
    state.player.hp = derived.maxHp;
  }
  return { ok: true, uid };
}

/**
 * 販售堆疊物品或未穿戴裝備以換取金幣
 */
export function sellItem(state, { itemId = null, uid = null, qty = 1 }, gameData) {
  if (uid) {
    const inst = state.inventory.equipmentInstances[uid];
    if (!inst) return { ok: false, reason: 'not_found', goldGained: 0 };
    if (getEquippedUidSet(state).has(uid)) {
      return { ok: false, reason: 'equipped', goldGained: 0 };
    }
    const itemDef = gameData.items[inst.itemId];
    const price = itemDef?.sellPrice || 0;
    delete state.inventory.equipmentInstances[uid];
    state.progression.gold += price;
    return { ok: true, goldGained: price };
  }

  if (itemId) {
    const owned = getItemCount(state, itemId);
    const sellQty = Math.min(owned, Math.floor(qty));
    if (sellQty <= 0) return { ok: false, reason: 'insufficient_qty', goldGained: 0 };
    const itemDef = gameData.items[itemId];
    const price = (itemDef?.sellPrice || 0) * sellQty;
    removeStackable(state, itemId, sellQty);
    state.progression.gold += price;
    return { ok: true, goldGained: price, soldQty: sellQty };
  }

  return { ok: false, reason: 'invalid_args', goldGained: 0 };
}

/**
 * 檢查是否擁有足夠原料執行一次配方
 */
export function hasRecipeInputs(state, recipe) {
  const needed = new Map();
  for (const input of recipe.inputs || []) {
    needed.set(input.itemId, (needed.get(input.itemId) || 0) + input.qty);
  }
  for (const [itemId, qty] of needed) {
    if (getItemCount(state, itemId) < qty) return false;
  }
  return true;
}

/**
 * 加工前檢查倉庫容量（規格 4.2 滿倉防死鎖規則）：
 * 扣除「本輪剛好耗盡原料而釋出的格數」，再計算本輪產出最多需要的新格數。
 */
export function canFitRecipeOutputs(state, recipe, gameData) {
  const usedSlots = getUsedInventorySlots(state);
  let freedSlots = 0;

  const inputTotals = new Map();
  for (const input of recipe.inputs || []) {
    inputTotals.set(input.itemId, (inputTotals.get(input.itemId) || 0) + input.qty);
  }
  for (const [itemId, totalQty] of inputTotals) {
    const owned = getItemCount(state, itemId);
    if (owned > 0 && owned === totalQty) freedSlots += 1;
  }

  let neededSlots = 0;
  const countedNewStackables = new Set();

  for (const output of recipe.outputs || []) {
    const itemDef = gameData.items[output.itemId];
    if (!itemDef) continue;
    if (itemDef.stackable) {
      const currentlyOwned = getItemCount(state, output.itemId);
      const consumedCompletely = (recipe.inputs || []).some(
        (inp) => inp.itemId === output.itemId && currentlyOwned === (inputTotals.get(output.itemId) || 0)
      );
      if ((currentlyOwned === 0 || consumedCompletely) && !countedNewStackables.has(output.itemId)) {
        countedNewStackables.add(output.itemId);
        neededSlots += 1;
      }
    } else {
      neededSlots += output.qty;
    }
  }

  return usedSlots - freedSlots + neededSlots <= state.inventory.capacity;
}

/**
 * 取得某配方目前的熟練度紀錄
 */
export function getRecipeMastery(state, skillId, recipeId) {
  const skill = state.skills[skillId];
  if (!skill.mastery[recipeId]) {
    skill.mastery[recipeId] = { level: 1, xp: 0 };
  }
  return skill.mastery[recipeId];
}

/**
 * 取得單次配方動作耗時（毫秒）
 */
export function getRecipeActionTimeMs(state, recipe) {
  const mastery = state.skills[recipe.skillId]?.mastery?.[recipe.id] || { level: 1, xp: 0 };
  const masteryBonus = getMasterySpeedBonus(mastery.level);
  return calcActionTimeMs(recipe.baseTimeMs, masteryBonus, 0, 0);
}

/**
 * 增加技能經驗並處理升級
 */
export function addSkillXp(state, skillId, xpGain) {
  const skill = state.skills[skillId];
  if (!skill || xpGain <= 0) return { levelsGained: 0, newLevel: skill?.level ?? 1 };

  let levelsGained = 0;
  if (skill.level >= MAX_LEVEL) {
    return { levelsGained: 0, newLevel: MAX_LEVEL };
  }

  skill.xp += xpGain;
  while (skill.level < MAX_LEVEL) {
    const needed = xpForNextLevel(skill.level);
    if (skill.xp >= needed) {
      skill.xp -= needed;
      skill.level += 1;
      levelsGained += 1;
    } else {
      break;
    }
  }
  if (skill.level >= MAX_LEVEL) {
    skill.xp = 0;
  }

  return { levelsGained, newLevel: skill.level };
}

/**
 * 增加單項熟練度經驗，並將 25% 注入該技能的 masteryPoolXp（規格 4.1）
 */
export function addRecipeMasteryXp(state, skillId, recipeId, masteryXpGain) {
  const skill = state.skills[skillId];
  if (!skill || masteryXpGain <= 0) return { masteryLevelsGained: 0, poolGained: 0 };

  const entry = getRecipeMastery(state, skillId, recipeId);
  let masteryLevelsGained = 0;

  if (entry.level < MAX_LEVEL) {
    entry.xp += masteryXpGain;
    while (entry.level < MAX_LEVEL) {
      const needed = masteryXpForNextLevel(entry.level);
      if (entry.xp >= needed) {
        entry.xp -= needed;
        entry.level += 1;
        masteryLevelsGained += 1;
      } else {
        break;
      }
    }
    if (entry.level >= MAX_LEVEL) {
      entry.xp = 0;
    }
  }

  // 公共池照規格精確累積 25%（含小數），顯示時才取整；逐次 floor 會只剩約 20%
  const poolGained = masteryXpGain * MASTERY_POOL_RATIO;
  skill.masteryPoolXp = (skill.masteryPoolXp || 0) + poolGained;

  return { masteryLevelsGained, poolGained };
}

/**
 * 開始一項生活技能動作
 */
export function startSkillAction(state, skillId, recipeId, gameData) {
  const recipe = gameData.recipes[recipeId];
  if (!recipe || recipe.skillId !== skillId) {
    return { ok: false, reason: 'invalid_recipe' };
  }
  const skill = state.skills[skillId];
  if (!skill || skill.level < recipe.reqLevel) {
    return { ok: false, reason: 'level_too_low' };
  }
  if (!state.progression.unlockedLayers.includes(recipe.layerId)) {
    return { ok: false, reason: 'layer_locked' };
  }
  if (!hasRecipeInputs(state, recipe)) {
    return { ok: false, reason: 'insufficient_inputs' };
  }
  if (!canFitRecipeOutputs(state, recipe, gameData)) {
    return { ok: false, reason: 'inventory_full' };
  }

  state.activeAction = {
    type: 'skill',
    skillId,
    recipeId,
    monsterId: null,
    progressMs: 0,
    combatState: null,
  };
  return { ok: true };
}

/**
 * 停止目前所有掛機動作
 */
export function stopAction(state) {
  state.activeAction = {
    type: 'idle',
    skillId: null,
    recipeId: null,
    monsterId: null,
    progressMs: 0,
    combatState: null,
  };
}

/**
 * 推進生活技能線上 tick（純邏輯，可注入 rng）
 */
export function tickSkillAction(state, dtMs, gameData, rng = Math.random) {
  const result = {
    completions: 0,
    xpGained: 0,
    levelsGained: 0,
    masteryLevelsGained: 0,
    gainedItems: {},
    consumedItems: {},
    stoppedReason: null,
  };

  if (state.activeAction.type !== 'skill' || dtMs <= 0) {
    return result;
  }

  const recipe = gameData.recipes[state.activeAction.recipeId];
  if (!recipe) {
    stopAction(state);
    result.stoppedReason = 'invalid_recipe';
    return result;
  }

  if (!hasRecipeInputs(state, recipe)) {
    stopAction(state);
    result.stoppedReason = 'insufficient_inputs';
    return result;
  }
  if (!canFitRecipeOutputs(state, recipe, gameData)) {
    stopAction(state);
    result.stoppedReason = 'inventory_full';
    return result;
  }

  state.activeAction.progressMs += Math.floor(dtMs);

  while (state.activeAction.type === 'skill') {
    const actionTimeMs = getRecipeActionTimeMs(state, recipe);
    if (state.activeAction.progressMs < actionTimeMs) {
      break;
    }

    if (!hasRecipeInputs(state, recipe)) {
      stopAction(state);
      result.stoppedReason = 'insufficient_inputs';
      break;
    }
    if (!canFitRecipeOutputs(state, recipe, gameData)) {
      stopAction(state);
      result.stoppedReason = 'inventory_full';
      break;
    }

    state.activeAction.progressMs -= actionTimeMs;

    for (const input of recipe.inputs || []) {
      removeStackable(state, input.itemId, input.qty);
      result.consumedItems[input.itemId] = (result.consumedItems[input.itemId] || 0) + input.qty;
    }

    for (const output of recipe.outputs || []) {
      const rolled = output.chance >= 1.0 || rng() < output.chance;
      if (!rolled) continue;

      const itemDef = gameData.items[output.itemId];
      if (!itemDef) continue;

      if (itemDef.stackable) {
        if (addStackable(state, output.itemId, output.qty)) {
          result.gainedItems[output.itemId] = (result.gainedItems[output.itemId] || 0) + output.qty;
        }
      } else {
        for (let i = 0; i < output.qty; i += 1) {
          const uid = addEquipmentInstance(state, output.itemId);
          if (uid) {
            result.gainedItems[output.itemId] = (result.gainedItems[output.itemId] || 0) + 1;
          }
        }
      }
    }

    const xpRes = addSkillXp(state, recipe.skillId, recipe.xp);
    const mastRes = addRecipeMasteryXp(state, recipe.skillId, recipe.id, recipe.masteryXp);

    result.completions += 1;
    result.xpGained += recipe.xp;
    result.levelsGained += xpRes.levelsGained;
    result.masteryLevelsGained += mastRes.masteryLevelsGained;

    if (!hasRecipeInputs(state, recipe)) {
      stopAction(state);
      result.stoppedReason = 'insufficient_inputs';
      break;
    }
    if (!canFitRecipeOutputs(state, recipe, gameData)) {
      stopAction(state);
      result.stoppedReason = 'inventory_full';
      break;
    }
  }

  return result;
}
