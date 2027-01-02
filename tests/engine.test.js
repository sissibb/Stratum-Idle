import test from 'node:test';
import assert from 'node:assert/strict';

import { loadGameDataNode } from '../scripts/validateData.js';
import { validateGameData } from '../data/dataLoader.js';
import {
  xpForNextLevel,
  calcActionTimeMs,
  calcHitDamage,
  derivePlayerStats,
  calcLayerHazardDps,
  getMasteryPoolBonuses,
  getMasteryPoolCap,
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
  addRecipeMasteryXp,
  addQueueItem,
  setQueueLoop,
  startQueue,
  calcRecipeMetrics,
  getRecipeActionTimeMs,
  setPotionSlot,
  spendMasteryPoolOnRecipe,
  calcMasteryLevelUpCost,
  expandInventoryCapacity,
  getBagExpandCost,
  sellDuplicateEquipment,
  saveCurrentToLoadout,
  applyLoadout,
  renameLoadout,
} from '../engine/actionRunner.js';
import { startCombat, tickCombat, estimateCombatMetrics } from '../engine/combatEngine.js';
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
import { computeEquipDiff } from '../ui/formatters.js';
import { readFileSync } from 'node:fs';
import { APP_VERSION, compareVersions, checkForRemoteUpdate, buildCacheBustedUrl } from '../version.js';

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
  assert.equal(geared.evasion, 0.19);
  assert.equal(geared.hazardResist.toxin, 20);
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

test('14. 線上生活技能佇列：A 做指定次數 → B 做指定次數 → C 耗盡原料(MAX) 並自動完成停機', () => {
  const state = createInitialSaveState(0);
  assert.equal(
    addQueueItem(state, { skillId: 'mining', recipeId: 'mine_crude_iron', mode: 'count', targetCount: 4 }, gameData).ok,
    true
  );
  assert.equal(
    addQueueItem(state, { skillId: 'foraging', recipeId: 'forage_moss_wood', mode: 'count', targetCount: 2 }, gameData).ok,
    true
  );
  assert.equal(
    addQueueItem(state, { skillId: 'smithing', recipeId: 'smith_crude_iron_sword', mode: 'max' }, gameData).ok,
    true
  );

  // 啟動佇列後，一次給足時間（4*3000 + 2*2600 + 1*4000 = 21200ms），檢查跨項剩餘時間延續
  assert.equal(startQueue(state, gameData).ok, true);
  const res = tickSkillAction(state, 25_000, gameData, () => 0.1);

  assert.equal(res.completedRecipes.mine_crude_iron, 4);
  assert.equal(res.completedRecipes.forage_moss_wood, 2);
  assert.equal(res.completedRecipes.smith_crude_iron_sword, 1);
  assert.equal(res.stoppedReason, 'queue_finished');
  assert.equal(state.activeAction.type, 'idle');
  assert.equal(state.actionQueue.items.length, 0);
  assert.equal(Object.keys(state.inventory.equipmentInstances).length, 1);
  assert.equal('ore_crude_iron' in state.inventory.stackables, false);
  assert.equal('wood_moss' in state.inventory.stackables, false);
});

test('15. 佇列卡關自動跳項：遇缺料／等級不足自動跳下一項，全無法執行才停機', () => {
  const state = createInitialSaveState(0);
  // 第 1 項鍛造缺料，第 2 項採礦高階等級不足，第 3 項基礎採礦可執行
  addQueueItem(state, { skillId: 'smithing', recipeId: 'smith_crude_iron_sword', mode: 'count', targetCount: 1 }, gameData);
  addQueueItem(state, { skillId: 'mining', recipeId: 'mine_moss_copper', mode: 'count', targetCount: 5 }, gameData);
  addQueueItem(state, { skillId: 'mining', recipeId: 'mine_crude_iron', mode: 'count', targetCount: 2 }, gameData);

  const startRes = startQueue(state, gameData);
  assert.equal(startRes.ok, true);
  assert.equal(startRes.item.recipeId, 'mine_crude_iron');

  const tickRes = tickSkillAction(state, 10_000, gameData, () => 0.5);
  assert.equal(tickRes.completedRecipes.mine_crude_iron, 2);
  assert.equal(tickRes.stoppedReason, 'queue_blocked');
  assert.equal(state.activeAction.type, 'idle');
  // 前兩項仍保留在佇列中且標記略過原因，方便玩家查看
  assert.equal(state.actionQueue.items.length, 2);
  assert.equal(state.actionQueue.items[0].lastSkipReason, 'insufficient_inputs');
  assert.equal(state.actionQueue.items[1].lastSkipReason, 'level_too_low');
});

