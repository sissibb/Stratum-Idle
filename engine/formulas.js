export const MAX_LEVEL = 99;
export const MIN_ACTION_TIME_MS = 400;
export const MASTERY_POOL_RATIO = 0.25;
export const MASTERY_POOL_PER_RECIPE = 5000;
export const BASE_UNARMED_SPEED_MS = 2400;
export const RESIST_TYPES = ['heat', 'toxin', 'shock', 'void'];
export const COMBAT_STYLES = ['melee', 'ranged', 'magic'];
export const COMBAT_TRIANGLE_ADV_DMG = 1.2;
export const COMBAT_TRIANGLE_ADV_TAKEN = 0.85;
export const COMBAT_TRIANGLE_DIS_DMG = 0.85;
export const COMBAT_TRIANGLE_DIS_TAKEN = 1.15;
export const MAGIC_DEFENSE_IGNORE = 0.3;

const STYLE_BEATS = {
  melee: 'ranged',
  ranged: 'magic',
  magic: 'melee',
};

/**
 * 戰鬥三角剋制倍率（近戰 > 遠程 > 魔法 > 近戰）
 * @returns {{ relation: 'advantage'|'disadvantage'|'neutral', dmgDealtMult: number, dmgTakenMult: number }}
 */
export function getCombatTriangleMod(playerStyle = 'melee', enemyStyle = 'melee') {
  const p = COMBAT_STYLES.includes(playerStyle) ? playerStyle : 'melee';
  const e = COMBAT_STYLES.includes(enemyStyle) ? enemyStyle : 'melee';
  if (STYLE_BEATS[p] === e) {
    return {
      relation: 'advantage',
      dmgDealtMult: COMBAT_TRIANGLE_ADV_DMG,
      dmgTakenMult: COMBAT_TRIANGLE_ADV_TAKEN,
    };
  }
  if (STYLE_BEATS[e] === p) {
    return {
      relation: 'disadvantage',
      dmgDealtMult: COMBAT_TRIANGLE_DIS_DMG,
      dmgTakenMult: COMBAT_TRIANGLE_DIS_TAKEN,
    };
  }
  return { relation: 'neutral', dmgDealtMult: 1.0, dmgTakenMult: 1.0 };
}

/**
 * 取得玩家目前戰鬥風格（由穿戴武器決定，空手預設近戰）
 */
export function getPlayerCombatStyle(state, gameData) {
  const weaponUid = state?.player?.equipped?.weapon;
  if (!weaponUid || !gameData?.items) return 'melee';
  const inst = state?.inventory?.equipmentInstances?.[weaponUid];
  if (!inst) return 'melee';
  const style = gameData.items[inst.itemId]?.equipment?.combatStyle;
  return COMBAT_STYLES.includes(style) ? style : 'melee';
}

/**
 * 取得目前與戰鬥風格相容且有庫存的彈藥／符文定義
 */
export function getActiveAmmoDef(state, gameData, combatStyle = null) {
  const style = combatStyle || getPlayerCombatStyle(state, gameData);
  if (style !== 'ranged' && style !== 'magic') return null;
  const itemId = state?.player?.ammoSlot?.itemId;
  if (!itemId || !gameData?.items) return null;
  const itemDef = gameData.items[itemId];
  const ammo = itemDef?.consumable?.ammo;
  if (!ammo || ammo.style !== style) return null;
  if ((state?.inventory?.stackables?.[itemId] || 0) <= 0) return null;
  return itemDef;
}

export const MASTERY_POOL_MILESTONES = [
  { threshold: 0.1, label: '10%', desc: '動作速度額外 -5%' },
  { threshold: 0.25, label: '25%', desc: '技能經驗 +10%' },
  { threshold: 0.5, label: '50%', desc: '加工 10% 機率不消耗原料' },
  { threshold: 0.95, label: '95%', desc: '產出 10% 機率雙倍獲得' },
];

export function xpForNextLevel(level) {
  const clamped = Math.max(1, Math.min(MAX_LEVEL, Math.floor(level)));
  return Math.floor(80 * Math.pow(clamped, 1.35) + 40 * Math.pow(1.095, clamped));
}

