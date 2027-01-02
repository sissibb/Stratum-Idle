import {
  calcCombatHitDamage,
  getCombatTriangleMod,
  calcEffectiveHitChance,
  calcLayerHazardDps,
  derivePlayerStats,
} from './formulas.js';
import {
  addSkillXp,
  addStackable,
  addEquipmentInstance,
  removeStackable,
  getItemCount,
  consumePotionCharges,
  stopAction,
} from './actionRunner.js';

const HAZARD_LABELS = {
  heat: '🔥 層界高溫灼燒',
  toxin: '☣️ 層界劇毒侵蝕',
  shock: '⚡ 層界高壓感電',
  void: '🌌 層界虛空侵蝕',
};

export function checkLayerUnlocks(state, gameData) {
  const newlyUnlocked = [];
  for (const layer of Object.values(gameData.layers)) {
    if (state.progression.unlockedLayers.includes(layer.id)) continue;
    const cond = layer.unlockCondition;
    if (!cond) {
      state.progression.unlockedLayers.push(layer.id);
      newlyUnlocked.push(layer.id);
    } else if (cond.type === 'defeat_boss' && state.progression.defeatedBosses.includes(cond.targetId)) {
      state.progression.unlockedLayers.push(layer.id);
      newlyUnlocked.push(layer.id);
    }
  }
  return newlyUnlocked;
}

export function tryAutoEat(state, derivedStats, gameData) {
  let foodConsumed = 0;
  let hpHealed = 0;

  const foodId = state.player.foodSlot?.itemId;
  if (!foodId || state.player.hp <= 0) {
    return { foodConsumed, hpHealed };
  }

  const foodDef = gameData.items[foodId];
  const healAmount = foodDef?.consumable?.healAmount || 0;
  if (healAmount <= 0) {
    return { foodConsumed, hpHealed };
  }

  const thresholdHp = derivedStats.maxHp * (state.player.foodSlot.autoEatThreshold ?? 0.4);
  while (state.player.hp <= thresholdHp && state.player.hp < derivedStats.maxHp && getItemCount(state, foodId) > 0) {
    removeStackable(state, foodId, 1);
    const before = state.player.hp;
    state.player.hp = Math.min(derivedStats.maxHp, state.player.hp + healAmount);
    foodConsumed += 1;
    hpHealed += state.player.hp - before;
  }

  return { foodConsumed, hpHealed };
}

export function startCombat(state, monsterId, gameData) {
  const monster = gameData.monsters[monsterId];
  if (!monster) return { ok: false, reason: 'invalid_monster' };
  if (!state.progression.unlockedLayers.includes(monster.layerId)) {
    return { ok: false, reason: 'layer_locked' };
  }

  const derived = derivePlayerStats(state, gameData);
  if (derived.requiresAmmo && !derived.ammoReady) {
    return { ok: false, reason: 'missing_ammo', combatStyle: derived.combatStyle };
  }

  if (state.actionQueue) {
    state.actionQueue.activeItemId = null;
  }

  if (state.player.hp <= 0) {
    state.player.hp = Math.max(1, Math.floor(derived.maxHp * 0.5));
  } else if (state.player.hp > derived.maxHp) {
    state.player.hp = derived.maxHp;
  }

  state.activeAction = {
    type: 'combat',
    skillId: 'combat',
    recipeId: null,
    monsterId,
    progressMs: 0,
    combatState: {
      monsterHp: monster.stats.maxHp,
      playerAttackTimerMs: 0,
      monsterAttackTimerMs: 0,
      hazardTimerMs: 0,
      respawnTimerMs: 0,
      inRespawn: false,
    },
  };

  return { ok: true };
}

/**
 * 確定性推算對指定魔物的平均擊殺時間、每小時收益、口糧／彈藥續航、環境傷害與安全等級（供 UI 策略回饋）
 */
