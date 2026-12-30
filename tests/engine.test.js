import test from 'node:test';
import assert from 'node:assert/strict';

import { loadGameDataNode } from '../scripts/validateData.js';
import { validateGameData } from '../data/dataLoader.js';
import {
  xpForNextLevel,
  calcActionTimeMs,
  calcHitDamage,
  derivePlayerStats,
} from '../engine/formulas.js';
import {
  getUsedInventorySlots,
  getFreeInventorySlots,
  addStackable,
  addEquipmentInstance,
  equipItem,
  unequipSlot,
  canFitRecipeOutputs,
  startSkillAction,
  tickSkillAction,
} from '../engine/actionRunner.js';
import { startCombat, tickCombat } from '../engine/combatEngine.js';
import { calculateOfflineProgress } from '../engine/offlineCalc.js';
import {
  createInitialSaveState,
  exportSaveBase64,
  importSaveBase64,
  saveToLocalStorage,
  loadFromLocalStorage,
  migrateSaveState,
  pruneUnknownItems,
} from '../state/saveManager.js';
import { addRecipeMasteryXp } from '../engine/actionRunner.js';

const gameData = loadGameDataNode();

test('1. 靜態資料外鍵完整性驗證通過', () => {
  const res = validateGameData(gameData);
  assert.equal(res.valid, true, `外鍵驗證失敗: ${res.errors.join('; ')}`);
});

test('2. 核心數值公式符合規格書 4.1', () => {
  assert.equal(xpForNextLevel(1), Math.floor(80 * Math.pow(1, 1.35) + 40 * Math.pow(1.095, 1)));
  assert.equal(calcActionTimeMs(1000, 0.25, 0.5, 0.5), 400);
  assert.equal(calcActionTimeMs(3000, 0.1, 0, 0), 2700);
  assert.equal(calcHitDamage(10, 4), 8);
  assert.equal(calcHitDamage(2, 20), 1);
});

test('3. 倉庫容量守恆：穿戴裝備不佔格、歸零刪鍵、滿倉加工不死鎖', () => {
  const state = createInitialSaveState(1000);
  state.inventory.capacity = 3;

  addStackable(state, 'ore_crude_iron', 4);
  addStackable(state, 'wood_moss', 2);
  addStackable(state, 'mat_glow_shroom', 1);
  assert.equal(getUsedInventorySlots(state), 3);
  assert.equal(getFreeInventorySlots(state), 0);

  const recipe = gameData.recipes.smith_crude_iron_sword;
  assert.equal(canFitRecipeOutputs(state, recipe, gameData), true);

  const startRes = startSkillAction(state, 'smithing', 'smith_crude_iron_sword', gameData);
  assert.equal(startRes.ok, true);

  const tickRes = tickSkillAction(state, 4000, gameData, () => 0.1);
  assert.equal(tickRes.completions, 1);
  assert.equal(tickRes.stoppedReason, 'insufficient_inputs');
  assert.equal('ore_crude_iron' in state.inventory.stackables, false);
  assert.equal('wood_moss' in state.inventory.stackables, false);
  assert.equal(getUsedInventorySlots(state), 2);

  const swordUid = Object.keys(state.inventory.equipmentInstances)[0];
  assert.equal(equipItem(state, swordUid, gameData).ok, true);
  assert.equal(getUsedInventorySlots(state), 1);

  addStackable(state, 'ore_crude_iron', 1);
  addStackable(state, 'wood_moss', 1);
  assert.equal(getUsedInventorySlots(state), 3);
  assert.equal(unequipSlot(state, 'weapon', gameData).ok, false);

  assert.equal(state.skills.smithing.masteryPoolXp, 6.25); // 熟練度 25 × 25% 精確累積
});

test('4. 離線時鐘回撥防呆：時間歸零且不倒扣資源', () => {
  const state = createInitialSaveState(10_000);
  addStackable(state, 'ore_crude_iron', 10);
  startSkillAction(state, 'mining', 'mine_crude_iron', gameData);

  const summary = calculateOfflineProgress(state, 5_000, gameData);
  assert.equal(summary.clockRollback, true);
  assert.equal(summary.effectiveMs, 0);
  assert.equal(summary.completions, 0);
  assert.equal(state.inventory.stackables.ore_crude_iron, 10);
});

test('5. 離線生活技能 O(1) 結算：24h 上限、常態近似與資源無負數守恆', () => {
  const state = createInitialSaveState(0);
  startSkillAction(state, 'mining', 'mine_crude_iron', gameData);

  const summary = calculateOfflineProgress(state, 30 * 3600 * 1000, gameData, () => 0.5);
  assert.equal(summary.capped, true);
  assert.equal(summary.effectiveMs, 24 * 3600 * 1000);
  assert.equal(summary.completions, 28800);
  assert.equal(state.inventory.stackables.ore_crude_iron, 28800);
  assert.ok(state.skills.mining.level > 1);
});