export function masteryXpForNextLevel(masteryLevel) {
  const clamped = Math.max(1, Math.min(MAX_LEVEL, Math.floor(masteryLevel)));
  return Math.floor(50 * Math.pow(clamped, 1.3) + 25 * Math.pow(1.08, clamped));
}

export function getMasterySpeedBonus(masteryLevel) {
  return Math.min(0.25, Math.max(0, (Math.floor(masteryLevel) - 1) * 0.005));
}

export function getMasteryPoolCap(skillId, gameData) {
  if (!gameData?.recipes) return MASTERY_POOL_PER_RECIPE;
  let count = 0;
  for (const r of Object.values(gameData.recipes)) {
    if (r.skillId === skillId) count += 1;
  }
  return Math.max(1, count) * MASTERY_POOL_PER_RECIPE;
}

export function getMasteryPoolBonuses(state, skillId, gameData) {
  const poolXp = Math.max(0, state?.skills?.[skillId]?.masteryPoolXp || 0);
  const cap = getMasteryPoolCap(skillId, gameData);
  const ratio = Math.min(1, poolXp / cap);

  let activeMilestone = null;
  for (const ms of MASTERY_POOL_MILESTONES) {
    if (ratio >= ms.threshold) activeMilestone = ms;
  }
  const activeThreshold = activeMilestone ? activeMilestone.threshold : 0;
  const safeFloorXp = activeMilestone ? Math.ceil(cap * activeThreshold) : 0;
  const safeSpendableXp = Math.max(0, Math.floor(poolXp - safeFloorXp));

  return {
    poolXp,
    cap,
    ratio,
    activeMilestone,
    activeThreshold,
    safeFloorXp,
    safeSpendableXp,
    speedBonus: ratio >= 0.1 ? 0.05 : 0,
    xpMultiplier: ratio >= 0.25 ? 1.1 : 1.0,
    preserveChance: ratio >= 0.5 ? 0.1 : 0,
    doubleChance: ratio >= 0.95 ? 0.1 : 0,
  };
}

/**
 * 取得目前啟用中的秘藥定義（有剩餘次數或倉庫仍有庫存即視為啟用）
 */
export function getActivePotionDef(state, gameData) {
  const slot = state?.player?.potionSlot;
  if (!slot?.itemId || !gameData?.items) return null;
  const itemDef = gameData.items[slot.itemId];
  if (!itemDef?.consumable?.potion) return null;
  const hasCharges = (slot.remainingCharges || 0) > 0;
  const hasStock = (state?.inventory?.stackables?.[slot.itemId] || 0) > 0;
  if (!hasCharges && !hasStock) return null;
  return itemDef;
}

export function getPotionSkillSpeedBonus(state, gameData) {
  const potDef = getActivePotionDef(state, gameData);
  if (!potDef) return 0;
  const p = potDef.consumable.potion;
  if (p.scope !== 'skill' && p.scope !== 'all') return 0;
  return Math.max(0, p.effects?.actionSpeedBonus || 0);
}

export function calcActionTimeMs(baseTimeMs, masteryBonus = 0, gearBonus = 0, potionBonus = 0) {
  const totalReduction = Math.min(0.85, Math.max(0, masteryBonus + gearBonus + potionBonus));
  return Math.max(MIN_ACTION_TIME_MS, Math.floor(baseTimeMs * (1 - totalReduction)));
}

export function calcHitDamage(attack, defense) {
  return Math.max(1, Math.floor(attack) - Math.floor(0.5 * Math.floor(defense)));
}

export function calcMitigatedDamage(attack, defense, damageType = 'physical', hazardResist = {}) {
  const baseDmg = calcHitDamage(attack, defense);
  if (!damageType || damageType === 'physical') {
    return baseDmg;
  }
  const resistPts = Math.max(0, hazardResist?.[damageType] || 0);
  const resistReduction = Math.min(0.75, resistPts * 0.01);
  return Math.max(1, Math.floor(baseDmg * (1 - resistReduction)));
}

/**
 * 含戰鬥三角倍率與魔法 30% 穿防的單擊傷害計算
 */
export function calcCombatHitDamage(
  attack,
  defense,
  {
    attackerStyle = 'melee',
    damageType = 'physical',
    hazardResist = {},
    triangleMultiplier = 1.0,
  } = {}
) {
  const effectiveDefense =
    attackerStyle === 'magic' ? Math.floor(Math.max(0, defense) * (1 - MAGIC_DEFENSE_IGNORE)) : Math.max(0, defense);
  const baseDmg = calcMitigatedDamage(attack, effectiveDefense, damageType, hazardResist);
  return Math.max(1, Math.round(baseDmg * triangleMultiplier));
}

