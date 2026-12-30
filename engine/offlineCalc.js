import {
  calcHitDamage,
  calcMitigatedDamage,
  calcEffectiveHitChance,
  derivePlayerStats,
} from './formulas.js';
import {
  addSkillXp,
  addRecipeMasteryXp,
  addStackable,
  addEquipmentInstance,
  removeStackable,
  getItemCount,
  getUsedInventorySlots,
  getRecipeActionTimeMs,
  stopAction,
} from './actionRunner.js';
import { checkLayerUnlocks } from './combatEngine.js';

export function sampleBinomial(trials, chance, rng = Math.random) {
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

function calcOfflineSkillLimit(state, recipe, effectiveMs, gameData) {
  const actionTimeMs = getRecipeActionTimeMs(state, recipe);
  const totalTimeMs = effectiveMs + (state.activeAction.progressMs || 0);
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

  const candidateMax = Math.min(timeLimitCount, inputLimitCount);
  if (candidateMax <= 0) {
    return { completions: 0, actionTimeMs, stoppedReason: inputLimitCount <= 0 ? 'insufficient_inputs' : null };
  }

  let freedIfExhausted = 0;
  if (Number.isFinite(inputLimitCount)) {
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
      return { completions: candidateMax, actionTimeMs, stoppedReason: null };
    }
    if (Number.isFinite(inputLimitCount) && candidateMax === inputLimitCount && baseFreeSlots + freedIfExhausted >= newStackableSlotsNeeded) {
      return { completions: candidateMax, actionTimeMs, stoppedReason: 'insufficient_inputs' };
    }
    return { completions: 0, actionTimeMs, stoppedReason: 'inventory_full' };
  }

  const availableWithoutFree = baseFreeSlots - newStackableSlotsNeeded;
  let equipSlotLimitCount = availableWithoutFree >= 0 ? Math.floor(availableWithoutFree / equipOutputsPerAction) : 0;

  if (Number.isFinite(inputLimitCount) && inputLimitCount <= timeLimitCount) {
    const availableWithFree = baseFreeSlots + freedIfExhausted - newStackableSlotsNeeded;
    if (availableWithFree >= inputLimitCount * equipOutputsPerAction) {
      equipSlotLimitCount = Math.max(equipSlotLimitCount, inputLimitCount);
    }
  }

  const completions = Math.max(0, Math.min(timeLimitCount, inputLimitCount, equipSlotLimitCount));
  let stoppedReason = null;
  if (completions < timeLimitCount) {
    stoppedReason = inputLimitCount <= equipSlotLimitCount ? 'insufficient_inputs' : 'inventory_full';
  }
  return { completions, actionTimeMs, stoppedReason };
}