export function estimateCombatMetrics(
  derivedStats,
  monster,
  foodDef = null,
  foodQty = 0,
  autoEatThreshold = 0.4,
  layer = null,
  ammoQty = 0
) {
  const playerStyle = derivedStats.combatStyle || 'melee';
  const monsterStyle = monster.combatStyle || 'melee';
  const triangle = getCombatTriangleMod(playerStyle, monsterStyle);

  const playerHitChance = calcEffectiveHitChance(derivedStats.accuracy, monster.stats.evasion || 0);
  const monHitChance = calcEffectiveHitChance(monster.stats.accuracy, derivedStats.evasion);
  const basePlayerDmg = calcCombatHitDamage(derivedStats.attack, monster.stats.defense, {
    attackerStyle: playerStyle,
    damageType: 'physical',
    triangleMultiplier: triangle.dmgDealtMult,
  });
  const avgHitDmg = basePlayerDmg * (1 + derivedStats.critChance * (derivedStats.critMultiplier - 1));
  const expectedDmgPerSwing = Math.max(0.1, avgHitDmg * playerHitChance);
  const expectedSwings = Math.ceil(monster.stats.maxHp / expectedDmgPerSwing);
  const fightTimeMs = expectedSwings * derivedStats.attackSpeedMs;
  const avgKillTimeMs = fightTimeMs + monster.respawnTimeMs;

  const killsPerHour = 3600000 / avgKillTimeMs;
  const xpPerHour = killsPerHour * monster.combatXp;
  const avgGold = (monster.goldRange[0] + monster.goldRange[1]) / 2;
  const goldPerHour = killsPerHour * avgGold;

  const monMaxHit = calcCombatHitDamage(monster.stats.attack, derivedStats.defense, {
    attackerStyle: monsterStyle,
    damageType: monster.damageType || 'physical',
    hazardResist: derivedStats.hazardResist,
    triangleMultiplier: triangle.dmgTakenMult,
  });
  const monSwingsPerFight = Math.floor(fightTimeMs / monster.stats.attackSpeedMs);
  const hazard = calcLayerHazardDps(layer, derivedStats);
  const hazardDmgPerKill = hazard.active ? hazard.dps * (fightTimeMs / 1000) : 0;
  const expectedDmgTakenPerKill = monSwingsPerFight * monHitChance * monMaxHit + hazardDmgPerKill;
  const autoEatLine = Math.floor(derivedStats.maxHp * autoEatThreshold);
  const lethalRisk = monMaxHit >= autoEatLine || monMaxHit >= derivedStats.maxHp;

  const foodHeal = foodDef?.consumable?.healAmount || 0;
  const foodPerHour = foodHeal > 0 ? (expectedDmgTakenPerKill * killsPerHour) / foodHeal : 0;
  let foodSustainMs = Infinity;
  if (expectedDmgTakenPerKill > 0) {
    if (foodHeal <= 0 || foodQty <= 0) {
      foodSustainMs = 0;
    } else {
      foodSustainMs = ((foodQty * foodHeal) / expectedDmgTakenPerKill) * avgKillTimeMs;
    }
  }

  const missingAmmo = Boolean(derivedStats.requiresAmmo && !derivedStats.ammoReady);
  const ammoPerHour = derivedStats.requiresAmmo ? expectedSwings * killsPerHour : 0;
  const ammoSustainMs = derivedStats.requiresAmmo
    ? missingAmmo || ammoQty <= 0
      ? 0
      : (ammoQty / expectedSwings) * avgKillTimeMs
    : Infinity;

  const lethalNoFood = (foodHeal <= 0 || foodQty <= 0) && expectedDmgTakenPerKill >= derivedStats.maxHp;

  let safetyLevel = 'safe';
  if (lethalRisk || lethalNoFood || missingAmmo) {
    safetyLevel = 'danger';
  } else if (
    (expectedDmgTakenPerKill > 0 && (foodHeal <= 0 || foodQty <= 0 || foodSustainMs < 10 * 60 * 1000)) ||
    (derivedStats.requiresAmmo && ammoSustainMs < 10 * 60 * 1000)
  ) {
    safetyLevel = 'warn';
  }

  return {
    playerStyle,
    monsterStyle,
    triangle,
    playerHitChance,
    monHitChance,
    basePlayerDmg,
    monMaxHit,
    expectedSwings,
    avgKillTimeMs,
    killsPerHour,
    xpPerHour,
    goldPerHour,
    hazard,
    hazardDmgPerKill,
    expectedDmgTakenPerKill,
    foodPerHour,
    foodSustainMs,
    missingAmmo,
    ammoPerHour,
    ammoSustainMs,
    lethalRisk,
    lethalNoFood,
    safetyLevel,
  };
}