export function calcEffectiveHitChance(attackerAccuracy = 0.8, defenderEvasion = 0) {
  const raw = Number(attackerAccuracy) - Number(defenderEvasion || 0);
  return Math.max(0.15, Math.min(0.98, Number(raw.toFixed(4))));
}

/**
 * 計算層界環境減益每秒扣血（未達門檻時依抗性缺口比例減緩，達標則完全免疫）
 */
export function calcLayerHazardDps(layer, derivedStats) {
  const h = layer?.hazard;
  if (!h || !h.type || h.type === 'none' || !(h.requirement > 0) || !(h.damagePctPerSec > 0)) {
    return { active: false, dps: 0, resist: 0, requirement: 0, type: 'none', deficitRatio: 0 };
  }
  const resist = Math.max(0, derivedStats?.hazardResist?.[h.type] || 0);
  if (resist >= h.requirement) {
    return { active: false, dps: 0, resist, requirement: h.requirement, type: h.type, deficitRatio: 0 };
  }
  const deficitRatio = (h.requirement - resist) / h.requirement;
  const dps = Math.max(1, Math.ceil((derivedStats?.maxHp || 100) * h.damagePctPerSec * deficitRatio));
  return {
    active: true,
    dps,
    resist,
    requirement: h.requirement,
    type: h.type,
    deficitRatio,
  };
}

export const BAG_BASE_CAPACITY = 40;
export const BAG_EXPAND_STEP = 10;
export const BAG_MAX_CAPACITY = 200;

export function getBagExpandCost(currentCapacity = BAG_BASE_CAPACITY) {
  const cap = Math.max(BAG_BASE_CAPACITY, Math.floor(currentCapacity));
  if (cap >= BAG_MAX_CAPACITY) return null;
  const stepsBought = Math.max(0, Math.floor((cap - BAG_BASE_CAPACITY) / BAG_EXPAND_STEP));
  return Math.round((200 * Math.pow(1.65, stepsBought)) / 50) * 50;
}

export function getGearSkillSpeedBonus(state, gameData) {
  const equipped = state?.player?.equipped || {};
  const instances = state?.inventory?.equipmentInstances || {};
  if (!gameData?.items) return 0;
  let total = 0;
  for (const uid of Object.values(equipped)) {
    if (!uid) continue;
    const inst = instances[uid];
    if (!inst) continue;
    const itemDef = gameData.items[inst.itemId];
    total += itemDef?.equipment?.stats?.actionSpeedBonus || 0;
  }
  return Math.max(0, Math.min(0.5, Number(total.toFixed(4))));
}