test('16. 佇列循環模式：重複產出與鍛造，滿倉時安全停機不進入死迴圈', () => {
  const state = createInitialSaveState(0);
  state.inventory.capacity = 4; // 2 格原料 + 最多 2 件裝備即滿倉
  setQueueLoop(state, true);
  addQueueItem(state, { skillId: 'mining', recipeId: 'mine_crude_iron', mode: 'count', targetCount: 4 }, gameData);
  addQueueItem(state, { skillId: 'foraging', recipeId: 'forage_moss_wood', mode: 'count', targetCount: 2 }, gameData);
  addQueueItem(state, { skillId: 'smithing', recipeId: 'smith_crude_iron_sword', mode: 'max' }, gameData);

  assert.equal(startQueue(state, gameData).ok, true);
  tickSkillAction(state, 200_000, gameData, () => 0.2);

  // 循環應至少鍛造出 2 把以上短劍，直到倉庫滿格安全停機
  const swords = Object.values(state.inventory.equipmentInstances).filter(
    (inst) => inst.itemId === 'eq_crude_iron_sword'
  );
  assert.ok(swords.length >= 2, `應至少鍛造出 2 把短劍，實際 ${swords.length}`);
  assert.equal(state.actionQueue.items.length, 3);
  assert.ok(getUsedInventorySlots(state) <= state.inventory.capacity);
});

test('17. 離線佇列連續結算：A 做 100 → B 做 200 並即時供給加工，且循環模式受 24h 上限保護', () => {
  // 案例 A：A 採礦 100 → B 伐木 200 → C 鍛造 10 把粗鐵短劍（需 40 鐵 + 20 木）
  const stateA = createInitialSaveState(0);
  addQueueItem(stateA, { skillId: 'mining', recipeId: 'mine_crude_iron', mode: 'count', targetCount: 100 }, gameData);
  addQueueItem(stateA, { skillId: 'foraging', recipeId: 'forage_moss_wood', mode: 'count', targetCount: 200 }, gameData);
  addQueueItem(stateA, { skillId: 'smithing', recipeId: 'smith_crude_iron_sword', mode: 'count', targetCount: 10 }, gameData);

  assert.equal(startQueue(stateA, gameData).ok, true);
  // 給 2 小時離線時間（100*3s + 200*2.6s + 10*4s = 860s < 7200s）
  const sumA = calculateOfflineProgress(stateA, 2 * 3600 * 1000, gameData, () => 0.5);

  assert.equal(sumA.usedQueue, true);
  assert.equal(sumA.stoppedReason, 'queue_finished');
  assert.equal(sumA.queueSteps.length, 3);
  assert.equal(sumA.queueSteps[0].completions, 100);
  assert.equal(sumA.queueSteps[1].completions, 200);
  assert.equal(sumA.queueSteps[2].completions, 10);
  assert.equal(stateA.inventory.stackables.ore_crude_iron, 60); // 100 - 40
  assert.equal(stateA.inventory.stackables.wood_moss, 180); // 200 - 20
  assert.equal(Object.keys(stateA.inventory.equipmentInstances).length, 10);
  assert.equal(stateA.activeAction.type, 'idle');

  // 案例 B：循環佇列離線 30 小時（應套用 24h 上限，且合併重複輪次摘要、不無窮迴圈）
  const stateB = createInitialSaveState(0);
  setQueueLoop(stateB, true);
  addQueueItem(stateB, { skillId: 'foraging', recipeId: 'forage_glow_shroom', mode: 'count', targetCount: 20 }, gameData);
  addQueueItem(stateB, { skillId: 'foraging', recipeId: 'forage_moss_wood', mode: 'count', targetCount: 10 }, gameData);
  addQueueItem(stateB, { skillId: 'cooking', recipeId: 'cook_moss_stew', mode: 'max' }, gameData);

  assert.equal(startQueue(stateB, gameData).ok, true);
  const sumB = calculateOfflineProgress(stateB, 30 * 3600 * 1000, gameData, () => 0.5);
  assert.equal(sumB.capped, true);
  assert.equal(sumB.usedQueue, true);
  assert.ok((stateB.inventory.stackables.food_moss_stew || 0) > 100);
  assert.ok(sumB.queueSteps.length <= 3, '循環模式離線明細應合併顯示');
});