function rollInt(min, max, rng) {
  if (max <= min) return min;
  return min + Math.floor(rng() * (max - min + 1));
}

export function grantMonsterRewards(state, monster, gameData, rng = Math.random) {
  const xpRes = addSkillXp(state, 'combat', monster.combatXp);
  const goldGained = rollInt(monster.goldRange[0], monster.goldRange[1], rng);
  state.progression.gold += goldGained;

  const gainedItems = {};
  const lostItems = {};
  for (const drop of monster.drops || []) {
    if (drop.chance < 1.0 && rng() >= drop.chance) continue;
    const qty = rollInt(drop.minQty, drop.maxQty, rng);
    const itemDef = gameData.items[drop.itemId];
    if (!itemDef) continue;

    if (itemDef.stackable) {
      if (addStackable(state, drop.itemId, qty)) {
        gainedItems[drop.itemId] = (gainedItems[drop.itemId] || 0) + qty;
      } else {
        lostItems[drop.itemId] = (lostItems[drop.itemId] || 0) + qty;
      }
    } else {
      for (let i = 0; i < qty; i += 1) {
        const uid = addEquipmentInstance(state, drop.itemId);
        if (uid) {
          gainedItems[drop.itemId] = (gainedItems[drop.itemId] || 0) + 1;
        } else {
          lostItems[drop.itemId] = (lostItems[drop.itemId] || 0) + 1;
        }
      }
    }
  }

  let bossFirstDefeated = false;
  if (monster.isBoss && !state.progression.defeatedBosses.includes(monster.id)) {
    state.progression.defeatedBosses.push(monster.id);
    bossFirstDefeated = true;
  }
  const unlockedLayers = checkLayerUnlocks(state, gameData);

  return {
    xpGained: monster.combatXp,
    levelsGained: xpRes.levelsGained,
    goldGained,
    gainedItems,
    lostItems,
    bossFirstDefeated,
    unlockedLayers,
  };
}