export function derivePlayerStats(state, gameData) {
  const combatLevel = state.skills?.combat?.level ?? 1;

  const baseMaxHp = 100 + (combatLevel - 1) * 8;
  const baseAttack = 4 + Math.floor((combatLevel - 1) * 1.5);
  const baseDefense = 1 + Math.floor((combatLevel - 1) * 0.8);
  const baseAccuracy = Math.min(0.95, Number((0.8 + (combatLevel - 1) * 0.01).toFixed(4)));
  const baseEvasion = Math.min(0.3, Number((0.05 + (combatLevel - 1) * 0.005).toFixed(4)));
  const baseCritChance = 0.05;
  const critMultiplier = 1.5;

  let gearMaxHp = 0;
  let gearAttack = 0;
  let gearDefense = 0;
  let gearAccuracy = 0;
  let gearEvasion = 0;
  let gearCritChance = 0;
  let gearSkillSpeedBonus = 0;
  let attackSpeedMs = BASE_UNARMED_SPEED_MS;

  const hazardResist = {
    heat: 0,
    toxin: 0,
    shock: 0,
    void: 0,
  };

  const equipped = state.player?.equipped || {};
  const instances = state.inventory?.equipmentInstances || {};

  for (const [slot, uid] of Object.entries(equipped)) {
    if (!uid) continue;
    const inst = instances[uid];
    if (!inst) continue;
    const itemDef = gameData.items[inst.itemId];
    if (!itemDef?.equipment) continue;

    const stats = itemDef.equipment.stats || {};
    gearAttack += stats.attack || 0;
    gearDefense += stats.defense || 0;
    gearMaxHp += stats.maxHp || 0;
    gearAccuracy += stats.accuracy || 0;
    gearEvasion += stats.evasion || 0;
    gearCritChance += stats.critChance || 0;
    gearSkillSpeedBonus += stats.actionSpeedBonus || 0;

    if (slot === 'weapon' && typeof stats.attackSpeedMs === 'number' && stats.attackSpeedMs >= MIN_ACTION_TIME_MS) {
      attackSpeedMs = stats.attackSpeedMs;
    }

    const resists = itemDef.equipment.hazardResist || {};
    for (const [hazardType, val] of Object.entries(resists)) {
      hazardResist[hazardType] = (hazardResist[hazardType] || 0) + val;
    }
  }

  let potionMaxHp = 0;
  let potionAttack = 0;
  let potionDefense = 0;
  let potionAccuracy = 0;
  let potionEvasion = 0;
  let potionCritChance = 0;
  const potDef = getActivePotionDef(state, gameData);
  if (potDef && (potDef.consumable.potion.scope === 'combat' || potDef.consumable.potion.scope === 'all')) {
    const eff = potDef.consumable.potion.effects || {};
    potionAttack = eff.attack || 0;
    potionDefense = eff.defense || 0;
    potionMaxHp = eff.maxHp || 0;
    potionAccuracy = eff.accuracy || 0;
    potionEvasion = eff.evasion || 0;
    potionCritChance = eff.critChance || 0;
    for (const [hazardType, val] of Object.entries(eff.hazardResist || {})) {
      hazardResist[hazardType] = (hazardResist[hazardType] || 0) + val;
    }
  }

  const combatStyle = getPlayerCombatStyle(state, gameData);
  const requiresAmmo = combatStyle === 'ranged' || combatStyle === 'magic';
  const ammoDef = getActiveAmmoDef(state, gameData, combatStyle);
  const ammoStats = ammoDef?.consumable?.ammo || {};
  const ammoAttack = ammoStats.attack || 0;
  const ammoAccuracy = ammoStats.accuracy || 0;
  const ammoCritChance = ammoStats.critChance || 0;

  const maxHp = baseMaxHp + gearMaxHp + potionMaxHp;
  const attack = baseAttack + gearAttack + potionAttack + ammoAttack;
  const defense = baseDefense + gearDefense + potionDefense;
  const accuracy = Math.max(
    0.15,
    Math.min(0.98, Number((baseAccuracy + gearAccuracy + potionAccuracy + ammoAccuracy).toFixed(4)))
  );
  const evasion = Math.max(0, Math.min(0.6, Number((baseEvasion + gearEvasion + potionEvasion).toFixed(4))));
  const critChance = Math.max(
    0,
    Math.min(0.6, Number((baseCritChance + gearCritChance + potionCritChance + ammoCritChance).toFixed(4)))
  );
  const skillSpeedBonus = Math.max(0, Math.min(0.5, Number(gearSkillSpeedBonus.toFixed(4))));
  const defenseMitigation = Math.floor(0.5 * defense);

  return {
    maxHp,
    attack,
    defense,
    defenseMitigation,
    attackSpeedMs,
    accuracy,
    evasion,
    critChance,
    critMultiplier,
    skillSpeedBonus,
    hazardResist,
    combatStyle,
    requiresAmmo,
    activeAmmoId: ammoDef?.id || null,
    ammoReady: !requiresAmmo || Boolean(ammoDef),
    activePotionId: potDef?.id || null,
    breakdown: {
      baseMaxHp,
      gearMaxHp,
      potionMaxHp,
      baseAttack,
      gearAttack,
      potionAttack,
      ammoAttack,
      baseDefense,
      gearDefense,
      potionDefense,
      baseAccuracy,
      gearAccuracy,
      potionAccuracy,
      ammoAccuracy,
      baseEvasion,
      gearEvasion,
      potionEvasion,
      baseCritChance,
      gearCritChance,
      potionCritChance,
      ammoCritChance,
      gearSkillSpeedBonus: skillSpeedBonus,
    },
  };
}