test('18. 佇列存檔遷移與防護：Base64 往返保留、拒絕戰鬥與未知配方', () => {
  const state = createInitialSaveState(1000);
  assert.equal(
    addQueueItem(state, { skillId: 'combat', recipeId: 'mine_crude_iron', mode: 'count', targetCount: 5 }, gameData).ok,
    false
  );
  addQueueItem(state, { skillId: 'mining', recipeId: 'mine_crude_iron', mode: 'count', targetCount: 100 }, gameData);
  addQueueItem(state, { skillId: 'cooking', recipeId: 'cook_moss_stew', mode: 'max' }, gameData);
  setQueueLoop(state, true);

  const b64 = exportSaveBase64(state);
  const restored = pruneUnknownItems(importSaveBase64(b64, 2000), gameData);
  assert.equal(restored.actionQueue.loop, true);
  assert.equal(restored.actionQueue.items.length, 2);
  assert.equal(restored.actionQueue.items[0].targetCount, 100);
  assert.equal(restored.actionQueue.items[1].mode, 'max');

  // 注入未知配方應在 pruneUnknownItems 被移除
  restored.actionQueue.items.push({
    id: 'q_99',
    skillId: 'mining',
    recipeId: 'non_existent_recipe',
    mode: 'count',
    targetCount: 10,
    completedCount: 0,
    lastSkipReason: null,
  });
  pruneUnknownItems(restored, gameData);
  assert.equal(restored.actionQueue.items.length, 2);
});

test('19. UI 效率預測與裝備差值計算正確', () => {
  const state = createInitialSaveState(0);
  addStackable(state, 'ore_crude_iron', 12);
  addStackable(state, 'wood_moss', 4);
  const m = calcRecipeMetrics(state, gameData.recipes.smith_crude_iron_sword);
  assert.equal(m.inputLimit, 2);
  assert.equal(m.actionsPerHour, 900);
  assert.ok(m.actionsToNextLevel > 0);

  const derived = derivePlayerStats(state, gameData);
  const slimeWarn = estimateCombatMetrics(
    derived,
    gameData.monsters.mon_moss_slime,
    gameData.items.food_moss_stew,
    10,
    0.4
  );
  assert.ok(slimeWarn.killsPerHour > 0);
  assert.ok(slimeWarn.xpPerHour > 0);
  assert.equal(slimeWarn.safetyLevel, 'warn');

  const swordUid = addEquipmentInstance(state, 'eq_crude_iron_sword');
  equipItem(state, swordUid, gameData);
  const geared = derivePlayerStats(state, gameData);
  const slimeSafe = estimateCombatMetrics(
    geared,
    gameData.monsters.mon_moss_slime,
    gameData.items.food_moss_stew,
    50,
    0.4
  );
  assert.equal(slimeSafe.safetyLevel, 'safe');

  const bossDanger = estimateCombatMetrics(
    derived,
    gameData.monsters.boss_moss_crab,
    gameData.items.food_moss_stew,
    30,
    0.15
  );
  assert.equal(bossDanger.safetyLevel, 'danger');

  const diff = computeEquipDiff(
    gameData.items.eq_copper_blade.equipment,
    gameData.items.eq_crude_iron_sword.equipment
  );
  assert.ok(diff.some((d) => d.text.includes('攻 +') && d.tone === 'up'));
});