test('6. 離線戰鬥安全線檢查：單擊過高直接撤退，口糧不足時安全撤退且無負數庫存', () => {
  const stateA = createInitialSaveState(0);
  stateA.player.foodSlot.autoEatThreshold = 0.15;
  startCombat(stateA, 'boss_moss_crab', gameData);
  const sumA = calculateOfflineProgress(stateA, 600_000, gameData, () => 0.5);
  assert.equal(sumA.retreated, true);
  assert.equal(sumA.retreatReason, 'lethal_hit_risk');
  assert.equal(sumA.kills, 0);
  assert.equal(stateA.activeAction.type, 'idle');

  const stateB = createInitialSaveState(0);
  const swordUid = addEquipmentInstance(stateB, 'eq_crude_iron_sword');
  equipItem(stateB, swordUid, gameData);
  addStackable(stateB, 'food_moss_stew', 2);
  stateB.player.foodSlot = { itemId: 'food_moss_stew', autoEatThreshold: 0.4 };
  startCombat(stateB, 'mon_moss_slime', gameData);

  const sumB = calculateOfflineProgress(stateB, 10 * 3600 * 1000, gameData, () => 0.5);
  assert.equal(sumB.retreated, true);
  assert.equal(sumB.retreatReason, 'low_food');
  assert.ok(sumB.kills > 0);
  assert.equal(stateB.inventory.stackables.food_moss_stew ?? 0, 0);
  assert.equal('food_moss_stew' in stateB.inventory.stackables, false);
});

test('7. 存檔 Base64 匯出匯入與 LocalStorage 讀寫', () => {
  const state = createInitialSaveState(123456);
  addStackable(state, 'ore_crude_iron', 42);
  state.progression.gold = 999;

  const b64 = exportSaveBase64(state);
  const restored = importSaveBase64(b64, 200000);
  assert.equal(restored.inventory.stackables.ore_crude_iron, 42);
  assert.equal(restored.progression.gold, 999);

  const mem = new Map();
  const fakeStorage = {
    getItem: (k) => (mem.has(k) ? mem.get(k) : null),
    setItem: (k, v) => mem.set(k, String(v)),
    removeItem: (k) => mem.delete(k),
  };
  saveToLocalStorage(state, fakeStorage, 123456);
  const loaded = loadFromLocalStorage(fakeStorage, 123456);
  assert.equal(loaded.inventory.stackables.ore_crude_iron, 42);
});

test('8. V0.1 驗收閉環模擬：空手起步 30 分鐘內擊敗「苔甲巨蟹」並解鎖第 2 層', () => {
  const state = createInitialSaveState(0);
  let elapsedMs = 0;
  const rng = () => 0.45;

  const runSkill = (skillId, recipeId, durationMs) => {
    const res = startSkillAction(state, skillId, recipeId, gameData);
    assert.equal(res.ok, true, `無法啟動 ${recipeId}: ${res.reason}`);
    tickSkillAction(state, durationMs, gameData, rng);
    elapsedMs += durationMs;
  };

  runSkill('mining', 'mine_crude_iron', 4 * 60 * 1000);
  runSkill('foraging', 'forage_moss_wood', 3 * 60 * 1000);
  runSkill('foraging', 'forage_glow_shroom', 3 * 60 * 1000);

  runSkill('smithing', 'smith_crude_iron_sword', 4000 * 3);
  runSkill('smithing', 'smith_moss_gloves', 3400 * 2);
  runSkill('smithing', 'smith_moss_boots', 3600 * 3);
  runSkill('smithing', 'smith_crude_iron_helm', 4200 * 4);
  runSkill('smithing', 'smith_crude_iron_plate', 4800 * 1);

  const equippedBySlot = new Set();
  for (const [uid, inst] of Object.entries(state.inventory.equipmentInstances)) {
    const slot = gameData.items[inst.itemId].equipment.slot;
    if (!equippedBySlot.has(slot)) {
      equipItem(state, uid, gameData);
      equippedBySlot.add(slot);
    }
  }
  assert.equal(equippedBySlot.size, 5);

  runSkill('cooking', 'cook_moss_stew', 2 * 60 * 1000);
  assert.ok((state.inventory.stackables.food_moss_stew || 0) >= 20);
  state.player.foodSlot = { itemId: 'food_moss_stew', autoEatThreshold: 0.45 };
  state.player.hp = derivePlayerStats(state, gameData).maxHp;

  assert.equal(startCombat(state, 'mon_moss_slime', gameData).ok, true);
  tickCombat(state, 4 * 60 * 1000, gameData, rng);
  elapsedMs += 4 * 60 * 1000;
  assert.ok(state.skills.combat.level >= 3);

  state.player.hp = derivePlayerStats(state, gameData).maxHp;
  assert.equal(startCombat(state, 'boss_moss_crab', gameData).ok, true);
  const bossRes = tickCombat(state, 2 * 60 * 1000, gameData, rng);
  elapsedMs += 2 * 60 * 1000;

  assert.ok(bossRes.kills >= 1, '應成功擊敗苔甲巨蟹');
  assert.equal(state.progression.defeatedBosses.includes('boss_moss_crab'), true);
  assert.equal(state.progression.unlockedLayers.includes('layer_2'), true);
  assert.ok(elapsedMs <= 30 * 60 * 1000, `總耗時應 <= 30 分鐘，實際為 ${(elapsedMs / 60000).toFixed(1)} 分鐘`);
});

