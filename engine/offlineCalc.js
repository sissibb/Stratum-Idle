import {
  calcCombatHitDamage,
  getCombatTriangleMod,
  calcEffectiveHitChance,
  calcLayerHazardDps,
  getMasteryPoolBonuses,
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
  getFreeInventorySlots,
  getRecipeActionTimeMs,
  canRunSkillRecipe,
  getActiveQueueItem,
  advanceQueueAfterItem,
  consumePotionCharges,
  stopAction,
} from './actionRunner.js';
import { checkLayerUnlocks } from './combatEngine.js';
import { calculateOfflineGolemProgress } from './golemEngine.js';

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

function calcOfflineSkillLimit(state, recipe, effectiveMs, gameData, maxTargetCount = Infinity) {
  const actionTimeMs = getRecipeActionTimeMs(state, recipe, gameData);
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
      if (Number.isFinite(maxTargetCount) && candidateMax === maxTargetCount && maxTargetCount <= timeLimitCount && maxTargetCount <= inputLimitCount) {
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
        Number.isFinite(maxTargetCount) && candidateMax === maxTargetCount
          ? 'target_reached'
          : 'insufficient_inputs';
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

function applyOfflineSkillCompletions(state, recipe, completions, gameData, rng, summary) {
  let xpGained = 0;
  let levelsGained = 0;
  if (completions <= 0) {
    return { xpGained, levelsGained };
  }

  const poolBonuses = getMasteryPoolBonuses(state, recipe.skillId, gameData);
  const canSafelyPreserve =
    (recipe.inputs?.length || 0) > 0 &&
    poolBonuses.preserveChance > 0 &&
    getFreeInventorySlots(state) >= 1;
  const savedActions = canSafelyPreserve ? sampleBinomial(completions, poolBonuses.preserveChance, rng) : 0;
  const chargedInputActions = Math.max(0, completions - savedActions);

  if (chargedInputActions > 0) {
    for (const input of recipe.inputs || []) {
      const totalNeed = input.qty * chargedInputActions;
      removeStackable(state, input.itemId, totalNeed);
      summary.consumedItems[input.itemId] = (summary.consumedItems[input.itemId] || 0) + totalNeed;
    }
  }

  const extraDoubleProcs = poolBonuses.doubleChance > 0 ? sampleBinomial(completions, poolBonuses.doubleChance, rng) : 0;
  const effectiveOutputTrials = completions + extraDoubleProcs;

  for (const output of recipe.outputs || []) {
    const procs = sampleBinomial(effectiveOutputTrials, output.chance, rng);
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

  const potRes = consumePotionCharges(state, 'skill', completions, gameData);
  if (potRes.bottlesConsumed > 0 && potRes.itemId) {
    summary.consumedItems[potRes.itemId] = (summary.consumedItems[potRes.itemId] || 0) + potRes.bottlesConsumed;
  }

  const totalXp = Math.round(recipe.xp * poolBonuses.xpMultiplier) * completions;
  const totalMasteryXp = recipe.masteryXp * completions;
  const xpRes = addSkillXp(state, recipe.skillId, totalXp);
  addRecipeMasteryXp(state, recipe.skillId, recipe.id, totalMasteryXp);

  xpGained = totalXp;
  levelsGained = xpRes.levelsGained;
  summary.xpGained += totalXp;
  summary.levelsGained += xpRes.levelsGained;
  summary.completions += completions;

  return { xpGained, levelsGained };
}

function simulateCombatSample(playerStats, monster, foodHealAmount, autoEatThreshold, rng, layer = null) {
  const SAMPLE_FIGHTS = 10;
  let totalTimeMs = 0;
  let totalDamageTaken = 0;
  let totalPlayerSwings = 0;
  const thresholdHp = playerStats.maxHp * autoEatThreshold;
  const playerStyle = playerStats.combatStyle || 'melee';
  const monsterStyle = monster.combatStyle || 'melee';
  const triangle = getCombatTriangleMod(playerStyle, monsterStyle);
  const playerHitChance = calcEffectiveHitChance(playerStats.accuracy, monster.stats.evasion || 0);
  const monHitChance = calcEffectiveHitChance(monster.stats.accuracy, playerStats.evasion);
  const hazard = calcLayerHazardDps(layer, playerStats);

  for (let fight = 0; fight < SAMPLE_FIGHTS; fight += 1) {
    let monsterHp = monster.stats.maxHp;
    // 每場樣本從滿血起算，只估平均承傷；可持續擊殺數由口糧與血量緩衝另行計算，
    // 否則沒帶口糧時樣本血量跨場耗盡，會誤判成完全不能離線戰鬥。
    let hp = playerStats.maxHp;
    let playerTimer = 0;
    let monsterTimer = 0;
    let hazardTimer = 0;
    let fightElapsedMs = 0;
    const MAX_FIGHT_MS = 10 * 60 * 1000;

    while (monsterHp > 0 && fightElapsedMs < MAX_FIGHT_MS) {
      const nextPlayer = playerStats.attackSpeedMs - playerTimer;
      const nextMonster = monster.stats.attackSpeedMs - monsterTimer;
      const nextHazard = hazard.active ? 1000 - hazardTimer : Infinity;
      const step = Math.max(1, Math.min(nextPlayer, nextMonster, nextHazard));

      playerTimer += step;
      monsterTimer += step;
      if (hazard.active) hazardTimer += step;
      fightElapsedMs += step;

      if (hazard.active && hazardTimer >= 1000) {
        hazardTimer -= 1000;
        hp -= hazard.dps;
        totalDamageTaken += hazard.dps;
        if (hp <= 0) {
          return { safe: false, avgKillTimeMs: 0, avgDamagePerKill: 0, avgSwingsPerKill: 0 };
        }
        if (foodHealAmount > 0) {
          while (hp <= thresholdHp && hp < playerStats.maxHp) {
            hp = Math.min(playerStats.maxHp, hp + foodHealAmount);
          }
        }
      }

      if (playerTimer >= playerStats.attackSpeedMs) {
        playerTimer -= playerStats.attackSpeedMs;
        totalPlayerSwings += 1;
        if (rng() < playerHitChance) {
          let dmg = calcCombatHitDamage(playerStats.attack, monster.stats.defense, {
            attackerStyle: playerStyle,
            damageType: 'physical',
            triangleMultiplier: triangle.dmgDealtMult,
          });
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
          const dmg = calcCombatHitDamage(monster.stats.attack, playerStats.defense, {
            attackerStyle: monsterStyle,
            damageType: monster.damageType || 'physical',
            hazardResist: playerStats.hazardResist,
            triangleMultiplier: triangle.dmgTakenMult,
          });
          hp -= dmg;
          totalDamageTaken += dmg;
        }
        if (hp <= 0) {
          return { safe: false, avgKillTimeMs: 0, avgDamagePerKill: 0, avgSwingsPerKill: 0 };
        }
        if (foodHealAmount > 0) {
          while (hp <= thresholdHp && hp < playerStats.maxHp) {
            hp = Math.min(playerStats.maxHp, hp + foodHealAmount);
          }
        }
      }
    }

    if (monsterHp > 0) {
      return { safe: false, avgKillTimeMs: 0, avgDamagePerKill: 0, avgSwingsPerKill: 0 };
    }

    totalTimeMs += fightElapsedMs + monster.respawnTimeMs;
  }

  return {
    safe: true,
    avgKillTimeMs: Math.max(1000, Math.round(totalTimeMs / SAMPLE_FIGHTS)),
    avgDamagePerKill: totalDamageTaken / SAMPLE_FIGHTS,
    avgSwingsPerKill: Math.max(1, totalPlayerSwings / SAMPLE_FIGHTS),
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
    usedQueue: false,
    queueSteps: [],
    golemSummary: null,
  };

  if (rawElapsedMs < 0) {
    summary.clockRollback = true;
    state.meta.lastSavedAt = nowMs;
    return summary;
  }

  const hasActiveGolem = Boolean(
    state.golem?.unlocked && state.golem?.level >= 1 && state.golem?.activeAction?.type === 'skill'
  );

  if (rawElapsedMs === 0 || (state.activeAction.type === 'idle' && !hasActiveGolem)) {
    state.meta.lastSavedAt = nowMs;
    return summary;
  }

  const capHours = state.settings?.offlineCapHours ?? 24;
  const capMs = capHours * 3600 * 1000;
  summary.elapsedMs = rawElapsedMs;
  summary.capped = rawElapsedMs > capMs;
  summary.effectiveMs = Math.min(rawElapsedMs, capMs);

  state.meta.totalPlayTimeMs = (state.meta.totalPlayTimeMs || 0) + summary.effectiveMs;

  const finalizeWithGolem = () => {
    if (hasActiveGolem && summary.effectiveMs > 0) {
      summary.golemSummary = calculateOfflineGolemProgress(state, summary.effectiveMs, gameData, rng);
    }
    state.meta.lastSavedAt = nowMs;
    return summary;
  };

  if (state.activeAction.type === 'skill') {
    const initialQueueItem = getActiveQueueItem(state);

    if (!initialQueueItem) {
      const recipe = gameData.recipes[state.activeAction.recipeId];
      if (!recipe) {
        stopAction(state);
        return finalizeWithGolem();
      }

      summary.actionName = recipe.name;
      const { completions, actionTimeMs, stoppedReason } = calcOfflineSkillLimit(
        state,
        recipe,
        summary.effectiveMs,
        gameData
      );

      summary.stoppedReason = stoppedReason;
      applyOfflineSkillCompletions(state, recipe, completions, gameData, rng, summary);

      if (stoppedReason) {
        stopAction(state);
      } else {
        const totalTimeMs = summary.effectiveMs + (state.activeAction.progressMs || 0);
        state.activeAction.progressMs = totalTimeMs - completions * actionTimeMs;
      }

      return finalizeWithGolem();
    }

    // 佇列連續離線結算：前項產出可即時供給後項加工，支援指定次數／MAX／無限與循環／自動跳項
    summary.usedQueue = true;
    let remainingMs = summary.effectiveMs;
    const MAX_OFFLINE_SEGMENTS = 5000;
    let segments = 0;
    let zeroProgressStreak = 0;
    const isLoopMode = Boolean(state.actionQueue?.loop);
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
        summary.queueSteps.push(entry);
        return;
      }

      summary.queueSteps.push({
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

    while (remainingMs > 0 && state.activeAction.type === 'skill' && segments < MAX_OFFLINE_SEGMENTS) {
      segments += 1;
      const qItem = getActiveQueueItem(state);
      if (!qItem) break;

      const recipe = gameData.recipes[qItem.recipeId];
      if (!recipe) {
        const adv = advanceQueueAfterItem(state, qItem.id, 'skipped', 'invalid_recipe', gameData);
        if (!adv.switched) {
          summary.stoppedReason = adv.stoppedReason;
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
        if (zeroProgressStreak > (state.actionQueue?.items?.length || 1)) {
          stopAction(state);
          summary.stoppedReason = 'queue_blocked';
          break;
        }
        const adv = advanceQueueAfterItem(
          state,
          qItem.id,
          isMaxDone ? 'completed' : 'skipped',
          preCheck.reason,
          gameData
        );
        if (!adv.switched) {
          summary.stoppedReason = adv.stoppedReason;
          break;
        }
        continue;
      }

      const maxTarget =
        qItem.mode === 'count' ? Math.max(0, qItem.targetCount - qItem.completedCount) : Infinity;
      if (maxTarget === 0) {
        const adv = advanceQueueAfterItem(state, qItem.id, 'completed', null, gameData);
        if (!adv.switched) {
          summary.stoppedReason = adv.stoppedReason;
          break;
        }
        continue;
      }

      const prevProgressMs = state.activeAction.progressMs || 0;
      const { completions, actionTimeMs, stoppedReason } = calcOfflineSkillLimit(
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
        const res = applyOfflineSkillCompletions(state, recipe, completions, gameData, rng, summary);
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
        const adv = advanceQueueAfterItem(state, qItem.id, 'completed', null, gameData);
        if (!adv.switched) {
          summary.stoppedReason = adv.stoppedReason;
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
        if (zeroProgressStreak > (state.actionQueue?.items?.length || 1)) {
          stopAction(state);
          summary.stoppedReason = 'queue_blocked';
          break;
        }
        const adv = advanceQueueAfterItem(
          state,
          qItem.id,
          isMaxDone ? 'completed' : 'skipped',
          stoppedReason,
          gameData
        );
        if (!adv.switched) {
          summary.stoppedReason = adv.stoppedReason;
          break;
        }
        continue;
      }

      // 時間在目前項目內耗盡
      const totalTimeMs = remainingMs + prevProgressMs;
      state.activeAction.progressMs = totalTimeMs - completions * actionTimeMs;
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

    summary.actionName =
      summary.queueSteps.length > 1
        ? `動作佇列（${summary.queueSteps.length} 項）`
        : summary.queueSteps[0]?.recipeName || '動作佇列';
    return finalizeWithGolem();
  }

  if (state.activeAction.type === 'combat') {
    const monster = gameData.monsters[state.activeAction.monsterId];
    if (!monster) {
      stopAction(state);
      return finalizeWithGolem();
    }

    summary.actionName = `討伐 ${monster.name}`;
    const layer = gameData.layers?.[monster.layerId] || null;
    const playerStats = derivePlayerStats(state, gameData);
    const playerStyle = playerStats.combatStyle || 'melee';
    const monsterStyle = monster.combatStyle || 'melee';
    const triangle = getCombatTriangleMod(playerStyle, monsterStyle);

    if (playerStats.requiresAmmo && !playerStats.ammoReady) {
      summary.retreated = true;
      summary.retreatReason = 'ammo_exhausted';
      stopAction(state);
      return finalizeWithGolem();
    }

    const autoEatThreshold = state.player.foodSlot?.autoEatThreshold ?? 0.4;
    const autoEatLine = Math.floor(playerStats.maxHp * autoEatThreshold);
    const monsterMaxHit = calcCombatHitDamage(monster.stats.attack, playerStats.defense, {
      attackerStyle: monsterStyle,
      damageType: monster.damageType || 'physical',
      hazardResist: playerStats.hazardResist,
      triangleMultiplier: triangle.dmgTakenMult,
    });

    const foodId = state.player.foodSlot?.itemId;
    const foodDef = foodId ? gameData.items[foodId] : null;
    const foodHealAmount = foodDef?.consumable?.healAmount || 0;
    const ownedFood = foodId ? getItemCount(state, foodId) : 0;

    if (monsterMaxHit >= autoEatLine || monsterMaxHit >= playerStats.maxHp) {
      summary.retreated = true;
      summary.retreatReason = 'lethal_hit_risk';
      stopAction(state);
      return finalizeWithGolem();
    }

    const sample = simulateCombatSample(playerStats, monster, foodHealAmount, autoEatThreshold, rng, layer);
    if (!sample.safe) {
      summary.retreated = true;
      summary.retreatReason = 'unsafe_combat';
      stopAction(state);
      return finalizeWithGolem();
    }

    const timeKills = Math.floor(summary.effectiveMs / sample.avgKillTimeMs);
    let safeKills = timeKills;
    let foodNeeded = 0;

    // 遠程／魔法彈藥與符文續航上限（每次玩家攻擊消耗 1 個）
    const activeAmmoId = playerStats.requiresAmmo ? playerStats.activeAmmoId : null;
    const ownedAmmo = activeAmmoId ? getItemCount(state, activeAmmoId) : 0;
    if (playerStats.requiresAmmo) {
      const swingsPerKill = Math.max(1, Math.ceil(sample.avgSwingsPerKill || 1));
      const maxAmmoKills = Math.floor(ownedAmmo / swingsPerKill);
      if (maxAmmoKills < safeKills) {
        safeKills = Math.max(0, maxAmmoKills);
        summary.retreated = true;
        summary.retreatReason = 'ammo_exhausted';
      }
    }

    // 若啟用戰鬥秘藥，離線最多以秘藥總次數作為安全上限（避免 1 瓶藥無限保底 24 小時）
    const potSlot = state.player.potionSlot;
    const potDef = potSlot?.itemId ? gameData.items[potSlot.itemId] : null;
    const potCfg = potDef?.consumable?.potion;
    if (potCfg && (potCfg.scope === 'combat' || potCfg.scope === 'all')) {
      const totalPotCharges = (potSlot.remainingCharges || 0) + getItemCount(state, potSlot.itemId) * potCfg.charges;
      if (totalPotCharges > 0 && totalPotCharges < safeKills) {
        safeKills = totalPotCharges;
        if (state.settings?.autoRetreatOnLowFood) {
          summary.retreated = true;
          summary.retreatReason = 'potion_exhausted';
        }
      }
    }

    if (sample.avgDamagePerKill > 0) {
      const hpBuffer = Math.max(0, state.player.hp - autoEatLine);
      const totalFoodHeal = ownedFood * foodHealAmount;
      const maxSustainableKills = Math.floor((hpBuffer + totalFoodHeal) / sample.avgDamagePerKill);

      if (maxSustainableKills < safeKills) {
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

    if (safeKills > 0 && activeAmmoId) {
      const ammoNeeded = Math.min(ownedAmmo, Math.max(1, Math.round(safeKills * (sample.avgSwingsPerKill || 1))));
      if (ammoNeeded > 0) {
        removeStackable(state, activeAmmoId, ammoNeeded);
        summary.consumedItems[activeAmmoId] = (summary.consumedItems[activeAmmoId] || 0) + ammoNeeded;
      }
    }

    if (safeKills > 0) {
      const potRes = consumePotionCharges(state, 'combat', safeKills, gameData);
      if (potRes.bottlesConsumed > 0 && potRes.itemId) {
        summary.consumedItems[potRes.itemId] = (summary.consumedItems[potRes.itemId] || 0) + potRes.bottlesConsumed;
      }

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
        summary.bossDefeatedId = monster.id;
      }
      summary.unlockedLayers = checkLayerUnlocks(state, gameData);
    }

    // 結算後 HP 要反映實際承傷與進食，否則口糧白吃、血量白掉
    const postStats = derivePlayerStats(state, gameData);
    if (safeKills > 0 && sample.avgDamagePerKill > 0) {
      const endHp = state.player.hp - safeKills * sample.avgDamagePerKill + foodNeeded * foodHealAmount;
      state.player.hp = Math.max(1, Math.min(postStats.maxHp, Math.round(endHp)));
    } else if (state.player.hp > postStats.maxHp) {
      state.player.hp = postStats.maxHp;
    }

    if (summary.retreated) {
      stopAction(state);
    }

    return finalizeWithGolem();
  }

  return finalizeWithGolem();
}