test('20. V0.2 環境減益：依抗性缺口比例扣血、達標完全免疫、線上戰鬥每秒觸發灼燒', () => {
  const layer2 = gameData.layers.layer_2;
  const zeroRes = calcLayerHazardDps(layer2, { maxHp: 200, hazardResist: { heat: 0 } });
  assert.equal(zeroRes.active, true);
  assert.equal(zeroRes.dps, 6); // 200 * 0.03 * (25/25)

  const partialRes = calcLayerHazardDps(layer2, { maxHp: 200, hazardResist: { heat: 22 } });
  assert.equal(partialRes.active, true);
  assert.equal(partialRes.dps, 1); // ceil(200 * 0.03 * (3/25)) = ceil(0.72) = 1

  const immuneRes = calcLayerHazardDps(layer2, { maxHp: 200, hazardResist: { heat: 25 } });
  assert.equal(immuneRes.active, false);
  assert.equal(immuneRes.dps, 0);

  // 線上第 2 層戰鬥未達抗性門檻時，1 秒內應扣環境灼燒並發出 hazard 特效
  const state = createInitialSaveState(1000);
  state.progression.unlockedLayers.push('layer_2');
  state.skills.combat.level = 15;
  state.player.hp = derivePlayerStats(state, gameData).maxHp;
  const startHp = state.player.hp;

  const startRes = startCombat(state, 'mon_lava_slime', gameData);
  assert.equal(startRes.ok, true);

  const res = tickCombat(state, 1000, gameData, () => 0.99); // 高亂數讓雙方攻擊先 miss，隔離環境傷
  const hazardEffects = res.hitEffects.filter((e) => e.kind === 'hazard');
  assert.ok(hazardEffects.length >= 1, '應觸發環境灼燒特效');
  assert.ok(res.hazardDamageTaken > 0, '應記錄環境灼燒承傷');
  assert.ok(state.player.hp < startHp, '未達高溫抗性門檻應被環境灼燒扣血');
});

test('21. V0.2 秘藥鍊金與秘藥槽：技能加速秘藥自動補瓶、戰鬥抗熱秘藥免疫第 2 層灼燒', () => {
  const state = createInitialSaveState(1000);
  // 1) 鍊金調製疾行秘藥
  addStackable(state, 'mat_slime_gel', 4);
  addStackable(state, 'mat_cave_berry', 4);
  const startAlch = startSkillAction(state, 'alchemy', 'alch_swift_hands', gameData);
  assert.equal(startAlch.ok, true);
  const alchTick = tickSkillAction(state, 6000, gameData, () => 0.5);
  assert.ok(alchTick.completions >= 1);
  assert.ok((state.inventory.stackables.pot_swift_hands || 0) >= 1);

  // 裝備疾行秘藥（-15% 動作耗時）
  const baseMineTime = getRecipeActionTimeMs(state, gameData.recipes.mine_crude_iron, gameData);
  addStackable(state, 'pot_swift_hands', 2);
  const equipPot = setPotionSlot(state, 'pot_swift_hands', gameData);
  assert.equal(equipPot.ok, true);
  const boostedMineTime = getRecipeActionTimeMs(state, gameData.recipes.mine_crude_iron, gameData);
  assert.ok(boostedMineTime < baseMineTime, '疾行秘藥應縮短生活技能動作時間');

  // 執行挖礦應消耗秘藥次數並於歸零時自動從倉庫補充新瓶
  state.player.potionSlot.remainingCharges = 1;
  const stockBefore = state.inventory.stackables.pot_swift_hands;
  startSkillAction(state, 'mining', 'mine_crude_iron', gameData);
  tickSkillAction(state, boostedMineTime * 2 + 100, gameData, () => 0.5);
  assert.equal(state.inventory.stackables.pot_swift_hands, stockBefore - 1, '次數歸零後應自動消耗一瓶補滿次數');

  // 2) 裝備耐熱秘藥（+15 高溫抗性）搭配第 1 層頂裝（22 高溫抗性）達到 37 >= 25 免疫灼燒
  for (const eqId of ['eq_crude_iron_helm', 'eq_moss_vest', 'eq_crab_charm']) {
    const uid = addEquipmentInstance(state, eqId);
    equipItem(state, uid, gameData);
  }
  assert.equal(derivePlayerStats(state, gameData).hazardResist.heat, 22);
  addStackable(state, 'pot_heat_ward', 2);
  setPotionSlot(state, 'pot_heat_ward', gameData);
  const withHeatPot = derivePlayerStats(state, gameData);
  assert.equal(withHeatPot.hazardResist.heat, 37);
  assert.equal(calcLayerHazardDps(gameData.layers.layer_2, withHeatPot).active, false);
});