export function tickCombat(state, dtMs, gameData, rng = Math.random) {
  const result = {
    kills: 0,
    xpGained: 0,
    levelsGained: 0,
    goldGained: 0,
    gainedItems: {},
    lostItems: {},
    foodConsumed: 0,
    ammoConsumed: 0,
    ammoItemId: null,
    ammoExhausted: false,
    damageDealt: 0,
    damageTaken: 0,
    hazardDamageTaken: 0,
    critsDealt: 0,
    dodges: 0,
    playerDied: false,
    retreated: false,
    bossFirstDefeated: false,
    bossDefeatedId: null,
    unlockedLayers: [],
    potionExhausted: null,
    events: [],
    hitEffects: [],
  };

  const pushHitEffect = (eff) => {
    if (result.hitEffects.length < 16) result.hitEffects.push(eff);
  };

  if (state.activeAction.type !== 'combat' || dtMs <= 0) {
    return result;
  }

  const monster = gameData.monsters[state.activeAction.monsterId];
  if (!monster) {
    stopAction(state);
    return result;
  }

  const layer = gameData.layers?.[monster.layerId] || null;
  const monsterStyle = monster.combatStyle || 'melee';

  if (!state.activeAction.combatState) {
    state.activeAction.combatState = {
      monsterHp: monster.stats.maxHp,
      playerAttackTimerMs: 0,
      monsterAttackTimerMs: 0,
      hazardTimerMs: 0,
      respawnTimerMs: 0,
      inRespawn: false,
    };
  }

  const handlePlayerSurvivalCheck = (derived) => {
    if (state.player.hp <= 0) {
      result.playerDied = true;
      result.events.push(`生命耗盡，緊急撤回營地休整！`);
      state.player.hp = Math.max(1, Math.floor(derived.maxHp * 0.5));
      stopAction(state);
      return true;
    }

    const eatRes = tryAutoEat(state, derived, gameData);
    result.foodConsumed += eatRes.foodConsumed;
    if (eatRes.foodConsumed > 0) {
      pushHitEffect({ target: 'player', kind: 'heal', amount: Math.round(eatRes.hpHealed) });
      result.events.push(`自動進食回復了 ${eatRes.hpHealed} 點生命`);
    } else if (
      state.settings?.autoRetreatOnLowFood &&
      state.player.hp <= derived.maxHp * (state.player.foodSlot.autoEatThreshold ?? 0.4)
    ) {
      const foodId = state.player.foodSlot.itemId;
      if (!foodId || getItemCount(state, foodId) === 0) {
        result.retreated = true;
        result.events.push(`口糧不足且生命低於安全線，已自動撤退！`);
        stopAction(state);
        return true;
      }
    }
    return false;
  };

  let remainingMs = Math.floor(dtMs);
  const STEP_MS = 100;

  while (remainingMs > 0 && state.activeAction.type === 'combat') {
    const step = Math.min(remainingMs, STEP_MS);
    remainingMs -= step;

    const cs = state.activeAction.combatState;
    const derived = derivePlayerStats(state, gameData);
    const playerStyle = derived.combatStyle || 'melee';
    const triangle = getCombatTriangleMod(playerStyle, monsterStyle);

    if (cs.inRespawn) {
      cs.respawnTimerMs += step;
      if (cs.respawnTimerMs >= monster.respawnTimeMs) {
        cs.inRespawn = false;
        cs.respawnTimerMs = 0;
        cs.monsterHp = monster.stats.maxHp;
        cs.playerAttackTimerMs = 0;
        cs.monsterAttackTimerMs = 0;
        cs.hazardTimerMs = 0;
      }
      continue;
    }

    const preEat = tryAutoEat(state, derived, gameData);
    result.foodConsumed += preEat.foodConsumed;
    if (preEat.foodConsumed > 0) {
      pushHitEffect({ target: 'player', kind: 'heal', amount: Math.round(preEat.hpHealed) });
    }

    cs.playerAttackTimerMs += step;
    cs.monsterAttackTimerMs += step;
    cs.hazardTimerMs = (cs.hazardTimerMs || 0) + step;

    // 層界環境減益：每秒結算一次（抗性達門檻則免疫）
    if (cs.hazardTimerMs >= 1000) {
      cs.hazardTimerMs -= 1000;
      const hazard = calcLayerHazardDps(layer, derived);
      if (hazard.active && hazard.dps > 0) {
        state.player.hp = Math.max(0, state.player.hp - hazard.dps);
        result.damageTaken += hazard.dps;
        result.hazardDamageTaken += hazard.dps;
        pushHitEffect({ target: 'player', kind: 'hazard', amount: hazard.dps });
        const hazardLabel = HAZARD_LABELS[hazard.type] || '⚠️ 層界環境傷害';
        result.events.push(`${hazardLabel}對你造成 ${hazard.dps} 點傷害`);
        if (handlePlayerSurvivalCheck(derived)) break;
      }
    }

    if (cs.playerAttackTimerMs >= derived.attackSpeedMs) {
      if (derived.requiresAmmo) {
        if (!derived.activeAmmoId || getItemCount(state, derived.activeAmmoId) <= 0) {
          result.retreated = true;
          result.ammoExhausted = true;
          const ammoLabel = playerStyle === 'ranged' ? '箭矢' : '符文';
          result.events.push(`⚠️ ${ammoLabel}已耗盡，已自動撤回營地補充！`);
          stopAction(state);
          break;
        }
        removeStackable(state, derived.activeAmmoId, 1);
        result.ammoConsumed += 1;
        result.ammoItemId = derived.activeAmmoId;
      }

      cs.playerAttackTimerMs -= derived.attackSpeedMs;
      const playerHitChance = calcEffectiveHitChance(derived.accuracy, monster.stats.evasion || 0);
      if (rng() < playerHitChance) {
        let dmg = calcCombatHitDamage(derived.attack, monster.stats.defense, {
          attackerStyle: playerStyle,
          damageType: 'physical',
          triangleMultiplier: triangle.dmgDealtMult,
        });
        const isCrit = rng() < derived.critChance;
        if (isCrit) {
          dmg = Math.max(dmg + 1, Math.floor(dmg * derived.critMultiplier));
          result.critsDealt += 1;
        }
        cs.monsterHp = Math.max(0, cs.monsterHp - dmg);
        result.damageDealt += dmg;
        pushHitEffect({ target: 'monster', kind: isCrit ? 'crit' : 'damage', amount: dmg });
        result.events.push(
          isCrit ? `💥 暴擊！你對${monster.name}造成 ${dmg} 點傷害` : `你對${monster.name}造成 ${dmg} 點傷害`
        );
      } else {
        pushHitEffect({ target: 'monster', kind: 'dodge', amount: 0 });
        result.events.push(`你的攻擊被${monster.name}迴避了`);
      }

      if (cs.monsterHp <= 0) {
        const rewards = grantMonsterRewards(state, monster, gameData, rng);
        result.kills += 1;
        result.xpGained += rewards.xpGained;
        result.levelsGained += rewards.levelsGained;
        result.goldGained += rewards.goldGained;
        for (const [itemId, qty] of Object.entries(rewards.gainedItems)) {
          result.gainedItems[itemId] = (result.gainedItems[itemId] || 0) + qty;
        }
        for (const [itemId, qty] of Object.entries(rewards.lostItems || {})) {
          result.lostItems[itemId] = (result.lostItems[itemId] || 0) + qty;
          const lostDef = gameData.items[itemId];
          result.events.push(`🎒 倉庫已滿，掉落的${lostDef?.name || itemId} ×${qty} 無法拾取！`);
        }
        if (rewards.bossFirstDefeated) {
          result.bossFirstDefeated = true;
          result.bossDefeatedId = monster.id;
        }
        if (rewards.unlockedLayers.length > 0) {
          result.unlockedLayers.push(...rewards.unlockedLayers);
        }

        const potRes = consumePotionCharges(state, 'combat', 1, gameData);
        if (potRes.exhausted && potRes.itemId) {
          result.potionExhausted = potRes.itemId;
          const postDerived = derivePlayerStats(state, gameData);
          if (state.player.hp > postDerived.maxHp) state.player.hp = postDerived.maxHp;
        }

        pushHitEffect({
          target: 'monster',
          kind: 'kill',
          amount: rewards.goldGained,
          xpGained: rewards.xpGained,
          gainedItems: rewards.gainedItems,
        });
        result.events.push(`擊敗 ${monster.name}！獲得 ${rewards.goldGained} 金幣與 ${rewards.xpGained} 經驗`);

        cs.inRespawn = true;
        cs.respawnTimerMs = 0;
        cs.playerAttackTimerMs = 0;
        cs.monsterAttackTimerMs = 0;
        cs.hazardTimerMs = 0;
        continue;
      }
    }

    if (cs.monsterAttackTimerMs >= monster.stats.attackSpeedMs) {
      cs.monsterAttackTimerMs -= monster.stats.attackSpeedMs;
      const monHitChance = calcEffectiveHitChance(monster.stats.accuracy, derived.evasion);
      if (rng() < monHitChance) {
        const dmg = calcCombatHitDamage(monster.stats.attack, derived.defense, {
          attackerStyle: monsterStyle,
          damageType: monster.damageType || 'physical',
          hazardResist: derived.hazardResist,
          triangleMultiplier: triangle.dmgTakenMult,
        });
        state.player.hp = Math.max(0, state.player.hp - dmg);
        result.damageTaken += dmg;
        pushHitEffect({ target: 'player', kind: 'damage', amount: dmg });
        result.events.push(`${monster.name}對你造成 ${dmg} 點傷害`);
      } else {
        result.dodges += 1;
        pushHitEffect({ target: 'player', kind: 'dodge', amount: 0 });
        result.events.push(`💨 你成功迴避了${monster.name}的攻擊`);
      }

      if (handlePlayerSurvivalCheck(derived)) break;
    }
  }

  return result;
}