function simulateCombatSample(playerStats, monster, foodHealAmount, autoEatThreshold, rng) {
  const SAMPLE_FIGHTS = 10;
  let totalTimeMs = 0;
  let totalDamageTaken = 0;
  const thresholdHp = playerStats.maxHp * autoEatThreshold;
  const playerHitChance = calcEffectiveHitChance(playerStats.accuracy, monster.stats.evasion || 0);
  const monHitChance = calcEffectiveHitChance(monster.stats.accuracy, playerStats.evasion);

  for (let fight = 0; fight < SAMPLE_FIGHTS; fight += 1) {
    let monsterHp = monster.stats.maxHp;
    // 每場樣本從滿血起算，只估平均承傷；可持續擊殺數由口糧與血量緩衝另行計算，
    // 否則沒帶口糧時樣本血量跨場耗盡，會誤判成完全不能離線戰鬥。
    let hp = playerStats.maxHp;
    let playerTimer = 0;
    let monsterTimer = 0;
    let fightElapsedMs = 0;
    const MAX_FIGHT_MS = 10 * 60 * 1000;

    while (monsterHp > 0 && fightElapsedMs < MAX_FIGHT_MS) {
      const nextPlayer = playerStats.attackSpeedMs - playerTimer;
      const nextMonster = monster.stats.attackSpeedMs - monsterTimer;
      const step = Math.max(1, Math.min(nextPlayer, nextMonster));

      playerTimer += step;
      monsterTimer += step;
      fightElapsedMs += step;

      if (playerTimer >= playerStats.attackSpeedMs) {
        playerTimer -= playerStats.attackSpeedMs;
        if (rng() < playerHitChance) {
          let dmg = calcHitDamage(playerStats.attack, monster.stats.defense);
          if (rng() < playerStats.critChance) {
            dmg = Math.max(dmg + 1, Math.floor(dmg * playerStats.critMultiplier));
          }
          monsterHp = Math.max(0, monsterHp - dmg);
        }
        if (monsterHp <= 0) break;
      }

      if (monsterTimer >= monster.stats.attackSpeedMs) {
        monsterTimer -= monster.stats.attackSpeedMs;
        if (rng() < monHitChance) {
          const dmg = calcMitigatedDamage(
            monster.stats.attack,
            playerStats.defense,
            monster.damageType || 'physical',
            playerStats.hazardResist
          );
          hp -= dmg;
          totalDamageTaken += dmg;
        }
        if (hp <= 0) {
          return { safe: false, avgKillTimeMs: 0, avgDamagePerKill: 0 };
        }
        if (foodHealAmount > 0) {
          while (hp <= thresholdHp && hp < playerStats.maxHp) {
            hp = Math.min(playerStats.maxHp, hp + foodHealAmount);
          }
        }
      }
    }

    if (monsterHp > 0) {
      return { safe: false, avgKillTimeMs: 0, avgDamagePerKill: 0 };
    }

    totalTimeMs += fightElapsedMs + monster.respawnTimeMs;
  }

  return {
    safe: true,
    avgKillTimeMs: Math.max(1000, Math.round(totalTimeMs / SAMPLE_FIGHTS)),
    avgDamagePerKill: totalDamageTaken / SAMPLE_FIGHTS,
  };
}