test('22. V0.2 熟練公共池里程碑（10%/25%/50%/95%）與手動分配升熟練等級', () => {
  const state = createInitialSaveState(1000);
  const cap = getMasteryPoolCap('smithing', gameData);
  assert.ok(cap >= 5000);

  // 未達 10%
  state.skills.smithing.masteryPoolXp = 0;
  const b0 = getMasteryPoolBonuses(state, 'smithing', gameData);
  assert.equal(b0.speedBonus, 0);
  assert.equal(b0.xpMultiplier, 1.0);
  assert.equal(b0.preserveChance, 0);
  assert.equal(b0.doubleChance, 0);

  // 達 95% 全部里程碑點亮
  state.skills.smithing.masteryPoolXp = Math.ceil(cap * 0.96);
  const b95 = getMasteryPoolBonuses(state, 'smithing', gameData);
  assert.equal(b95.speedBonus, 0.05);
  assert.equal(b95.xpMultiplier, 1.1);
  assert.equal(b95.preserveChance, 0.1);
  assert.equal(b95.doubleChance, 0.1);

  // 測試 50% 省料與 95% 雙倍產出（rng = 0.01 < 0.1 必觸發）
  addStackable(state, 'ore_crude_iron', 4);
  addStackable(state, 'wood_moss', 2);
  startSkillAction(state, 'smithing', 'smith_crude_iron_sword', gameData);
  const dur = getRecipeActionTimeMs(state, gameData.recipes.smith_crude_iron_sword, gameData);
  const tickRes = tickSkillAction(state, dur + 10, gameData, () => 0.01);
  assert.equal(tickRes.completions, 1);
  assert.equal(state.inventory.stackables.ore_crude_iron, 4, '觸發 50% 省料里程碑時應保留原料');
  assert.equal(Object.keys(state.inventory.equipmentInstances).length, 2, '觸發 95% 雙倍產出時應獲得 2 件裝備');

  // 測試手動消耗公共池經驗提升單配方熟練等級
  const poolBefore = state.skills.smithing.masteryPoolXp;
  const lvBefore = state.skills.smithing.mastery.smith_crude_iron_sword.level;
  const spendRes = spendMasteryPoolOnRecipe(state, 'smithing', 'smith_crude_iron_sword', gameData);
  assert.equal(spendRes.ok, true);
  assert.equal(state.skills.smithing.mastery.smith_crude_iron_sword.level, lvBefore + 1);
  assert.ok(state.skills.smithing.masteryPoolXp < poolBefore);
});

