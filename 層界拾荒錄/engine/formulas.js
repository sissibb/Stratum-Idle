export const MAX_LEVEL = 99;
export const MIN_ACTION_TIME_MS = 400;
export const MASTERY_POOL_RATIO = 0.25;
export const BASE_UNARMED_SPEED_MS = 2400;
export const RESIST_TYPES = ['heat', 'toxin', 'shock', 'void'];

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

export function calcEffectiveHitChance(attackerAccuracy = 0.8, defenderEvasion = 0) {
  const raw = Number(attackerAccuracy) - Number(defenderEvasion || 0);
  return Math.max(0.15, Math.min(0.98, Number(raw.toFixed(4))));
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

    if (slot === 'weapon' && typeof stats.attackSpeedMs === 'number' && stats.attackSpeedMs >= MIN_ACTION_TIME_MS) {
      attackSpeedMs = stats.attackSpeedMs;
    }

    const resists = itemDef.equipment.hazardResist || {};
    for (const [hazardType, val] of Object.entries(resists)) {
      hazardResist[hazardType] = (hazardResist[hazardType] || 0) + val;
    }
  }

  const maxHp = baseMaxHp + gearMaxHp;
  const attack = baseAttack + gearAttack;
  const defense = baseDefense + gearDefense;
  const accuracy = Math.max(0.15, Math.min(0.98, Number((baseAccuracy + gearAccuracy).toFixed(4))));
  const evasion = Math.max(0, Math.min(0.6, Number((baseEvasion + gearEvasion).toFixed(4))));
  const critChance = Math.max(0, Math.min(0.6, Number((baseCritChance + gearCritChance).toFixed(4))));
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
    hazardResist,
    breakdown: {
      baseMaxHp,
      gearMaxHp,
      baseAttack,
      gearAttack,
      baseDefense,
      gearDefense,
      baseAccuracy,
      gearAccuracy,
      baseEvasion,
      gearEvasion,
      baseCritChance,
      gearCritChance,
    },
  };
}