export function calculateOfflineProgress(state, nowMs, gameData, rng = Math.random) {
  const lastSavedAt = state.meta?.lastSavedAt ?? nowMs;
  const rawElapsedMs = nowMs - lastSavedAt;

  const summary = {
    elapsedMs: 0,
    effectiveMs: 0,
    capped: false,
    clockRollback: false,
    actionType: state.activeAction.type,
    actionName: '',
    completions: 0,
    kills: 0,
    xpGained: 0,
    levelsGained: 0,
    goldGained: 0,
    gainedItems: {},
    lostItems: {},
    consumedItems: {},
    retreated: false,
    retreatReason: null,
    stoppedReason: null,
    bossFirstDefeated: false,
    unlockedLayers: [],
  };

  if (rawElapsedMs < 0) {
    summary.clockRollback = true;
    state.meta.lastSavedAt = nowMs;
    return summary;
  }

  if (rawElapsedMs === 0 || state.activeAction.type === 'idle') {
    state.meta.lastSavedAt = nowMs;
    return summary;
  }

  const capHours = state.settings?.offlineCapHours ?? 24;
  const capMs = capHours * 3600 * 1000;
  summary.elapsedMs = rawElapsedMs;
  summary.capped = rawElapsedMs > capMs;
  summary.effectiveMs = Math.min(rawElapsedMs, capMs);

  state.meta.totalPlayTimeMs = (state.meta.totalPlayTimeMs || 0) + summary.effectiveMs;

  if (state.activeAction.type === 'skill') {
    const recipe = gameData.recipes[state.activeAction.recipeId];
    if (!recipe) {
      stopAction(state);
      state.meta.lastSavedAt = nowMs;
      return summary;
    }

    summary.actionName = recipe.name;
    const { completions, actionTimeMs, stoppedReason } = calcOfflineSkillLimit(
      state,
      recipe,
      summary.effectiveMs,
      gameData
    );

    summary.completions = completions;
    summary.stoppedReason = stoppedReason;

    if (completions > 0) {
      for (const input of recipe.inputs || []) {
        const totalNeed = input.qty * completions;
        removeStackable(state, input.itemId, totalNeed);
        summary.consumedItems[input.itemId] = (summary.consumedItems[input.itemId] || 0) + totalNeed;
      }

      for (const output of recipe.outputs || []) {
        const procs = sampleBinomial(completions, output.chance, rng);
        const totalQty = procs * output.qty;
        if (totalQty <= 0) continue;

        const itemDef = gameData.items[output.itemId];
        if (!itemDef) continue;

        if (itemDef.stackable) {
          if (addStackable(state, output.itemId, totalQty)) {
            summary.gainedItems[output.itemId] = (summary.gainedItems[output.itemId] || 0) + totalQty;
          } else {
            summary.lostItems[output.itemId] = (summary.lostItems[output.itemId] || 0) + totalQty;
          }
        } else {
          let added = 0;
          for (let i = 0; i < totalQty; i += 1) {
            if (addEquipmentInstance(state, output.itemId)) {
              added += 1;
            } else {
              break;
            }
          }
          if (added > 0) {
            summary.gainedItems[output.itemId] = (summary.gainedItems[output.itemId] || 0) + added;
          }
          if (added < totalQty) {
            summary.lostItems[output.itemId] = (summary.lostItems[output.itemId] || 0) + (totalQty - added);
          }
        }
      }

      const totalXp = recipe.xp * completions;
      const totalMasteryXp = recipe.masteryXp * completions;
      const xpRes = addSkillXp(state, recipe.skillId, totalXp);
      addRecipeMasteryXp(state, recipe.skillId, recipe.id, totalMasteryXp);

      summary.xpGained = totalXp;
      summary.levelsGained = xpRes.levelsGained;
    }

    if (stoppedReason) {
      stopAction(state);
    } else {
      const totalTimeMs = summary.effectiveMs + (state.activeAction.progressMs || 0);
      state.activeAction.progressMs = totalTimeMs - completions * actionTimeMs;
    }

    state.meta.lastSavedAt = nowMs;
    return summary;
  }

  if (state.activeAction.type === 'combat') {
    const monster = gameData.monsters[state.activeAction.monsterId];
    if (!monster) {
      stopAction(state);
      state.meta.lastSavedAt = nowMs;
      return summary;
    }

    summary.actionName = `討伐 ${monster.name}`;
    const playerStats = derivePlayerStats(state, gameData);
    const autoEatThreshold = state.player.foodSlot?.autoEatThreshold ?? 0.4;
    const autoEatLine = Math.floor(playerStats.maxHp * autoEatThreshold);
    const monsterMaxHit = calcMitigatedDamage(
      monster.stats.attack,
      playerStats.defense,
      monster.damageType || 'physical',
      playerStats.hazardResist
    );

    const foodId = state.player.foodSlot?.itemId;
    const foodDef = foodId ? gameData.items[foodId] : null;
    const foodHealAmount = foodDef?.consumable?.healAmount || 0;
    const ownedFood = foodId ? getItemCount(state, foodId) : 0;

    if (monsterMaxHit >= autoEatLine || monsterMaxHit >= playerStats.maxHp) {
      summary.retreated = true;
      summary.retreatReason = 'lethal_hit_risk';
      stopAction(state);
      state.meta.lastSavedAt = nowMs;
      return summary;
    }

    const sample = simulateCombatSample(playerStats, monster, foodHealAmount, autoEatThreshold, rng);
    if (!sample.safe) {
      summary.retreated = true;
      summary.retreatReason = 'unsafe_combat';
      stopAction(state);
      state.meta.lastSavedAt = nowMs;
      return summary;
    }

    const timeKills = Math.floor(summary.effectiveMs / sample.avgKillTimeMs);
    let safeKills = timeKills;
    let foodNeeded = 0;

    if (sample.avgDamagePerKill > 0) {
      const hpBuffer = Math.max(0, state.player.hp - autoEatLine);
      const totalFoodHeal = ownedFood * foodHealAmount;
      const maxSustainableKills = Math.floor((hpBuffer + totalFoodHeal) / sample.avgDamagePerKill);

      if (maxSustainableKills < timeKills) {
        safeKills = Math.max(0, maxSustainableKills);
        if (state.settings?.autoRetreatOnLowFood) {
          summary.retreated = true;
          summary.retreatReason = 'low_food';
        }
      }

      const totalExpectedDamage = safeKills * sample.avgDamagePerKill;
      const damageBeyondBuffer = Math.max(0, totalExpectedDamage - hpBuffer);
      foodNeeded = foodHealAmount > 0 ? Math.min(ownedFood, Math.ceil(damageBeyondBuffer / foodHealAmount)) : 0;
    }

    summary.kills = safeKills;
    summary.completions = safeKills;

    if (foodNeeded > 0 && foodId) {
      removeStackable(state, foodId, foodNeeded);
      summary.consumedItems[foodId] = (summary.consumedItems[foodId] || 0) + foodNeeded;
    }

    if (safeKills > 0) {
      const totalXp = monster.combatXp * safeKills;
      const xpRes = addSkillXp(state, 'combat', totalXp);
      summary.xpGained = totalXp;
      summary.levelsGained = xpRes.levelsGained;

      const [minG, maxG] = monster.goldRange;
      const avgGold = (minG + maxG) / 2;
      const goldGained =
        safeKills <= 200
          ? Array.from({ length: safeKills }, () => minG + Math.floor(rng() * (maxG - minG + 1))).reduce((a, b) => a + b, 0)
          : Math.round(avgGold * safeKills);
      state.progression.gold += goldGained;
      summary.goldGained = goldGained;

      for (const drop of monster.drops || []) {
        const procs = sampleBinomial(safeKills, drop.chance, rng);
        if (procs <= 0) continue;
        const avgQty = (drop.minQty + drop.maxQty) / 2;
        const totalQty =
          procs <= 200
            ? Array.from({ length: procs }, () => drop.minQty + Math.floor(rng() * (drop.maxQty - drop.minQty + 1))).reduce(
                (a, b) => a + b,
                0
              )
            : Math.round(avgQty * procs);

        const itemDef = gameData.items[drop.itemId];
        if (!itemDef || totalQty <= 0) continue;

        if (itemDef.stackable) {
          if (addStackable(state, drop.itemId, totalQty)) {
            summary.gainedItems[drop.itemId] = (summary.gainedItems[drop.itemId] || 0) + totalQty;
          } else {
            summary.lostItems[drop.itemId] = (summary.lostItems[drop.itemId] || 0) + totalQty;
          }
        } else {
          let added = 0;
          for (let i = 0; i < totalQty; i += 1) {
            if (addEquipmentInstance(state, drop.itemId)) {
              added += 1;
            } else {
              break;
            }
          }
          if (added > 0) {
            summary.gainedItems[drop.itemId] = (summary.gainedItems[drop.itemId] || 0) + added;
          }
          if (added < totalQty) {
            summary.lostItems[drop.itemId] = (summary.lostItems[drop.itemId] || 0) + (totalQty - added);
          }
        }
      }

      if (monster.isBoss && !state.progression.defeatedBosses.includes(monster.id)) {
        state.progression.defeatedBosses.push(monster.id);
        summary.bossFirstDefeated = true;
      }
      summary.unlockedLayers = checkLayerUnlocks(state, gameData);
    }

    // 結算後 HP 要反映實際承傷與進食，否則口糧白吃、血量白掉
    if (safeKills > 0 && sample.avgDamagePerKill > 0) {
      const endHp = state.player.hp - safeKills * sample.avgDamagePerKill + foodNeeded * foodHealAmount;
      state.player.hp = Math.max(1, Math.min(playerStats.maxHp, Math.round(endHp)));
    }

    if (summary.retreated) {
      stopAction(state);
    }

    state.meta.lastSavedAt = nowMs;
    return summary;
  }

  state.meta.lastSavedAt = nowMs;
  return summary;
}