test('23. V0.2 離線結算與存檔遷移：秘藥耗盡安全撤退、擊敗炎核巨像解鎖第 3 層、V0.1 舊存檔補齊 alchemy', () => {
  // 1) V0.1 舊存檔遷移應補齊 alchemy 技能
  const legacyV01 = createInitialSaveState(1000);
  delete legacyV01.skills.alchemy;
  const migrated = migrateSaveState(legacyV01, 2000);
  assert.equal(migrated.skills.alchemy.level, 1);

  // 2) 離線第 2 層討伐炎核巨像（裝備 T2 頂裝＋炎核秘藥＋大量高階口糧）解鎖第 3 層
  const state = createInitialSaveState(1000);
  state.progression.unlockedLayers.push('layer_2');
  state.skills.combat.level = 30;
  for (const eqId of [
    'eq_magma_greatsword',
    'eq_sulfur_helm',
    'eq_magma_plate',
    'eq_ember_gauntlets',
    'eq_ash_greaves',
    'eq_pyro_signet',
  ]) {
    const uid = addEquipmentInstance(state, eqId);
    equipItem(state, uid, gameData);
  }
  addStackable(state, 'food_magma_roast', 50);
  state.player.foodSlot.itemId = 'food_magma_roast';
  state.player.foodSlot.autoEatThreshold = 0.45;
  const potCharges = gameData.items.pot_flame_elixir.consumable.potion.charges;
  addStackable(state, 'pot_flame_elixir', 1);
  setPotionSlot(state, 'pot_flame_elixir', gameData);
  state.player.hp = derivePlayerStats(state, gameData).maxHp;

  startCombat(state, 'boss_pyro_golem', gameData);
  state.meta.lastSavedAt = 1000;
  // 離線 2 小時，秘藥總次數等於 1 瓶次數，應在擊殺完該次數（含首殺炎核巨像解鎖第 3 層）後因秘藥耗盡安全撤退
  const summary = calculateOfflineProgress(state, 1000 + 2 * 3600 * 1000, gameData, () => 0.5);
  assert.equal(summary.completions, potCharges, `戰鬥秘藥剩 ${potCharges} 次時離線應在 ${potCharges} 隻處安全停機`);
  assert.equal(summary.retreated, true);
  assert.equal(summary.retreatReason, 'potion_exhausted');
  assert.equal(summary.bossFirstDefeated, true);
  assert.equal(summary.bossDefeatedId, 'boss_pyro_golem');
  assert.ok(state.progression.unlockedLayers.includes('layer_3'), '擊敗炎核巨像應解鎖第 3 層標記');
});

test('24. V0.2.1 倉庫減壓與擴容：同款無詞綴裝備共用 1 格、金幣擴充容量、一鍵清重複裝保護套組', () => {
  const state = createInitialSaveState(1000);
  // 加入 5 把相同無詞綴粗鐵短劍，應只佔 1 格倉庫
  const uids = [];
  for (let i = 0; i < 5; i += 1) {
    uids.push(addEquipmentInstance(state, 'eq_crude_iron_sword'));
  }
  assert.equal(Object.keys(state.inventory.equipmentInstances).length, 5);
  assert.equal(getUsedInventorySlots(state), 1, '5 把同款無詞綴裝備應合併只佔 1 格');

  // 金幣擴容
  const firstCost = getBagExpandCost(40);
  assert.equal(firstCost, 200);
  state.progression.gold = 100;
  assert.equal(expandInventoryCapacity(state).ok, false);
  state.progression.gold = 250;
  const expRes = expandInventoryCapacity(state);
  assert.equal(expRes.ok, true);
  assert.equal(state.inventory.capacity, 50);
  assert.equal(state.progression.gold, 50);

  // 將第 1 把短劍穿在身上並存進套組 1，再卸下，確保一鍵清重複裝至少保留套組綁定那把
  equipItem(state, uids[0], gameData);
  saveCurrentToLoadout(state, 'set_1', gameData);
  unequipSlot(state, 'weapon', gameData);

  const dupRes = sellDuplicateEquipment(state, gameData);
  assert.equal(dupRes.ok, true);
  assert.equal(dupRes.soldCount, 4, '應售出 4 把多餘複本並保留 1 把套組綁定短劍');
  assert.ok(state.inventory.equipmentInstances[uids[0]], '被套組綁定的裝備不應被清理誤刪');
});