test('9. 詳細戰鬥屬性：命中對抗迴避、防禦減傷、暴擊與四系屬性抵抗', () => {
  const state = createInitialSaveState(0);
  const baseStats = derivePlayerStats(state, gameData);
  assert.equal(baseStats.evasion, 0.05);
  assert.equal(baseStats.critChance, 0.05);
  assert.equal(baseStats.hazardResist.heat, 0);
  assert.equal(baseStats.hazardResist.toxin, 0);

  const bootsUid = addEquipmentInstance(state, 'eq_moss_boots');
  const vestUid = addEquipmentInstance(state, 'eq_moss_vest');
  equipItem(state, bootsUid, gameData);
  equipItem(state, vestUid, gameData);

  const geared = derivePlayerStats(state, gameData);
  assert.equal(geared.evasion, 0.15);
  assert.equal(geared.hazardResist.toxin, 15);
  assert.equal(geared.hazardResist.heat, 8);
  assert.equal(geared.defenseMitigation, Math.floor(0.5 * geared.defense));

  assert.equal(startCombat(state, 'mon_spore_beetle', gameData).ok, true);
  const dodgeRes = tickCombat(state, 3000, gameData, () => 0.9);
  assert.ok(dodgeRes.dodges >= 1, '應成功觸發玩家迴避');
  assert.equal(dodgeRes.damageTaken, 0);
});

test('10. 匯入存檔欄位驗證：異常值修正、uid 不撞號、雙槽不重複、未知物品清除', () => {
  const bad = createInitialSaveState(0);
  bad.progression.gold = 'x';
  bad.inventory.capacity = -5;
  bad.player.hp = 'abc';
  bad.skills.mining.level = 9999;
  bad.inventory.equipmentInstances = {
    eq_1: { uid: 'eq_1', itemId: 'eq_copper_blade', affixes: [] },
    eq_2: { uid: 'eq_2', itemId: 'not_a_real_item', affixes: [] },
  };
  bad.inventory.nextEquipUid = 1;
  bad.inventory.stackables = { ore_crude_iron: 3, ghost_item: 5 };
  bad.player.equipped.weapon = 'eq_1';
  bad.player.equipped.body = 'eq_1';

  const migrated = pruneUnknownItems(migrateSaveState(bad, 0), gameData);
  assert.equal(migrated.progression.gold, 0);
  assert.ok(migrated.inventory.capacity >= 1);
  assert.equal(typeof migrated.player.hp, 'number');
  assert.equal(migrated.skills.mining.level, 99);
  assert.equal(migrated.player.equipped.weapon, 'eq_1');
  assert.equal(migrated.player.equipped.body, null);
  assert.equal('eq_2' in migrated.inventory.equipmentInstances, false);
  assert.equal('ghost_item' in migrated.inventory.stackables, false);

  const newUid = addEquipmentInstance(migrated, 'eq_moss_boots');
  assert.notEqual(newUid, 'eq_1');
  assert.equal(migrated.inventory.equipmentInstances.eq_1.itemId, 'eq_copper_blade');
});

test('11. 熟練度公共池精確 25%（線上逐次累積不縮水）', () => {
  const state = createInitialSaveState(0);
  for (let i = 0; i < 100; i += 1) addRecipeMasteryXp(state, 'mining', 'mine_crude_iron', 10);
  assert.equal(state.skills.mining.masteryPoolXp, 250);
});

test('12. 離線戰鬥：沒帶口糧也能打到安全線、結算後 HP 反映承傷與進食', () => {
  const noFood = createInitialSaveState(0);
  const uidA = addEquipmentInstance(noFood, 'eq_crude_iron_sword');
  equipItem(noFood, uidA, gameData);
  startCombat(noFood, 'mon_moss_slime', gameData);
  const sumA = calculateOfflineProgress(noFood, 3600_000, gameData, () => 0.5);
  assert.ok(sumA.kills > 0, '沒帶口糧不應直接 0 擊殺撤退');

  const withFood = createInitialSaveState(0);
  const uidB = addEquipmentInstance(withFood, 'eq_crude_iron_sword');
  equipItem(withFood, uidB, gameData);
  addStackable(withFood, 'food_moss_stew', 50);
  withFood.player.foodSlot = { itemId: 'food_moss_stew', autoEatThreshold: 0.4 };
  startCombat(withFood, 'mon_moss_slime', gameData);
  withFood.player.hp = 50;
  const sumB = calculateOfflineProgress(withFood, 3600_000, gameData, () => 0.5);
  assert.ok(sumB.kills > 0);
  assert.notEqual(withFood.player.hp, 50);
  assert.ok(withFood.player.hp >= 1);
});

test('13. localStorage 不可用時存讀不丟錯', () => {
  const broken = {
    getItem() { throw new Error('denied'); },
    setItem() { throw new Error('quota'); },
    removeItem() { throw new Error('denied'); },
  };
  const state = createInitialSaveState(0);
  assert.equal(saveToLocalStorage(state, broken, 0), false);
  assert.equal(loadFromLocalStorage(broken, 0), null);
});
