import {
  MAX_LEVEL,
  MASTERY_POOL_RATIO,
  BAG_EXPAND_STEP,
  BAG_MAX_CAPACITY,
  xpForNextLevel,
  masteryXpForNextLevel,
  getMasterySpeedBonus,
  getMasteryPoolBonuses,
  getActivePotionDef,
  getPotionSkillSpeedBonus,
  getGearSkillSpeedBonus,
  getBagExpandCost,
  calcActionTimeMs,
  derivePlayerStats,
} from './formulas.js';

export {
  BAG_EXPAND_STEP,
  BAG_MAX_CAPACITY,
  derivePlayerStats,
  calcActionTimeMs,
  xpForNextLevel,
  masteryXpForNextLevel,
  getMasteryPoolBonuses,
  getActivePotionDef,
  getGearSkillSpeedBonus,
  getBagExpandCost,
};

const EQUIP_SLOTS = ['weapon', 'head', 'body', 'hands', 'feet', 'accessory'];
export const DEFAULT_LOADOUT_COUNT = 3;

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

function isPlainEquipInst(inst) {
  return !inst?.affixes || inst.affixes.length === 0;
}

/**
 * 檢查倉庫內（未穿戴）是否已有同款無詞綴裝備
 */
function hasPlainBagEquip(state, itemId, excludeUid = null) {
  const equippedSet = getEquippedUidSet(state);
  for (const [uid, inst] of Object.entries(state.inventory?.equipmentInstances || {})) {
    if (uid === excludeUid || equippedSet.has(uid)) continue;
    if (inst && inst.itemId === itemId && isPlainEquipInst(inst)) {
      return true;
    }
  }
  return false;
}

/**
 * 計算倉庫已佔用格數（規格 4.2 + V0.2.1 同款無詞綴裝備共用 1 格）：
 * - stackables 中數量 > 0 的獨立 itemId 各佔 1 格
 * - equipmentInstances 中未穿戴的「無詞綴同款裝備」合併共用 1 格，有詞綴者各自佔 1 格（穿在身上不佔格）
 */