test('25. V0.2.1 自訂裝備配套：共用裝備切換、連帶切口糧秘藥、Base64 往返保留', () => {
  const state = createInitialSaveState(1000);
  const bladeUid = addEquipmentInstance(state, 'eq_copper_blade');
  const magmaUid = addEquipmentInstance(state, 'eq_magma_greatsword');
  const helmUid = addEquipmentInstance(state, 'eq_sulfur_helm');
  addStackable(state, 'food_moss_stew', 10);
  addStackable(state, 'food_magma_roast', 10);
  addStackable(state, 'pot_heat_ward', 2);
  addStackable(state, 'pot_swift_hands', 2);

  // 套組 1：速刷組（苔銅長劍 + 硫鋼頭盔 + 苔菇燉湯 + 疾行秘藥）
  equipItem(state, bladeUid, gameData);
  equipItem(state, helmUid, gameData);
  state.player.foodSlot.itemId = 'food_moss_stew';
  setPotionSlot(state, 'pot_swift_hands', gameData);
  renameLoadout(state, 'set_1', '速刷裝');
  saveCurrentToLoadout(state, 'set_1', gameData);

  // 套組 2：抗熱王組（熔岩重劍 + 共用同頂硫鋼頭盔 + 熔岩炙肉 + 耐熱秘藥）
  equipItem(state, magmaUid, gameData);
  state.player.foodSlot.itemId = 'food_magma_roast';
  setPotionSlot(state, 'pot_heat_ward', gameData);
  renameLoadout(state, 'set_2', '抗熱裝');
  saveCurrentToLoadout(state, 'set_2', gameData);

  // 一鍵切回套組 1
  const sw1 = applyLoadout(state, 'set_1', gameData);
  assert.equal(sw1.ok, true);
  assert.equal(state.player.equipped.weapon, bladeUid);
  assert.equal(state.player.equipped.head, helmUid);
  assert.equal(state.player.foodSlot.itemId, 'food_moss_stew');
  assert.equal(state.player.potionSlot.itemId, 'pot_swift_hands');

  // 一鍵切到套組 2
  const sw2 = applyLoadout(state, 'set_2', gameData);
  assert.equal(sw2.ok, true);
  assert.equal(state.player.equipped.weapon, magmaUid);
  assert.equal(state.player.equipped.head, helmUid);
  assert.equal(state.player.foodSlot.itemId, 'food_magma_roast');
  assert.equal(state.player.potionSlot.itemId, 'pot_heat_ward');

  // Base64 存檔往返應完整保留自訂名稱與套組
  const b64 = exportSaveBase64(state);
  const restored = pruneUnknownItems(importSaveBase64(b64, 2000), gameData);
  assert.equal(restored.player.loadouts[0].name, '速刷裝');
  assert.equal(restored.player.loadouts[1].name, '抗熱裝');
  assert.equal(restored.player.activeLoadoutId, 'set_2');
});

test('26. V0.2.1 裝備定位分化：生活加速裝備縮短動作耗時、苔銅長劍攻速快於熔岩重劍', () => {
  const state = createInitialSaveState(1000);
  const baseTime = getRecipeActionTimeMs(state, gameData.recipes.mine_crude_iron, gameData);

  const glovesUid = addEquipmentInstance(state, 'eq_moss_gloves');
  const bootsUid = addEquipmentInstance(state, 'eq_moss_boots');
  equipItem(state, glovesUid, gameData);
  equipItem(state, bootsUid, gameData);

  const derived = derivePlayerStats(state, gameData);
  assert.equal(derived.skillSpeedBonus, 0.1, '苔織護手(6%) + 苔林長靴(4%) 應提供 10% 生活加速');
  const boostedTime = getRecipeActionTimeMs(state, gameData.recipes.mine_crude_iron, gameData);
  assert.equal(boostedTime, Math.floor(baseTime * 0.9), '生活加速裝備應直接縮短生活技能動作耗時');

  // 確認流派分化：苔銅長劍攻速明顯快於熔岩重劍，熔岩重劍單擊攻擊明顯高於苔銅長劍
  const copper = gameData.items.eq_copper_blade.equipment.stats;
  const magma = gameData.items.eq_magma_greatsword.equipment.stats;
  assert.ok(copper.attackSpeedMs < magma.attackSpeedMs, '苔銅長劍應走高攻速定位');
  assert.ok(magma.attack > copper.attack, '熔岩重劍應走高攻破防定位');
});

test('27. V0.2.2 熟練公共池安全線保護與多級灌注（+1/+5）', () => {
  const state = createInitialSaveState(1000);
  const cap = getMasteryPoolCap('mining', gameData); // 4 配方 * 5000 = 20000
  const floor25 = Math.ceil(cap * 0.25); // 5000

  // 設定公共池為 25% 底線 + 300 XP（剛好只夠在安全線內升幾級）
  state.skills.mining.masteryPoolXp = floor25 + 300;
  const bonuses = getMasteryPoolBonuses(state, 'mining', gameData);
  assert.equal(bonuses.activeMilestone.label, '25%');
  assert.equal(bonuses.safeFloorXp, floor25);
  assert.equal(bonuses.safeSpendableXp, 300);

  // 升 1 級（Lv.1 -> Lv.2 需 77 XP <= 300）在安全線保護下應成功
  const cost1 = calcMasteryLevelUpCost({ level: 1, xp: 0 }, 1);
  assert.ok(cost1.costXp > 0 && cost1.costXp <= 300);
  const safeRes = spendMasteryPoolOnRecipe(state, 'mining', 'mine_crude_iron', gameData, {
    levels: 1,
    respectSafeFloor: true,
  });
  assert.equal(safeRes.ok, true);
  assert.equal(safeRes.newMasteryLevel, 2);
  assert.equal(safeRes.droppedMilestone, null);

  // 接著嘗試 +5 級（成本遠超剩餘安全餘額），安全線開啟時應被攔截
  const cost5 = calcMasteryLevelUpCost(state.skills.mining.mastery.mine_crude_iron, 5);
  assert.equal(cost5.levelsToGain, 5);
  assert.ok(cost5.costXp > getMasteryPoolBonuses(state, 'mining', gameData).safeSpendableXp);

  const blockedRes = spendMasteryPoolOnRecipe(state, 'mining', 'mine_crude_iron', gameData, {
    levels: 5,
    respectSafeFloor: true,
  });
  assert.equal(blockedRes.ok, false);
  assert.equal(blockedRes.reason, 'below_milestone');
  assert.equal(blockedRes.droppedMilestone, '25%');
  assert.equal(state.skills.mining.mastery.mine_crude_iron.level, 2, '被安全線攔截時不應扣池或升級');

  // 解除安全線後允許升級並正確回報跌破 25% 里程碑
  const forcedRes = spendMasteryPoolOnRecipe(state, 'mining', 'mine_crude_iron', gameData, {
    levels: 5,
    respectSafeFloor: false,
  });
  assert.equal(forcedRes.ok, true);
  assert.equal(forcedRes.levelsGained, 5);
  assert.equal(forcedRes.newMasteryLevel, 7);
  assert.equal(forcedRes.droppedMilestone, '25%');
});

test('28. V0.2.3 自動更新偵測：version.json 與 APP_VERSION 同步、版本比較、強制繞過快取網址', async () => {
  const manifest = JSON.parse(readFileSync(new URL('../version.json', import.meta.url), 'utf8'));
  assert.equal(manifest.version, APP_VERSION, 'version.json 與 version.js 的 APP_VERSION 必須一致');

  assert.ok(compareVersions('0.2.4', '0.2.3') > 0);
  assert.ok(compareVersions('0.3.0', '0.2.9') > 0);
  assert.equal(compareVersions('0.2.3', '0.2.3'), 0);
  assert.ok(compareVersions('0.2.2', '0.2.3') < 0);

  // 模擬遠端發現新版
  let capturedUrl = '';
  let capturedOpts = null;
  const mockNewFetch = async (url, opts) => {
    capturedUrl = url;
    capturedOpts = opts;
    return {
      ok: true,
      json: async () => ({ version: '0.3.0', notes: '第 3 層開放' }),
    };
  };
  const updRes = await checkForRemoteUpdate(mockNewFetch, 12345);
  assert.equal(capturedUrl, './version.json?t=12345');
  assert.equal(capturedOpts?.cache, 'no-store');
  assert.equal(updRes.ok, true);
  assert.equal(updRes.hasUpdate, true);
  assert.equal(updRes.remoteVersion, '0.3.0');

  // 模擬遠端為同版本
  const sameRes = await checkForRemoteUpdate(async () => ({
    ok: true,
    json: async () => ({ version: APP_VERSION }),
  }));
  assert.equal(sameRes.ok, true);
  assert.equal(sameRes.hasUpdate, false);

  // 組合帶版本與時間戳的強制重載網址
  const nextUrl = buildCacheBustedUrl('https://sissibb.github.io/Stratum-Idle/', '0.3.0', 99999);
  assert.equal(nextUrl, 'https://sissibb.github.io/Stratum-Idle/?v=0.3.0&t=99999');
});