export function getUsedInventorySlots(state, overrideEquippedSet = null) {
  let used = 0;
  for (const qty of Object.values(state.inventory.stackables)) {
    if (qty > 0) used += 1;
  }
  const equippedSet = overrideEquippedSet || getEquippedUidSet(state);
  const plainEquipIds = new Set();
  for (const [uid, inst] of Object.entries(state.inventory.equipmentInstances)) {
    if (!inst || equippedSet.has(uid)) continue;
    if (isPlainEquipInst(inst)) {
      if (!plainEquipIds.has(inst.itemId)) {
        plainEquipIds.add(inst.itemId);
        used += 1;
      }
    } else {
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
 * 新增一件裝備實例至倉庫（同款無詞綴裝備已在倉庫中時不額外佔格）
 */
export function addEquipmentInstance(state, itemId) {
  const needsSlot = !hasPlainBagEquip(state, itemId);
  if (needsSlot && getFreeInventorySlots(state) < 1) return null;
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
 * 卸下裝備至倉庫（若倉庫已有同款無詞綴裝備不額外佔格，否則檢查空餘格位）
 */
export function unequipSlot(state, slot, gameData) {
  const uid = state.player.equipped[slot];
  if (!uid) return { ok: false, reason: 'slot_empty' };
  const inst = state.inventory.equipmentInstances[uid];
  const needsSlot = !inst || !isPlainEquipInst(inst) || !hasPlainBagEquip(state, inst.itemId, uid);
  if (needsSlot && getFreeInventorySlots(state) < 1) {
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
 * 消耗金幣擴充倉庫上限（每次 +10 格，最高 200 格）
 */
export function expandInventoryCapacity(state) {
  const cost = getBagExpandCost(state.inventory.capacity);
  if (cost === null) {
    return { ok: false, reason: 'max_capacity', cost: 0, newCapacity: state.inventory.capacity };
  }
  if ((state.progression.gold || 0) < cost) {
    return { ok: false, reason: 'insufficient_gold', cost, newCapacity: state.inventory.capacity };
  }
  state.progression.gold -= cost;
  state.inventory.capacity = Math.min(BAG_MAX_CAPACITY, state.inventory.capacity + BAG_EXPAND_STEP);
  return { ok: true, cost, newCapacity: state.inventory.capacity };
}

/**
 * 取得所有配裝套組中記錄的裝備 UID 集合（避免清理重複裝備時誤刪套組裝備）
 */
export function getLoadoutProtectedUids(state) {
  const set = new Set();
  for (const loadout of state.player?.loadouts || []) {
    for (const uid of Object.values(loadout?.equipped || {})) {
      if (uid) set.add(uid);
    }
  }
  return set;
}

/**
 * 批次賣出倉庫中同款無詞綴裝備（優先賣出未被套組綁定的複本）
 */
export function sellPlainEquipmentBatch(state, itemId, qty, gameData) {
  const equippedSet = getEquippedUidSet(state);
  const protectedSet = getLoadoutProtectedUids(state);
  const candidates = Object.entries(state.inventory.equipmentInstances)
    .filter(([uid, inst]) => inst && !equippedSet.has(uid) && inst.itemId === itemId && isPlainEquipInst(inst))
    .map(([uid]) => uid);

  // 未被套組綁定的排前面先賣
  candidates.sort((a, b) => Number(protectedSet.has(a)) - Number(protectedSet.has(b)));
  const sellCount = Math.min(candidates.length, Math.max(0, Math.floor(qty)));
  if (sellCount <= 0) return { ok: false, reason: 'none', soldCount: 0, goldGained: 0 };

  const price = gameData.items[itemId]?.sellPrice || 0;
  for (let i = 0; i < sellCount; i += 1) {
    delete state.inventory.equipmentInstances[candidates[i]];
  }
  const goldGained = price * sellCount;
  state.progression.gold += goldGained;
  return { ok: true, soldCount: sellCount, goldGained };
}

/**
 * 一鍵售出多餘的重複無詞綴裝備（已穿戴該款則售出未綁定套組的全部備份；未穿戴則至少保留 1 件）
 */
export function sellDuplicateEquipment(state, gameData) {
  const equippedSet = getEquippedUidSet(state);
  const protectedSet = getLoadoutProtectedUids(state);
  const wornItemIds = new Set();
  for (const uid of equippedSet) {
    const inst = state.inventory.equipmentInstances[uid];
    if (inst?.itemId) wornItemIds.add(inst.itemId);
  }

  const byItemId = new Map();
  for (const [uid, inst] of Object.entries(state.inventory.equipmentInstances)) {
    if (!inst || equippedSet.has(uid) || !isPlainEquipInst(inst)) continue;
    if (!byItemId.has(inst.itemId)) byItemId.set(inst.itemId, []);
    byItemId.get(inst.itemId).push(uid);
  }

  let soldCount = 0;
  let goldGained = 0;
  for (const [itemId, uids] of byItemId) {
    const keepTotal = wornItemIds.has(itemId) ? 0 : 1;
    if (uids.length <= keepTotal) continue;
    // 未被套組綁定的優先賣出，套組綁定者保留
    const sellable = uids.filter((u) => !protectedSet.has(u));
    const protectedCount = uids.length - sellable.length;
    const needToKeepFromSellable = Math.max(0, keepTotal - protectedCount);
    const toSellCount = Math.max(0, sellable.length - needToKeepFromSellable);
    if (toSellCount <= 0) continue;

    const price = gameData.items[itemId]?.sellPrice || 0;
    for (let i = 0; i < toSellCount; i += 1) {
      delete state.inventory.equipmentInstances[sellable[i]];
      soldCount += 1;
      goldGained += price;
    }
  }

  if (soldCount === 0) return { ok: false, reason: 'none', soldCount: 0, goldGained: 0 };
  state.progression.gold += goldGained;
  return { ok: true, soldCount, goldGained };
}

/**
 * 確保玩家擁有預設的 3 套自訂配裝套組
 */
export function ensureLoadouts(state) {
  if (!state.player) return [];
  if (!Array.isArray(state.player.loadouts) || state.player.loadouts.length === 0) {
    state.player.loadouts = Array.from({ length: DEFAULT_LOADOUT_COUNT }, (_, idx) => ({
      id: `set_${idx + 1}`,
      name: `套組 ${idx + 1}`,
      equipped: { weapon: null, head: null, body: null, hands: null, feet: null, accessory: null },
      itemIds: { weapon: null, head: null, body: null, hands: null, feet: null, accessory: null },
      includeConsumables: true,
      foodItemId: null,
      potionItemId: null,
      ammoItemId: null,
    }));
  }
  return state.player.loadouts;
}

/**
 * 將目前穿戴的 6 部位裝備（與口糧／秘藥／彈藥）儲存至指定配裝套組
 */
export function saveCurrentToLoadout(state, loadoutId, gameData) {
  const loadouts = ensureLoadouts(state);
  const target = loadouts.find((l) => l.id === loadoutId);
  if (!target) return { ok: false, reason: 'not_found' };

  const nextEquipped = {};
  const nextItemIds = {};
  for (const slot of EQUIP_SLOTS) {
    const uid = state.player.equipped?.[slot] || null;
    const inst = uid ? state.inventory.equipmentInstances[uid] : null;
    nextEquipped[slot] = inst ? uid : null;
    nextItemIds[slot] = inst && gameData?.items?.[inst.itemId] ? inst.itemId : null;
  }

  target.equipped = nextEquipped;
  target.itemIds = nextItemIds;
  target.foodItemId = state.player.foodSlot?.itemId || null;
  target.potionItemId = state.player.potionSlot?.itemId || null;
  target.ammoItemId = state.player.ammoSlot?.itemId || null;
  state.player.activeLoadoutId = loadoutId;
  return { ok: true, loadout: target };
}

/**
 * 切換至指定配裝套組（支援共用裝備與同款自動替補；不額外爆倉）
 */
export function applyLoadout(state, loadoutId, gameData) {
  const loadouts = ensureLoadouts(state);
  const target = loadouts.find((l) => l.id === loadoutId);
  if (!target) return { ok: false, reason: 'not_found' };

  const instances = state.inventory.equipmentInstances || {};
  const nextEquipped = {};
  const usedUids = new Set();
  let equippedCount = 0;
  let missingCount = 0;

  for (const slot of EQUIP_SLOTS) {
    const savedUid = target.equipped?.[slot] || null;
    const savedItemId = target.itemIds?.[slot] || null;
    let resolvedUid = null;

    if (savedUid && instances[savedUid] && !usedUids.has(savedUid)) {
      const def = gameData.items[instances[savedUid].itemId];
      if (def?.equipment?.slot === slot) {
        resolvedUid = savedUid;
      }
    }

    if (!resolvedUid && savedItemId) {
      for (const [uid, inst] of Object.entries(instances)) {
        if (!inst || usedUids.has(uid)) continue;
        if (inst.itemId === savedItemId && gameData.items[inst.itemId]?.equipment?.slot === slot) {
          resolvedUid = uid;
          break;
        }
      }
    }

    if (resolvedUid) {
      nextEquipped[slot] = resolvedUid;
      usedUids.add(resolvedUid);
      equippedCount += 1;
    } else {
      nextEquipped[slot] = null;
      if (savedUid || savedItemId) missingCount += 1;
    }
  }

  // 驗證切換後倉庫格數不會超過上限
  const projectedUsed = getUsedInventorySlots(state, usedUids);
  if (projectedUsed > state.inventory.capacity) {
    return { ok: false, reason: 'inventory_full', loadout: target };
  }

  state.player.equipped = nextEquipped;
  state.player.activeLoadoutId = loadoutId;

  if (target.includeConsumables !== false) {
    if (target.foodItemId && gameData.items[target.foodItemId]?.consumable?.healAmount) {
      state.player.foodSlot.itemId = target.foodItemId;
    } else if (target.foodItemId === null) {
      state.player.foodSlot.itemId = null;
    }

    const desiredPot =
      target.potionItemId && gameData.items[target.potionItemId]?.consumable?.potion ? target.potionItemId : null;
    if ((state.player.potionSlot?.itemId || null) !== desiredPot) {
      setPotionSlot(state, desiredPot, gameData);
    }

    if ('ammoItemId' in target) {
      const desiredAmmo =
        target.ammoItemId && gameData.items[target.ammoItemId]?.consumable?.ammo ? target.ammoItemId : null;
      setAmmoSlot(state, desiredAmmo, gameData);
    }
  }

  const derived = derivePlayerStats(state, gameData);
  if (state.player.hp > derived.maxHp) {
    state.player.hp = derived.maxHp;
  }

  return { ok: true, loadout: target, equippedCount, missingCount };
}

export function renameLoadout(state, loadoutId, newName) {
  const loadouts = ensureLoadouts(state);
  const target = loadouts.find((l) => l.id === loadoutId);
  if (!target) return { ok: false, reason: 'not_found' };
  const cleaned = String(newName || '').trim().slice(0, 16);
  if (!cleaned) return { ok: false, reason: 'empty_name' };
  target.name = cleaned;
  return { ok: true, loadout: target };
}

export function setLoadoutIncludeConsumables(state, loadoutId, enabled) {
  const loadouts = ensureLoadouts(state);
  const target = loadouts.find((l) => l.id === loadoutId);
  if (!target) return { ok: false, reason: 'not_found' };
  target.includeConsumables = Boolean(enabled);
  return { ok: true, loadout: target };
}

export function clearLoadout(state, loadoutId) {
  const loadouts = ensureLoadouts(state);
  const target = loadouts.find((l) => l.id === loadoutId);
  if (!target) return { ok: false, reason: 'not_found' };
  target.equipped = { weapon: null, head: null, body: null, hands: null, feet: null, accessory: null };
  target.itemIds = { weapon: null, head: null, body: null, hands: null, feet: null, accessory: null };
  target.foodItemId = null;
  target.potionItemId = null;
  target.ammoItemId = null;
  if (state.player.activeLoadoutId === loadoutId) {
    state.player.activeLoadoutId = null;
  }
  return { ok: true, loadout: target };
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
 * 加工前檢查倉庫容量（規格 4.2 滿倉防死鎖規則 + V0.2.1 同款無詞綴裝備共用格位）：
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
  const countedNewPlainEquip = new Set();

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
    } else if (!hasPlainBagEquip(state, output.itemId) && !countedNewPlainEquip.has(output.itemId)) {
      countedNewPlainEquip.add(output.itemId);
      neededSlots += 1;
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
 * 取得單次配方動作耗時（毫秒，含單項熟練度＋公共池 10% 加速＋裝備加速＋秘藥加速）
 */
export function getRecipeActionTimeMs(state, recipe, gameData = null) {
  const mastery = state.skills[recipe.skillId]?.mastery?.[recipe.id] || { level: 1, xp: 0 };
  const masteryBonus = getMasterySpeedBonus(mastery.level);
  const poolBonus = gameData ? getMasteryPoolBonuses(state, recipe.skillId, gameData).speedBonus : 0;
  const gearBonus = gameData ? getGearSkillSpeedBonus(state, gameData) : 0;
  const potionBonus = gameData ? getPotionSkillSpeedBonus(state, gameData) : 0;
  return calcActionTimeMs(recipe.baseTimeMs, masteryBonus + poolBonus, gearBonus, potionBonus);
}

/**
 * 設定或清除秘藥槽（切換新秘藥且倉庫有庫存時自動開啟 1 瓶裝填次數）
 */
export function setPotionSlot(state, itemId, gameData) {
  if (!state.player.potionSlot) {
    state.player.potionSlot = { itemId: null, remainingCharges: 0 };
  }
  if (!itemId) {
    state.player.potionSlot = { itemId: null, remainingCharges: 0 };
    const derived = derivePlayerStats(state, gameData);
    if (state.player.hp > derived.maxHp) state.player.hp = derived.maxHp;
    return { ok: true, itemId: null, remainingCharges: 0 };
  }

  const itemDef = gameData.items[itemId];
  const potion = itemDef?.consumable?.potion;
  if (!potion) return { ok: false, reason: 'not_potion' };

  const sameItem = state.player.potionSlot.itemId === itemId;
  if (!sameItem) {
    state.player.potionSlot = { itemId, remainingCharges: 0 };
  }
  if ((state.player.potionSlot.remainingCharges || 0) <= 0 && getItemCount(state, itemId) > 0) {
    removeStackable(state, itemId, 1);
    state.player.potionSlot.remainingCharges = potion.charges;
  }

  const derived = derivePlayerStats(state, gameData);
  if (state.player.hp > derived.maxHp) state.player.hp = derived.maxHp;
  return {
    ok: true,
    itemId,
    remainingCharges: state.player.potionSlot.remainingCharges,
  };
}

/**
 * 設定或清除彈藥／符文槽（供遠程弓箭／魔法符文使用）
 */
export function setAmmoSlot(state, itemId, gameData) {
  if (!state.player.ammoSlot) {
    state.player.ammoSlot = { itemId: null };
  }
  if (!itemId) {
    state.player.ammoSlot = { itemId: null };
    return { ok: true, itemId: null };
  }
  const itemDef = gameData?.items?.[itemId];
  if (!itemDef?.consumable?.ammo) {
    return { ok: false, reason: 'not_ammo' };
  }
  state.player.ammoSlot = { itemId };
  return { ok: true, itemId, style: itemDef.consumable.ammo.style };
}

/**
 * 消耗秘藥使用次數（依 scope 過濾；歸零自動從倉庫補充下一瓶）
 */
export function consumePotionCharges(state, scopeNeeded, count, gameData) {
  const result = { usedCharges: 0, bottlesConsumed: 0, exhausted: false, itemId: null };
  if (!(count > 0)) return result;

  const slot = state.player?.potionSlot;
  if (!slot?.itemId) return result;
  const itemDef = gameData?.items?.[slot.itemId];
  const potion = itemDef?.consumable?.potion;
  if (!potion) return result;
  if (potion.scope !== scopeNeeded && potion.scope !== 'all') return result;

  result.itemId = slot.itemId;
  let need = Math.floor(count);

  while (need > 0) {
    if ((slot.remainingCharges || 0) <= 0) {
      if (getItemCount(state, slot.itemId) > 0) {
        removeStackable(state, slot.itemId, 1);
        slot.remainingCharges = potion.charges;
        result.bottlesConsumed += 1;
      } else {
        result.exhausted = true;
        break;
      }
    }
    const take = Math.min(need, slot.remainingCharges);
    slot.remainingCharges -= take;
    need -= take;
    result.usedCharges += take;

    if (slot.remainingCharges === 0) {
      if (getItemCount(state, slot.itemId) > 0) {
        removeStackable(state, slot.itemId, 1);
        slot.remainingCharges = potion.charges;
        result.bottlesConsumed += 1;
      } else {
        result.exhausted = true;
      }
    }
  }

  return result;
}

/**
 * 計算將某配方熟練度提升 N 級所需的熟練公共池 XP（上限 MAX_LEVEL）
 */
export function calcMasteryLevelUpCost(masteryEntry, levels = 1) {
  const startLevel = Math.max(1, Math.min(MAX_LEVEL, Math.floor(masteryEntry?.level || 1)));
  const startXp = Math.max(0, masteryEntry?.xp || 0);
  const want = Math.max(1, Math.floor(levels || 1));
  const levelsToGain = Math.min(want, MAX_LEVEL - startLevel);
  if (levelsToGain <= 0) {
    return { levelsToGain: 0, costXp: 0, targetLevel: startLevel };
  }

  let costXp = Math.max(1, masteryXpForNextLevel(startLevel) - startXp);
  for (let i = 1; i < levelsToGain; i += 1) {
    costXp += masteryXpForNextLevel(startLevel + i);
  }
  return {
    levelsToGain,
    costXp,
    targetLevel: startLevel + levelsToGain,
  };
}

/**
 * 消耗技能熟練公共池 XP，為指定配方提升 1 級或多級熟練度（支援里程碑安全線保護）
 */
export function spendMasteryPoolOnRecipe(
  state,
  skillId,
  recipeId,
  gameData,
  { levels = 1, respectSafeFloor = false } = {}
) {
  const recipe = gameData?.recipes?.[recipeId];
  if (!recipe || recipe.skillId !== skillId) {
    return { ok: false, reason: 'invalid_recipe' };
  }
  const skill = state.skills?.[skillId];
  if (!skill) return { ok: false, reason: 'invalid_skill' };

  const entry = getRecipeMastery(state, skillId, recipeId);
  if (entry.level >= MAX_LEVEL) {
    return { ok: false, reason: 'max_level' };
  }

  const { levelsToGain, costXp, targetLevel } = calcMasteryLevelUpCost(entry, levels);
  if (levelsToGain <= 0) {
    return { ok: false, reason: 'max_level' };
  }

  const poolBefore = skill.masteryPoolXp || 0;
  if (poolBefore < costXp) {
    return { ok: false, reason: 'insufficient_pool', needed: costXp };
  }

  const bonusesBefore = getMasteryPoolBonuses(state, skillId, gameData);
  const poolAfter = Math.max(0, poolBefore - costXp);
  const willDropBelowMilestone = Boolean(
    bonusesBefore.activeMilestone && poolAfter < bonusesBefore.safeFloorXp
  );

  if (respectSafeFloor && willDropBelowMilestone) {
    return {
      ok: false,
      reason: 'below_milestone',
      needed: costXp,
      safeSpendableXp: bonusesBefore.safeSpendableXp,
      droppedMilestone: bonusesBefore.activeMilestone.label,
    };
  }

  skill.masteryPoolXp = poolAfter;
  entry.level = targetLevel;
  entry.xp = 0;

  return {
    ok: true,
    newMasteryLevel: entry.level,
    levelsGained: levelsToGain,
    spentXp: costXp,
    droppedMilestone: willDropBelowMilestone ? bonusesBefore.activeMilestone.label : null,
  };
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

export const MAX_QUEUE_LENGTH = 20;
export const QUEUE_MODES = ['count', 'max', 'infinite'];
const LIFE_SKILL_SET = new Set(['mining', 'foraging', 'smithing', 'cooking', 'alchemy']);

/**
 * 確保 state.actionQueue 存在且結構完整
 */
export function ensureActionQueue(state) {
  if (!state.actionQueue || typeof state.actionQueue !== 'object') {
    state.actionQueue = {
      nextId: 1,
      loop: false,
      activeItemId: null,
      items: [],
    };
  }
  if (!Array.isArray(state.actionQueue.items)) state.actionQueue.items = [];
  if (typeof state.actionQueue.nextId !== 'number' || state.actionQueue.nextId < 1) {
    state.actionQueue.nextId = 1;
  }
  state.actionQueue.loop = Boolean(state.actionQueue.loop);
  return state.actionQueue;
}

/**
 * 檢查指定生活技能配方目前是否可執行
 */
export function canRunSkillRecipe(state, skillId, recipeId, gameData) {
  const recipe = gameData.recipes[recipeId];
  if (!recipe || recipe.skillId !== skillId || !LIFE_SKILL_SET.has(skillId)) {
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
  return { ok: true, recipe };
}

/**
 * 計算配方效率與瓶頸指標（供 UI 顯示 /hr、原料可做次數與升級所需時間）
 */
export function calcRecipeMetrics(state, recipe, gameData = null) {
  const actionTimeMs = getRecipeActionTimeMs(state, recipe, gameData);
  const poolBonuses = gameData ? getMasteryPoolBonuses(state, recipe.skillId, gameData) : { xpMultiplier: 1 };
  const effectiveXp = Math.round(recipe.xp * poolBonuses.xpMultiplier);
  const actionsPerHour = 3600000 / actionTimeMs;
  const xpPerHour = actionsPerHour * effectiveXp;

  let inputLimit = null;
  if (recipe.inputs && recipe.inputs.length > 0) {
    inputLimit = Infinity;
    for (const inp of recipe.inputs) {
      const owned = getItemCount(state, inp.itemId);
      inputLimit = Math.min(inputLimit, Math.floor(owned / inp.qty));
    }
    if (!Number.isFinite(inputLimit)) inputLimit = 0;
  }
  const maxDurationMs = inputLimit !== null ? inputLimit * actionTimeMs : null;

  const skill = state.skills[recipe.skillId];
  let actionsToNextLevel = 0;
  let timeToNextLevelMs = 0;
  if (skill && skill.level < MAX_LEVEL && effectiveXp > 0) {
    const xpRemain = Math.max(0, xpForNextLevel(skill.level) - skill.xp);
    actionsToNextLevel = Math.ceil(xpRemain / effectiveXp);
    timeToNextLevelMs = actionsToNextLevel * actionTimeMs;
  }

  return {
    actionTimeMs,
    effectiveXp,
    actionsPerHour,
    xpPerHour,
    inputLimit,
    maxDurationMs,
    actionsToNextLevel,
    timeToNextLevelMs,
  };
}

/**
 * 取得目前正在執行的佇列項目（若非由佇列驅動則回傳 null）
 */
export function getActiveQueueItem(state) {
  const queue = state.actionQueue;
  if (!queue || !queue.activeItemId || state.activeAction?.type !== 'skill') {
    return null;
  }
  return queue.items.find((item) => item.id === queue.activeItemId) || null;
}

/**
 * 新增生活技能配方至動作佇列
 */
export function addQueueItem(state, { skillId, recipeId, mode = 'count', targetCount = 10 }, gameData) {
  const queue = ensureActionQueue(state);
  const recipe = gameData.recipes[recipeId];
  if (!recipe || recipe.skillId !== skillId || !LIFE_SKILL_SET.has(skillId)) {
    return { ok: false, reason: 'invalid_recipe' };
  }
  if (!state.progression.unlockedLayers.includes(recipe.layerId)) {
    return { ok: false, reason: 'layer_locked' };
  }
  if (queue.items.length >= MAX_QUEUE_LENGTH) {
    return { ok: false, reason: 'queue_full' };
  }

  const normalizedMode = QUEUE_MODES.includes(mode) ? mode : 'count';
  const normalizedTarget =
    normalizedMode === 'count'
      ? Math.max(1, Math.min(999999, Math.floor(Number(targetCount) || 1)))
      : null;

  const item = {
    id: `q_${queue.nextId++}`,
    skillId,
    recipeId,
    mode: normalizedMode,
    targetCount: normalizedTarget,
    completedCount: 0,
    lastSkipReason: null,
  };
  queue.items.push(item);
  return { ok: true, item };
}

/**
 * 修改佇列項目的模式或目標次數
 */
export function updateQueueItem(state, itemId, { mode, targetCount }) {
  const queue = ensureActionQueue(state);
  const item = queue.items.find((q) => q.id === itemId);
  if (!item) return { ok: false, reason: 'not_found' };

  if (mode !== undefined && QUEUE_MODES.includes(mode)) {
    item.mode = mode;
  }
  if (item.mode === 'count') {
    const raw = targetCount !== undefined ? targetCount : item.targetCount || 10;
    item.targetCount = Math.max(1, Math.min(999999, Math.floor(Number(raw) || 1)));
  } else {
    item.targetCount = null;
  }
  item.lastSkipReason = null;
  return { ok: true, item };
}

/**
 * 移動佇列項目順序（direction: -1 上移 / +1 下移）
 */
export function moveQueueItem(state, itemId, direction) {
  const queue = ensureActionQueue(state);
  const idx = queue.items.findIndex((q) => q.id === itemId);
  if (idx === -1) return { ok: false, reason: 'not_found' };
  const targetIdx = idx + (direction < 0 ? -1 : 1);
  if (targetIdx < 0 || targetIdx >= queue.items.length) {
    return { ok: false, reason: 'out_of_bounds' };
  }
  const [moved] = queue.items.splice(idx, 1);
  queue.items.splice(targetIdx, 0, moved);
  return { ok: true };
}

/**
 * 切換佇列循環開關
 */
export function setQueueLoop(state, enabled) {
  const queue = ensureActionQueue(state);
  queue.loop = Boolean(enabled);
  return { ok: true, loop: queue.loop };
}

/**
 * 清空佇列（若目前正在跑佇列則同步停止）
 */
export function clearQueue(state) {
  const queue = ensureActionQueue(state);
  if (queue.activeItemId) {
    stopAction(state);
  }
  queue.items = [];
  queue.activeItemId = null;
  return { ok: true };
}

/**
 * 內部共用：在指定候選索引順序中啟動第一個可執行的佇列項目
 */
function activateFirstRunnableFromIndices(state, indices, gameData) {
  const queue = ensureActionQueue(state);
  const events = [];
  for (const idx of indices) {
    const cand = queue.items[idx];
    if (!cand) continue;
    const check = canRunSkillRecipe(state, cand.skillId, cand.recipeId, gameData);
    if (check.ok) {
      cand.lastSkipReason = null;
      if (cand.mode === 'count' && cand.completedCount >= cand.targetCount) {
        cand.completedCount = 0;
      }
      state.activeAction = {
        type: 'skill',
        skillId: cand.skillId,
        recipeId: cand.recipeId,
        monsterId: null,
        progressMs: 0,
        combatState: null,
      };
      queue.activeItemId = cand.id;
      events.push({
        type: 'switched',
        itemId: cand.id,
        skillId: cand.skillId,
        recipeId: cand.recipeId,
      });
      return { switched: true, item: cand, events };
    }
    cand.lastSkipReason = check.reason;
    events.push({
      type: 'skipped',
      itemId: cand.id,
      skillId: cand.skillId,
      recipeId: cand.recipeId,
      reason: check.reason,
    });
  }
  return { switched: false, item: null, events };
}

/**
 * 啟動動作佇列（遇原料不足／滿倉／等級不足自動跳下一項，全部無法執行才停機）
 */
export function startQueue(state, gameData, startFromItemId = null) {
  const queue = ensureActionQueue(state);
  if (queue.items.length === 0) {
    return { ok: false, reason: 'queue_empty', events: [] };
  }

  let startIdx = 0;
  if (startFromItemId) {
    const found = queue.items.findIndex((q) => q.id === startFromItemId);
    if (found >= 0) startIdx = found;
  }

  const indices = [];
  for (let i = startIdx; i < queue.items.length; i += 1) indices.push(i);
  if (queue.loop || startIdx > 0) {
    for (let i = 0; i < startIdx; i += 1) indices.push(i);
  }

  const act = activateFirstRunnableFromIndices(state, indices, gameData);
  if (act.switched) {
    return { ok: true, item: act.item, events: act.events };
  }

  stopAction(state);
  return { ok: false, reason: 'queue_blocked', events: act.events };
}

/**
 * 移除佇列項目；若剛好移除正在執行中的項目，自動切到下一個可執行項目
 */
export function removeQueueItem(state, itemId, gameData) {
  const queue = ensureActionQueue(state);
  const idx = queue.items.findIndex((q) => q.id === itemId);
  if (idx === -1) return { ok: false, reason: 'not_found' };

  const wasActive = queue.activeItemId === itemId;
  queue.items.splice(idx, 1);

  if (wasActive) {
    queue.activeItemId = null;
    if (queue.items.length === 0) {
      stopAction(state);
    } else {
      const indices = [];
      for (let i = idx; i < queue.items.length; i += 1) indices.push(i);
      for (let i = 0; i < idx; i += 1) indices.push(i);
      const act = activateFirstRunnableFromIndices(state, indices, gameData);
      if (!act.switched) {
        stopAction(state);
      }
    }
  }
  return { ok: true };
}

/**
 * 當佇列中某項目完成目標或遇阻時，推進至下一個可執行項目（供線上 tick 與離線結算共用）
 */
export function advanceQueueAfterItem(state, finishedItemId, outcome, skipReason, gameData) {
  const queue = ensureActionQueue(state);
  const events = [];
  const idx = queue.items.findIndex((q) => q.id === finishedItemId);

  if (idx === -1) {
    stopAction(state);
    events.push({ type: 'queue_finished' });
    return { switched: false, item: null, stoppedReason: 'queue_finished', events };
  }

  const item = queue.items[idx];
  let nextStartIdx = idx;

  if (outcome === 'completed') {
    events.push({
      type: 'completed',
      itemId: item.id,
      skillId: item.skillId,
      recipeId: item.recipeId,
    });
    if (queue.loop) {
      item.completedCount = 0;
      item.lastSkipReason = null;
      nextStartIdx = (idx + 1) % queue.items.length;
    } else {
      queue.items.splice(idx, 1);
      nextStartIdx = idx;
    }
  } else {
    item.lastSkipReason = skipReason || 'blocked';
    events.push({
      type: 'skipped',
      itemId: item.id,
      skillId: item.skillId,
      recipeId: item.recipeId,
      reason: item.lastSkipReason,
    });
    if (queue.loop) {
      nextStartIdx = (idx + 1) % queue.items.length;
    } else {
      nextStartIdx = idx + 1;
    }
  }

  if (queue.items.length === 0) {
    stopAction(state);
    events.push({ type: 'queue_finished' });
    return { switched: false, item: null, stoppedReason: 'queue_finished', events };
  }

  const indices = [];
  if (queue.loop) {
    const count = outcome === 'skipped' ? queue.items.length - 1 : queue.items.length;
    for (let offset = 0; offset < count; offset += 1) {
      indices.push((nextStartIdx + offset) % queue.items.length);
    }
  } else {
    for (let i = nextStartIdx; i < queue.items.length; i += 1) {
      indices.push(i);
    }
    // 非循環模式若剛完成一項且前面曾有項目因缺料被略過，回頭檢查一次（例如先補完原料再回頭做前面的鍛造）
    if (outcome === 'completed') {
      for (let i = 0; i < nextStartIdx; i += 1) {
        indices.push(i);
      }
    }
  }

  const act = activateFirstRunnableFromIndices(state, indices, gameData);
  events.push(...act.events);
  if (act.switched) {
    return { switched: true, item: act.item, stoppedReason: null, events };
  }

  stopAction(state);
  const stoppedReason = queue.items.length === 0 ? 'queue_finished' : 'queue_blocked';
  events.push({ type: stoppedReason });
  return { switched: false, item: null, stoppedReason, events };
}

/**
 * 開始一項生活技能動作（直接手動啟動，暫停佇列追蹤但不刪除佇列項目）
 */
export function startSkillAction(state, skillId, recipeId, gameData) {
  const check = canRunSkillRecipe(state, skillId, recipeId, gameData);
  if (!check.ok) {
    return { ok: false, reason: check.reason };
  }

  if (state.actionQueue) {
    state.actionQueue.activeItemId = null;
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
  if (state.actionQueue) {
    state.actionQueue.activeItemId = null;
  }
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
 * 推進生活技能線上 tick（支援佇列連續接續與剩餘時間延續，純邏輯，可注入 rng）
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
    completedRecipes: {},
    skillXpBySkill: {},
    levelsGainedBySkill: {},
    completionEffects: [],
    queueEvents: [],
  };

  if (state.activeAction.type !== 'skill' || dtMs <= 0) {
    return result;
  }

  let remainingMs = Math.floor(dtMs);
  const maxTransitions = Math.max(100, (state.actionQueue?.items?.length || 1) * 10);
  let transitions = 0;

  while (state.activeAction.type === 'skill' && transitions < maxTransitions) {
    transitions += 1;
    const activeQItem = getActiveQueueItem(state);
    const recipe = gameData.recipes[state.activeAction.recipeId];

    if (!recipe) {
      if (activeQItem) {
        const adv = advanceQueueAfterItem(state, activeQItem.id, 'skipped', 'invalid_recipe', gameData);
        result.queueEvents.push(...adv.events);
        if (!adv.switched) {
          result.stoppedReason = adv.stoppedReason;
          break;
        }
        continue;
      }
      stopAction(state);
      result.stoppedReason = 'invalid_recipe';
      break;
    }

    const preCheck = canRunSkillRecipe(state, recipe.skillId, recipe.id, gameData);
    if (!preCheck.ok) {
      if (activeQItem) {
        const isMaxDone =
          activeQItem.mode === 'max' &&
          activeQItem.completedCount > 0 &&
          (preCheck.reason === 'insufficient_inputs' || preCheck.reason === 'inventory_full');
        const adv = advanceQueueAfterItem(
          state,
          activeQItem.id,
          isMaxDone ? 'completed' : 'skipped',
          preCheck.reason,
          gameData
        );
        result.queueEvents.push(...adv.events);
        if (!adv.switched) {
          result.stoppedReason = adv.stoppedReason;
          break;
        }
        continue;
      }
      stopAction(state);
      result.stoppedReason = preCheck.reason;
      break;
    }

    if (remainingMs > 0) {
      state.activeAction.progressMs += remainingMs;
      remainingMs = 0;
    }

    let switchedInLoop = false;
    let tickRecipeGained = {};
    let tickRecipeXp = 0;
    let tickRecipeLevels = 0;
    let tickRecipeMasteryLevels = 0;
    let tickRecipeCompletions = 0;

    const flushRecipeEffect = () => {
      if (tickRecipeCompletions > 0) {
        result.completionEffects.push({
          skillId: recipe.skillId,
          recipeId: recipe.id,
          completions: tickRecipeCompletions,
          xpGained: tickRecipeXp,
          levelsGained: tickRecipeLevels,
          masteryLevelsGained: tickRecipeMasteryLevels,
          gainedItems: tickRecipeGained,
        });
        tickRecipeGained = {};
        tickRecipeXp = 0;
        tickRecipeLevels = 0;
        tickRecipeMasteryLevels = 0;
        tickRecipeCompletions = 0;
      }
    };

    while (state.activeAction.type === 'skill') {
      const actionTimeMs = getRecipeActionTimeMs(state, recipe, gameData);
      if (state.activeAction.progressMs < actionTimeMs) {
        break;
      }

      if (!hasRecipeInputs(state, recipe)) {
        flushRecipeEffect();
        if (activeQItem) {
          const carryMs = state.activeAction.progressMs;
          const isMaxDone = activeQItem.mode === 'max' && activeQItem.completedCount > 0;
          const adv = advanceQueueAfterItem(
            state,
            activeQItem.id,
            isMaxDone ? 'completed' : 'skipped',
            'insufficient_inputs',
            gameData
          );
          result.queueEvents.push(...adv.events);
          if (adv.switched) {
            remainingMs = carryMs;
            switchedInLoop = true;
          } else {
            result.stoppedReason = adv.stoppedReason;
          }
          break;
        }
        stopAction(state);
        result.stoppedReason = 'insufficient_inputs';
        break;
      }

      if (!canFitRecipeOutputs(state, recipe, gameData)) {
        flushRecipeEffect();
        if (activeQItem) {
          const carryMs = state.activeAction.progressMs;
          const isMaxDone = activeQItem.mode === 'max' && activeQItem.completedCount > 0;
          const adv = advanceQueueAfterItem(
            state,
            activeQItem.id,
            isMaxDone ? 'completed' : 'skipped',
            'inventory_full',
            gameData
          );
          result.queueEvents.push(...adv.events);
          if (adv.switched) {
            remainingMs = carryMs;
            switchedInLoop = true;
          } else {
            result.stoppedReason = adv.stoppedReason;
          }
          break;
        }
        stopAction(state);
        result.stoppedReason = 'inventory_full';
        break;
      }

      state.activeAction.progressMs -= actionTimeMs;

      const poolBonuses = getMasteryPoolBonuses(state, recipe.skillId, gameData);
      const canSafelyPreserve =
        (recipe.inputs?.length || 0) > 0 &&
        poolBonuses.preserveChance > 0 &&
        getFreeInventorySlots(state) >= 1 &&
        rng() < poolBonuses.preserveChance;

      if (!canSafelyPreserve) {
        for (const input of recipe.inputs || []) {
          removeStackable(state, input.itemId, input.qty);
          result.consumedItems[input.itemId] = (result.consumedItems[input.itemId] || 0) + input.qty;
        }
      }

      const doubled = poolBonuses.doubleChance > 0 && rng() < poolBonuses.doubleChance;
      const mult = doubled ? 2 : 1;

      for (const output of recipe.outputs || []) {
        const rolled = output.chance >= 1.0 || rng() < output.chance;
        if (!rolled) continue;

        const itemDef = gameData.items[output.itemId];
        if (!itemDef) continue;

        if (itemDef.stackable) {
          const totalOut = output.qty * mult;
          if (addStackable(state, output.itemId, totalOut)) {
            result.gainedItems[output.itemId] = (result.gainedItems[output.itemId] || 0) + totalOut;
            tickRecipeGained[output.itemId] = (tickRecipeGained[output.itemId] || 0) + totalOut;
          }
        } else {
          const totalCopies = output.qty * mult;
          for (let i = 0; i < totalCopies; i += 1) {
            const uid = addEquipmentInstance(state, output.itemId);
            if (uid) {
              result.gainedItems[output.itemId] = (result.gainedItems[output.itemId] || 0) + 1;
              tickRecipeGained[output.itemId] = (tickRecipeGained[output.itemId] || 0) + 1;
            }
          }
        }
      }

      const potRes = consumePotionCharges(state, 'skill', 1, gameData);
      if (potRes.bottlesConsumed > 0 && potRes.itemId) {
        result.consumedItems[potRes.itemId] = (result.consumedItems[potRes.itemId] || 0) + potRes.bottlesConsumed;
      }
      if (potRes.exhausted && potRes.itemId) {
        result.potionExhausted = potRes.itemId;
      }

      const xpGain = Math.round(recipe.xp * poolBonuses.xpMultiplier);
      const xpRes = addSkillXp(state, recipe.skillId, xpGain);
      const mastRes = addRecipeMasteryXp(state, recipe.skillId, recipe.id, recipe.masteryXp);

      result.completions += 1;
      result.xpGained += xpGain;
      result.levelsGained += xpRes.levelsGained;
      result.masteryLevelsGained += mastRes.masteryLevelsGained;
      result.completedRecipes[recipe.id] = (result.completedRecipes[recipe.id] || 0) + 1;
      result.skillXpBySkill[recipe.skillId] = (result.skillXpBySkill[recipe.skillId] || 0) + xpGain;
      if (xpRes.levelsGained > 0) {
        result.levelsGainedBySkill[recipe.skillId] =
          (result.levelsGainedBySkill[recipe.skillId] || 0) + xpRes.levelsGained;
      }

      tickRecipeCompletions += 1;
      tickRecipeXp += xpGain;
      tickRecipeLevels += xpRes.levelsGained;
      tickRecipeMasteryLevels += mastRes.masteryLevelsGained;

      if (activeQItem) {
        activeQItem.completedCount += 1;
        if (activeQItem.mode === 'count' && activeQItem.completedCount >= activeQItem.targetCount) {
          flushRecipeEffect();
          const carryMs = state.activeAction.progressMs;
          const adv = advanceQueueAfterItem(state, activeQItem.id, 'completed', null, gameData);
          result.queueEvents.push(...adv.events);
          if (adv.switched) {
            remainingMs = carryMs;
            switchedInLoop = true;
          } else {
            result.stoppedReason = adv.stoppedReason;
          }
          break;
        }
      }

      if (!hasRecipeInputs(state, recipe)) {
        flushRecipeEffect();
        if (activeQItem) {
          const carryMs = state.activeAction.progressMs;
          const isMaxDone = activeQItem.mode === 'max';
          const adv = advanceQueueAfterItem(
            state,
            activeQItem.id,
            isMaxDone ? 'completed' : 'skipped',
            'insufficient_inputs',
            gameData
          );
          result.queueEvents.push(...adv.events);
          if (adv.switched) {
            remainingMs = carryMs;
            switchedInLoop = true;
          } else {
            result.stoppedReason = adv.stoppedReason;
          }
          break;
        }
        stopAction(state);
        result.stoppedReason = 'insufficient_inputs';
        break;
      }

      if (!canFitRecipeOutputs(state, recipe, gameData)) {
        flushRecipeEffect();
        if (activeQItem) {
          const carryMs = state.activeAction.progressMs;
          const isMaxDone = activeQItem.mode === 'max';
          const adv = advanceQueueAfterItem(
            state,
            activeQItem.id,
            isMaxDone ? 'completed' : 'skipped',
            'inventory_full',
            gameData
          );
          result.queueEvents.push(...adv.events);
          if (adv.switched) {
            remainingMs = carryMs;
            switchedInLoop = true;
          } else {
            result.stoppedReason = adv.stoppedReason;
          }
          break;
        }
        stopAction(state);
        result.stoppedReason = 'inventory_full';
        break;
      }
    }

    flushRecipeEffect();

    if (!switchedInLoop) {
      break;
    }
  }

  return result;
}
