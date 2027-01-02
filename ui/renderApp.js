import {
  BAG_EXPAND_STEP,
  BAG_MAX_CAPACITY,
  getBagExpandCost,
  ensureLoadouts,
  getUsedInventorySlots,
  getEquippedUidSet,
  getItemCount,
  getRecipeActionTimeMs,
  hasRecipeInputs,
  canFitRecipeOutputs,
  calcRecipeMetrics,
  canRunSkillRecipe,
  getActiveQueueItem,
  getMasteryPoolBonuses,
  calcMasteryLevelUpCost,
  getActivePotionDef,
  xpForNextLevel,
  masteryXpForNextLevel,
} from '../engine/actionRunner.js';
import { estimateCombatMetrics } from '../engine/combatEngine.js';
import {
  GOLEM_UPGRADE_TIERS,
  GOLEM_MAX_LEVEL,
  ensureGolemState,
  getGolemTier,
  getNextGolemTier,
  getGolemSpeedRatio,
  getGolemActionTimeMs,
  canCraftOrUpgradeGolem,
  getActiveGolemQueueItem,
} from '../engine/golemEngine.js';
import {
  calcLayerHazardDps,
  MASTERY_POOL_MILESTONES,
  RESIST_TYPES,
} from '../engine/formulas.js';
import {
  SKILL_META,
  SLOT_LABELS,
  CATEGORY_LABELS,
  RESIST_META,
  COMBAT_STYLE_META,
  DAMAGE_TYPE_META,
  QUEUE_MODE_LABELS,
  SKIP_REASON_LABELS,
  formatDurationMs,
  formatCompactDurationMs,
  formatSeconds,
  formatPct,
  formatEquipStats,
  formatPotionEffects,
  formatAmmoStats,
  computeEquipDiff,
  escapeHtml,
} from './formatters.js';
import { APP_VERSION, checkForRemoteUpdate, buildCacheBustedUrl } from '../version.js';

const LIFE_SKILLS = ['mining', 'foraging', 'smithing', 'cooking', 'alchemy'];
const QUEUE_QUICK_COUNTS = [10, 50, 100, 200];

/**
 * 將倉庫中未穿戴裝備整理分組：無詞綴同款裝備合併為單一項目（顯示 ×N），有詞綴者獨立列出
 */
function groupBagEquipment(state, gameData, slotFilter = null) {
  const equippedSet = getEquippedUidSet(state);
  const plainGroups = new Map();
  const uniques = [];

  for (const [uid, inst] of Object.entries(state.inventory.equipmentInstances || {})) {
    if (!inst || equippedSet.has(uid)) continue;
    const def = gameData.items[inst.itemId];
    if (!def?.equipment) continue;
    if (slotFilter && def.equipment.slot !== slotFilter) continue;

    const isPlain = !inst.affixes || inst.affixes.length === 0;
    if (isPlain) {
      if (!plainGroups.has(inst.itemId)) {
        plainGroups.set(inst.itemId, {
          type: 'equipment_group',
          itemId: inst.itemId,
          def,
          uids: [],
          qty: 0,
        });
      }
      const g = plainGroups.get(inst.itemId);
      g.uids.push(uid);
      g.qty += 1;
    } else {
      uniques.push({
        type: 'equipment_unique',
        uid,
        itemId: inst.itemId,
        def,
        qty: 1,
      });
    }
  }

  const list = [...plainGroups.values(), ...uniques];
  list.sort((a, b) => {
    const tierDiff = (b.def.tier || 1) - (a.def.tier || 1);
    if (tierDiff !== 0) return tierDiff;
    const scoreA = (a.def.equipment.stats?.attack || 0) + (a.def.equipment.stats?.defense || 0);
    const scoreB = (b.def.equipment.stats?.attack || 0) + (b.def.equipment.stats?.defense || 0);
    return scoreB - scoreA;
  });
  return list;
}

/**
 * 渲染角色詳細屬性面板（攻擊、命中、暴擊、防禦減傷、迴避、生活加速、四系屬性抵抗，含秘藥與彈藥加成）
 */
function renderDetailedStatsPanel(state, derivedStats, gameData) {
  const b = derivedStats.breakdown;
  const autoEatPct = state.player.foodSlot?.autoEatThreshold ?? 0.4;
  const autoEatHp = Math.floor(derivedStats.maxHp * autoEatPct);
  const layer2HeatReq = gameData.layers?.layer_2?.hazard?.requirement ?? 25;
  const layer3ShockReq = gameData.layers?.layer_3?.hazard?.requirement ?? 30;
  const activePot = getActivePotionDef(state, gameData);
  const styleMeta = COMBAT_STYLE_META[derivedStats.combatStyle || 'melee'] || COMBAT_STYLE_META.melee;

  const resistRowsHtml = RESIST_TYPES.map((type) => {
    const meta = RESIST_META[type];
    const val = derivedStats.hazardResist[type] || 0;
    const dmgReduce = Math.min(75, val);
    const barTarget = type === 'heat' ? layer2HeatReq : type === 'shock' ? layer3ShockReq : 50;
    const barPct = Math.min(100, (val / barTarget) * 100);
    const extraLabel =
      type === 'heat'
        ? `第2層門檻 ${val}/${layer2HeatReq}`
        : type === 'shock'
          ? `第3層門檻 ${val}/${layer3ShockReq}`
          : `減傷 ${dmgReduce}%`;

    return `
      <div class="resist-item" title="${escapeHtml(meta.note)}">
        <div class="resist-head">
          <span>${meta.icon} ${meta.name}</span>
          <strong>${val} <span class="muted small-text">(${extraLabel})</span></strong>
        </div>
        <div class="progress-track progress-xs">
          <div class="progress-fill fill-resist-${type}" style="width:${barPct.toFixed(1)}%"></div>
        </div>
      </div>
    `;
  }).join('');

  const potSuffix = (v) => (v ? ` + 🧪${v}` : '');
  const ammoSuffix = b.ammoAttack ? ` + 🏹${b.ammoAttack}` : '';

  return `
    <section class="card detailed-stats-panel">
      <div class="card-head">
        <div class="card-title">
          📊 角色詳細戰鬥面板
          <span class="badge style-badge style-${derivedStats.combatStyle || 'melee'}" title="戰鬥三角：近戰 > 遠程 > 魔法 > 近戰（剋制 +20%傷/-15%承；魔法無視 30% 防禦）">
            ${styleMeta.icon} ${styleMeta.name}（剋${styleMeta.beats}）
          </span>
        </div>
        <span class="muted small-text">
          即時推導（基礎 ＋ 裝備${b.ammoAttack ? ' ＋ 彈藥/符文' : ''}${activePot ? ` ＋ 🧪 ${escapeHtml(activePot.name)}` : ''}）
        </span>
      </div>
      <div class="stats-columns">
        <div class="stats-col">
          <div class="stats-col-title">進攻與生活</div>
          <div class="stat-row">
            <span>攻擊力</span>
            <strong>${derivedStats.attack} <span class="muted small-text">(${b.baseAttack} + ${b.gearAttack}${ammoSuffix}${potSuffix(b.potionAttack)})</span></strong>
          </div>
          <div class="stat-row">
            <span>攻擊速度</span>
            <strong>${formatSeconds(derivedStats.attackSpeedMs)}</strong>
          </div>
          <div class="stat-row">
            <span>命中率</span>
            <strong>${formatPct(derivedStats.accuracy)} <span class="muted small-text">(${formatPct(b.baseAccuracy)} ${formatPct(b.gearAccuracy + (b.potionAccuracy || 0) + (b.ammoAccuracy || 0), true)})</span></strong>
          </div>
          <div class="stat-row">
            <span>暴擊率 ／ 倍率</span>
            <strong>${formatPct(derivedStats.critChance)} ／ ${derivedStats.critMultiplier}×</strong>
          </div>
          <div class="stat-row">
            <span>裝備生活加速</span>
            <strong>${derivedStats.skillSpeedBonus > 0 ? `-${Math.round(derivedStats.skillSpeedBonus * 100)}% 耗時` : '0%'}</strong>
          </div>
        </div>

        <div class="stats-col">
          <div class="stats-col-title">防禦與生存</div>
          <div class="stat-row">
            <span>最大生命</span>
            <strong>${derivedStats.maxHp} <span class="muted small-text">(${b.baseMaxHp} + ${b.gearMaxHp}${potSuffix(b.potionMaxHp)})</span></strong>
          </div>
          <div class="stat-row">
            <span>防禦力</span>
            <strong>${derivedStats.defense} <span class="muted small-text">(${b.baseDefense} + ${b.gearDefense}${potSuffix(b.potionDefense)})</span></strong>
          </div>
          <div class="stat-row">
            <span>防禦格擋減傷</span>
            <strong>-${derivedStats.defenseMitigation} <span class="muted small-text">/ 次</span></strong>
          </div>
          <div class="stat-row">
            <span>迴避率</span>
            <strong>${formatPct(derivedStats.evasion)} <span class="muted small-text">(${formatPct(b.baseEvasion)} ${formatPct(b.gearEvasion + (b.potionEvasion || 0), true)})</span></strong>
          </div>
          <div class="stat-row">
            <span>自動進食安全線</span>
            <strong>${autoEatHp} HP <span class="muted small-text">(${Math.round(autoEatPct * 100)}%)</span></strong>
          </div>
        </div>

        <div class="stats-col">
          <div class="stats-col-title">屬性與環境抵抗</div>
          <div class="resist-list">${resistRowsHtml}</div>
        </div>
      </div>
    </section>
  `;
}

export function mountApp(rootEl, store) {
  rootEl.innerHTML = `
    <div class="app-shell">
      <div id="update-banner" class="update-banner" role="status" aria-live="polite"></div>
      <header id="top-bar" class="top-bar"></header>
      <div class="app-body">
        <aside id="sidebar" class="sidebar"></aside>
        <main id="main-view" class="main-view"></main>
      </div>
      <div id="fx-layer" class="fx-layer" aria-hidden="true"></div>
      <div id="toast-bar" class="toast-bar"></div>
      <div id="modal-root"></div>
    </div>
  `;

  const updateBannerEl = rootEl.querySelector('#update-banner');
  const topBarEl = rootEl.querySelector('#top-bar');
  const sidebarEl = rootEl.querySelector('#sidebar');
  const mainViewEl = rootEl.querySelector('#main-view');
  const fxLayerEl = rootEl.querySelector('#fx-layer');
  const toastBarEl = rootEl.querySelector('#toast-bar');
  const modalRootEl = rootEl.querySelector('#modal-root');

  let lastUpdateSig = '';
  let lastTopSig = '';
  let lastSidebarSig = '';
  let lastMainSig = '';
  let lastToastSig = '';
  let lastModalSig = '';
  let forceMainRender = false;

  const initialData = store.getSnapshot().gameData;
  const firstMiningRecipe = Object.values(initialData.recipes).find((r) => r.skillId === 'mining')?.id || '';
  const queueDraft = {
    skillId: 'mining',
    recipeId: firstMiningRecipe,
    mode: 'count',
    targetCount: 100,
  };

  function getRecipesForSkill(gameData, skillId) {
    return Object.values(gameData.recipes)
      .filter((r) => r.skillId === skillId)
      .sort((a, b) => a.reqLevel - b.reqLevel);
  }

  function ensureDraftRecipe(gameData) {
    const list = getRecipesForSkill(gameData, queueDraft.skillId);
    if (!list.some((r) => r.id === queueDraft.recipeId)) {
      queueDraft.recipeId = list[0]?.id || '';
    }
    return list;
  }

  function spawnFloatPop(anchorSelector, text, variant = 'gain', offsetY = 0, fallbackSelector = null) {
    if (!fxLayerEl) return;
    let anchor = rootEl.querySelector(anchorSelector);
    if (!anchor && fallbackSelector) {
      anchor = rootEl.querySelector(fallbackSelector);
    }
    if (!anchor) return;

    const rect = anchor.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) return;
    if (rect.bottom < 0 || rect.top > window.innerHeight) return;

    const pop = document.createElement('div');
    pop.className = `float-pop float-${variant}`;
    pop.textContent = text;
    const jitterX = (Math.random() - 0.5) * Math.min(80, rect.width * 0.35);
    const x = Math.max(24, Math.min(window.innerWidth - 24, rect.left + rect.width * 0.5 + jitterX));
    const y = Math.max(24, Math.min(window.innerHeight - 24, rect.top + Math.min(32, rect.height * 0.3) + offsetY));
    pop.style.left = `${x.toFixed(0)}px`;
    pop.style.top = `${y.toFixed(0)}px`;

    fxLayerEl.appendChild(pop);
    const cleanup = () => pop.remove();
    pop.addEventListener('animationend', cleanup, { once: true });
    setTimeout(cleanup, 1100);
  }

  function triggerElementFx(selector, className, durationMs = 420) {
    const el = rootEl.querySelector(selector);
    if (!el) return;
    el.classList.remove(className);
    // 強制重排以重播同一動畫
    void el.offsetWidth;
    el.classList.add(className);
    setTimeout(() => el.classList.remove(className), durationMs);
  }

  function handleVisualEffect(eff) {
    const snap = store.getSnapshot();
    const { gameData } = snap;

    if (eff.effectType === 'skill_complete') {
      const cardSel = `[data-recipe-card="${eff.recipeId}"]`;
      const topSel = '[data-fx-anchor="top-activity"]';
      const hasCard = Boolean(rootEl.querySelector(cardSel));
      if (hasCard) {
        triggerElementFx(cardSel, 'fx-card-pulse', 380);
      }
      triggerElementFx(topSel, 'fx-bar-pulse', 320);

      let offsetY = 0;
      const gainedEntries = Object.entries(eff.gainedItems || {});
      for (const [itemId, qty] of gainedEntries.slice(0, 2)) {
        const name = gameData.items[itemId]?.name || itemId;
        spawnFloatPop(cardSel, `+${qty} ${name}`, 'gain', offsetY, topSel);
        offsetY -= 20;
      }
      if (eff.xpGained > 0) {
        spawnFloatPop(cardSel, `+${eff.xpGained} XP`, 'xp', offsetY, topSel);
        offsetY -= 20;
      }
      if (eff.masteryLevelsGained > 0) {
        spawnFloatPop(cardSel, `★ 熟練升級！`, 'mastery', offsetY, topSel);
        offsetY -= 22;
      }
      if (eff.levelsGained > 0) {
        spawnFloatPop(cardSel, `✨ 技能升級！`, 'levelup', offsetY, topSel);
      }
      return;
    }

    if (eff.effectType === 'combat_hit') {
      const sel = eff.target === 'monster' ? '[data-fighter="monster"]' : '[data-fighter="player"]';
      const topSel = '[data-fx-anchor="top-activity"]';
      if (eff.target === 'monster') {
        if (eff.kind === 'damage') {
          spawnFloatPop(sel, `-${eff.amount}`, 'dmg');
          triggerElementFx(sel, 'fx-hit-shake', 260);
        } else if (eff.kind === 'crit') {
          spawnFloatPop(sel, `💥 -${eff.amount}!`, 'crit');
          triggerElementFx(sel, 'fx-crit-flash', 360);
        } else if (eff.kind === 'dodge') {
          spawnFloatPop(sel, `閃避`, 'dodge');
        } else if (eff.kind === 'kill') {
          spawnFloatPop(sel, `+${eff.amount}🪙 +${eff.xpGained}XP`, 'gold', -18, topSel);
          triggerElementFx(sel, 'fx-card-pulse', 380);
        }
      } else {
        if (eff.kind === 'damage') {
          spawnFloatPop(sel, `-${eff.amount}`, 'player-dmg');
          triggerElementFx(sel, 'fx-hit-shake', 260);
        } else if (eff.kind === 'hazard') {
          spawnFloatPop(sel, `🔥 -${eff.amount}`, 'hazard', -10);
          triggerElementFx(sel, 'fx-hit-shake', 220);
        } else if (eff.kind === 'dodge') {
          spawnFloatPop(sel, `💨 迴避!`, 'dodge-good');
        } else if (eff.kind === 'heal') {
          spawnFloatPop(sel, `+${eff.amount} HP`, 'heal', -14);
          triggerElementFx(sel, 'fx-heal-glow', 380);
        }
      }
      return;
    }

    if (eff.effectType === 'combat_levelup') {
      spawnFloatPop('[data-fighter="player"]', `✨ 戰鬥 Lv.${eff.level}！`, 'levelup', -24, '[data-fx-anchor="top-activity"]');
    }
  }

  rootEl.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-action]');
    if (!btn) return;
    const action = btn.dataset.action;

    if (action === 'switch-tab') {
      forceMainRender = true;
      store.setTab(btn.dataset.tab);
      window.scrollTo?.({ top: 0 });
    } else if (action === 'start-recipe') {
      store.startSkill(btn.dataset.skillId, btn.dataset.recipeId);
    } else if (action === 'stop-action') {
      store.stopAction();
    } else if (action === 'open-mastery-modal') {
      store.setMasteryModalSkill(btn.dataset.skillId);
    } else if (action === 'close-mastery-modal') {
      if (btn.dataset.backdropOnly === '1' && e.target !== btn) return;
      store.setMasteryModalSkill(null);
    } else if (action === 'spend-mastery') {
      const levels = Math.max(1, Number(btn.dataset.levels || 1));
      const warnDrop = btn.dataset.warnDrop || '';
      if (warnDrop) {
        const recipeName = btn.dataset.recipeName || btn.dataset.recipeId;
        const costText = Number(btn.dataset.costXp || 0).toLocaleString();
        const ok = window.confirm(
          `⚠️ 這次消耗 ${costText} XP 升級「${recipeName}」會讓熟練公共池跌破 ${warnDrop} 里程碑加成！確定仍要花費嗎？`
        );
        if (!ok) return;
      }
      forceMainRender = true;
      store.spendMasteryPool(btn.dataset.skillId, btn.dataset.recipeId, levels);
    } else if (action === 'set-potion') {
      forceMainRender = true;
      store.setPotionSlot(btn.dataset.itemId || null);
    } else if (action === 'set-ammo') {
      forceMainRender = true;
      store.setAmmoSlot(btn.dataset.itemId || null);
    } else if (action === 'switch-queue-target') {
      forceMainRender = true;
      store.setQueueViewTarget(btn.dataset.target);
      if (btn.dataset.tab) store.setTab(btn.dataset.tab);
    } else if (action === 'golem-craft-upgrade') {
      forceMainRender = true;
      store.craftOrUpgradeGolem();
    } else if (action === 'golem-stop') {
      forceMainRender = true;
      store.stopGolemAction();
    } else if (action === 'golem-queue-start') {
      forceMainRender = true;
      store.startGolemQueue();
    } else if (action === 'golem-queue-move') {
      forceMainRender = true;
      store.moveGolemQueueItem(btn.dataset.itemId, btn.dataset.dir === '-1' ? 'up' : 'down');
    } else if (action === 'golem-queue-remove') {
      forceMainRender = true;
      store.removeGolemQueueItem(btn.dataset.itemId);
    } else if (action === 'golem-queue-clear') {
      forceMainRender = true;
      store.clearGolemQueue();
    } else if (action === 'golem-composer-add') {
      ensureDraftRecipe(store.getSnapshot().gameData);
      forceMainRender = true;
      store.addToGolemQueue({
        skillId: queueDraft.skillId,
        recipeId: queueDraft.recipeId,
        mode: queueDraft.mode,
        targetCount: queueDraft.targetCount,
        autoStart: false,
      });
    } else if (action === 'golem-composer-add-start') {
      ensureDraftRecipe(store.getSnapshot().gameData);
      forceMainRender = true;
      store.addToGolemQueue({
        skillId: queueDraft.skillId,
        recipeId: queueDraft.recipeId,
        mode: queueDraft.mode,
        targetCount: queueDraft.targetCount,
        autoStart: true,
      });
    } else if (action === 'queue-quick-add') {
      const mode = btn.dataset.mode || 'count';
      const targetCount = mode === 'count' ? Number(btn.dataset.count || 10) : null;
      store.addToQueue({
        skillId: btn.dataset.skillId,
        recipeId: btn.dataset.recipeId,
        mode,
        targetCount,
        autoStart: false,
      });
    } else if (action === 'queue-composer-preset') {
      queueDraft.mode = 'count';
      queueDraft.targetCount = Number(btn.dataset.count || 100);
      forceMainRender = true;
      renderMainView(store.getSnapshot());
    } else if (action === 'queue-composer-add') {
      ensureDraftRecipe(store.getSnapshot().gameData);
      forceMainRender = true;
      store.addToQueue({
        skillId: queueDraft.skillId,
        recipeId: queueDraft.recipeId,
        mode: queueDraft.mode,
        targetCount: queueDraft.targetCount,
        autoStart: false,
      });
    } else if (action === 'queue-composer-add-start') {
      ensureDraftRecipe(store.getSnapshot().gameData);
      forceMainRender = true;
      const res = store.addToQueue({
        skillId: queueDraft.skillId,
        recipeId: queueDraft.recipeId,
        mode: queueDraft.mode,
        targetCount: queueDraft.targetCount,
        autoStart: true,
      });
      if (res.ok && !getActiveQueueItem(store.getState())) {
        store.startQueue();
      }
    } else if (action === 'queue-start') {
      forceMainRender = true;
      store.startQueue(btn.dataset.itemId || null);
    } else if (action === 'queue-stop') {
      forceMainRender = true;
      store.stopAction();
    } else if (action === 'queue-move') {
      forceMainRender = true;
      store.moveQueueItem(btn.dataset.itemId, Number(btn.dataset.dir || 0));
    } else if (action === 'queue-remove') {
      forceMainRender = true;
      store.removeQueueItem(btn.dataset.itemId);
    } else if (action === 'queue-clear') {
      forceMainRender = true;
      store.clearQueue();
    } else if (action === 'start-combat') {
      store.startCombat(btn.dataset.monsterId);
    } else if (action === 'rest-camp') {
      store.restAtCamp();
    } else if (action === 'equip-item') {
      forceMainRender = true;
      store.equip(btn.dataset.uid);
    } else if (action === 'equip-from-picker') {
      forceMainRender = true;
      const res = store.equip(btn.dataset.uid);
      if (res.ok) store.setEquipPickerSlot(null);
    } else if (action === 'unequip-slot') {
      forceMainRender = true;
      store.unequip(btn.dataset.slot);
    } else if (action === 'open-equip-picker') {
      store.setEquipPickerSlot(btn.dataset.slot);
    } else if (action === 'close-equip-picker') {
      if (btn.dataset.backdropOnly === '1' && e.target !== btn) return;
      store.setEquipPickerSlot(null);
    } else if (action === 'switch-skill-layer') {
      forceMainRender = true;
      store.setSkillLayerTab(btn.dataset.skillId, btn.dataset.layerId);
    } else if (action === 'switch-combat-layer') {
      forceMainRender = true;
      store.setCombatLayerTab(btn.dataset.layerId);
    } else if (action === 'switch-inv-subtab') {
      forceMainRender = true;
      store.setInventorySubTab(btn.dataset.subtab);
    } else if (action === 'filter-inv') {
      forceMainRender = true;
      store.setInventoryFilter(btn.dataset.filter);
    } else if (action === 'filter-inv-tier') {
      forceMainRender = true;
      store.setInventoryTierFilter(btn.dataset.tier);
    } else if (action === 'expand-bag') {
      forceMainRender = true;
      store.expandBag();
    } else if (action === 'sell-stackable') {
      store.sell({ itemId: btn.dataset.itemId, qty: Number(btn.dataset.qty || 1) });
    } else if (action === 'sell-equip') {
      forceMainRender = true;
      store.sell({ uid: btn.dataset.uid });
    } else if (action === 'sell-equip-batch') {
      forceMainRender = true;
      store.sellPlainEquipBatch(btn.dataset.itemId, Number(btn.dataset.qty || 1));
    } else if (action === 'sell-dup-equip') {
      forceMainRender = true;
      store.sellDuplicateEquip();
    } else if (action === 'apply-loadout') {
      forceMainRender = true;
      store.applyLoadout(btn.dataset.loadoutId);
    } else if (action === 'save-loadout') {
      forceMainRender = true;
      store.saveLoadout(btn.dataset.loadoutId);
    } else if (action === 'rename-loadout') {
      const current = btn.dataset.currentName || '';
      const next = window.prompt('請輸入新的配裝套組名稱（最多 16 字）：', current);
      if (next !== null && next.trim()) {
        forceMainRender = true;
        store.renameLoadout(btn.dataset.loadoutId, next);
      }
    } else if (action === 'clear-loadout') {
      forceMainRender = true;
      store.clearLoadout(btn.dataset.loadoutId);
    } else if (action === 'set-food') {
      store.setFoodSlot(btn.dataset.itemId);
    } else if (action === 'check-update') {
      store.pushToast('🔄 正在檢查線上最新版本...', 'info');
      checkForRemoteUpdate().then((res) => {
        if (!res.ok) {
          store.pushToast('⚠️ 無法連線檢查更新，請稍後再試。', 'warn');
        } else if (res.hasUpdate) {
          store.setAvailableUpdate({ version: res.remoteVersion, notes: res.notes }, { forceShow: true });
        } else {
          store.pushToast(`✅ 目前已是最新版本 V${APP_VERSION}！`, 'success');
        }
      });
    } else if (action === 'apply-app-update') {
      const targetVersion = btn.dataset.version || '';
      store.saveNow(true);
      const nextUrl = buildCacheBustedUrl(window.location.href, targetVersion);
      const finishReload = () => window.location.replace(nextUrl);
      if (globalThis.caches?.keys) {
        globalThis.caches
          .keys()
          .then((keys) => Promise.all(keys.map((k) => globalThis.caches.delete(k))))
          .catch(() => {})
          .finally(finishReload);
      } else {
        finishReload();
      }
    } else if (action === 'dismiss-update-banner') {
      store.dismissUpdateBanner();
    } else if (action === 'save-now') {
      store.saveNow(false);
    } else if (action === 'open-save-modal') {
      store.setSaveModal(true);
    } else if (action === 'close-save-modal') {
      store.setSaveModal(false);
    } else if (action === 'close-offline-modal') {
      store.closeOfflineModal();
    } else if (action === 'copy-b64') {
      const ta = modalRootEl.querySelector('#export-b64');
      if (ta) {
        ta.value = store.exportBase64();
        ta.select();
        navigator.clipboard?.writeText(ta.value).catch(() => {});
        btn.textContent = '已複製！';
        setTimeout(() => {
          btn.textContent = '複製存檔字串';
        }, 1200);
      }
    } else if (action === 'import-b64') {
      const input = modalRootEl.querySelector('#import-b64');
      const errEl = modalRootEl.querySelector('#import-error');
      if (!window.confirm('匯入將覆寫目前進度（目前進度會先備份到瀏覽器備份鍵）。確定匯入嗎？')) return;
      try {
        store.importBase64(input?.value || '');
      } catch (err) {
        if (errEl) errEl.textContent = `匯入失敗：${err.message}`;
      }
    } else if (action === 'reset-game') {
      if (window.confirm('確定要清除目前進度並重新開始嗎？此操作無法復原。')) {
        store.resetGame();
      }
    }
  });

  rootEl.addEventListener('change', (e) => {
    const target = e.target;
    if (target.matches('[data-bind="food-select"]')) {
      forceMainRender = true;
      store.setFoodSlot(target.value || null);
    } else if (target.matches('[data-bind="potion-select"]')) {
      forceMainRender = true;
      store.setPotionSlot(target.value || null);
    } else if (target.matches('[data-bind="ammo-select"]')) {
      forceMainRender = true;
      store.setAmmoSlot(target.value || null);
    } else if (target.matches('[data-bind="auto-eat-range"]')) {
      forceMainRender = true;
      store.setAutoEatThreshold(Number(target.value) / 100);
    } else if (target.matches('[data-bind="auto-retreat-check"]')) {
      forceMainRender = true;
      store.toggleAutoRetreat(target.checked);
    } else if (target.matches('[data-bind="mastery-safe-lock"]')) {
      store.setMasterySafeLock(target.checked);
    } else if (target.matches('[data-bind="loadout-consumables-check"]')) {
      forceMainRender = true;
      store.toggleLoadoutConsumables(target.dataset.loadoutId, target.checked);
    } else if (target.matches('[data-bind="queue-loop-check"]')) {
      forceMainRender = true;
      store.setQueueLoop(target.checked);
    } else if (target.matches('[data-bind="golem-queue-loop-check"]')) {
      forceMainRender = true;
      store.setGolemQueueLoop(target.checked);
    } else if (target.matches('[data-bind="queue-composer-skill"]')) {
      queueDraft.skillId = target.value;
      ensureDraftRecipe(store.getSnapshot().gameData);
      forceMainRender = true;
      renderMainView(store.getSnapshot());
    } else if (target.matches('[data-bind="queue-composer-recipe"]')) {
      queueDraft.recipeId = target.value;
      forceMainRender = true;
      renderMainView(store.getSnapshot());
    } else if (target.matches('[data-bind="queue-composer-mode"]')) {
      queueDraft.mode = target.value;
      forceMainRender = true;
      renderMainView(store.getSnapshot());
    } else if (target.matches('[data-bind="queue-composer-count"]')) {
      queueDraft.targetCount = Math.max(1, Math.min(999999, Math.floor(Number(target.value) || 1)));
      forceMainRender = true;
      renderMainView(store.getSnapshot());
    } else if (target.matches('[data-bind="queue-item-mode"]')) {
      forceMainRender = true;
      store.updateQueueItem(target.dataset.itemId, { mode: target.value });
    } else if (target.matches('[data-bind="queue-item-count"]')) {
      forceMainRender = true;
      store.updateQueueItem(target.dataset.itemId, {
        mode: 'count',
        targetCount: Math.max(1, Math.min(999999, Math.floor(Number(target.value) || 1))),
      });
    } else if (target.matches('[data-bind="golem-queue-item-mode"]')) {
      forceMainRender = true;
      store.updateGolemQueueItem(target.dataset.itemId, { mode: target.value });
    } else if (target.matches('[data-bind="golem-queue-item-count"]')) {
      forceMainRender = true;
      store.updateGolemQueueItem(target.dataset.itemId, {
        mode: 'count',
        targetCount: Math.max(1, Math.min(999999, Math.floor(Number(target.value) || 1))),
      });
    }
  });

  function getNextQueuedItem(state) {
    const queue = state.actionQueue;
    if (!queue || !queue.activeItemId || queue.items.length <= 1) return null;
    const idx = queue.items.findIndex((q) => q.id === queue.activeItemId);
    if (idx === -1) return null;
    if (idx + 1 < queue.items.length) return queue.items[idx + 1];
    if (queue.loop) return queue.items[0];
    return null;
  }

  function computeLiveMetrics(snap) {
    const { state, gameData, derivedStats } = snap;
    const hpCur = Math.floor(state.player.hp);
    const hpMax = derivedStats.maxHp;
    const hpPct = Math.min(100, Math.max(0, (state.player.hp / hpMax) * 100));

    let activityTitle = '營地待機中';
    let activitySub = '';
    let activityPct = 0;
    let isBusy = false;
    let recipePct = 0;
    let monHpCur = 0;
    let monHpMax = 1;
    let monHpPct = 0;
    let monAtkPct = 0;
    let playerAtkPct = 0;

    if (state.activeAction.type === 'skill') {
      const recipe = gameData.recipes[state.activeAction.recipeId];
      if (recipe) {
        const dur = getRecipeActionTimeMs(state, recipe, gameData);
        activityTitle = `${SKILL_META[recipe.skillId].icon} ${recipe.name}`;
        activityPct = Math.min(100, (state.activeAction.progressMs / dur) * 100);
        recipePct = activityPct;
        isBusy = true;

        const activeQ = getActiveQueueItem(state);
        if (activeQ) {
          const qItems = state.actionQueue.items;
          const qIdx = qItems.findIndex((q) => q.id === activeQ.id);
          const nextQ = getNextQueuedItem(state);
          const nextName = nextQ ? gameData.recipes[nextQ.recipeId]?.name || nextQ.recipeId : null;
          if (activeQ.mode === 'count') {
            const remCount = Math.max(0, activeQ.targetCount - activeQ.completedCount);
            const remMs = Math.max(0, remCount * dur - state.activeAction.progressMs);
            activitySub = `📋 佇列 ${qIdx + 1}/${qItems.length} ｜ ${activeQ.completedCount}/${activeQ.targetCount}（剩 ${formatCompactDurationMs(remMs)}）${nextName ? ` → ${nextName}` : ''}`;
          } else {
            const modeTag = activeQ.mode === 'max' ? 'MAX' : '∞';
            activitySub = `📋 佇列 ${qIdx + 1}/${qItems.length} ｜ 已完成 ${activeQ.completedCount} (${modeTag})${nextName ? ` → ${nextName}` : ''}`;
          }
        } else {
          const metrics = calcRecipeMetrics(state, recipe, gameData);
          activitySub = `⚡ ${Math.round(metrics.actionsPerHour).toLocaleString()} 次/hr ｜ +${Math.round(metrics.xpPerHour).toLocaleString()} XP/hr`;
        }
      }
    } else if (state.activeAction.type === 'combat') {
      const mon = gameData.monsters[state.activeAction.monsterId];
      const cs = state.activeAction.combatState;
      if (mon && cs) {
        activityTitle = cs.inRespawn ? `⏳ 等待 ${mon.name} 重生` : `⚔️ 討伐 ${mon.name}`;
        monHpCur = Math.floor(cs.monsterHp);
        monHpMax = mon.stats.maxHp;
        monHpPct = Math.min(100, Math.max(0, (cs.monsterHp / mon.stats.maxHp) * 100));
        monAtkPct = cs.inRespawn
          ? Math.min(100, (cs.respawnTimerMs / mon.respawnTimeMs) * 100)
          : Math.min(100, (cs.monsterAttackTimerMs / mon.stats.attackSpeedMs) * 100);
        playerAtkPct = cs.inRespawn
          ? 0
          : Math.min(100, (cs.playerAttackTimerMs / derivedStats.attackSpeedMs) * 100);
        activityPct = cs.inRespawn ? monAtkPct : Math.min(100, ((monHpMax - cs.monsterHp) / monHpMax) * 100);
        isBusy = true;
        activitySub = `怪物 HP ${monHpCur} / ${monHpMax}`;
      }
    } else if (state.actionQueue?.items?.length > 0) {
      activitySub = `📋 佇列待命中（${state.actionQueue.items.length} 項）`;
    }

    return {
      hpCur,
      hpMax,
      hpPct,
      activityTitle,
      activitySub,
      activityPct,
      isBusy,
      recipePct,
      monHpCur,
      monHpMax,
      monHpPct,
      monAtkPct,
      playerAtkPct,
    };
  }

  function patchLiveElements(snap) {
    const m = computeLiveMetrics(snap);
    const setWidth = (sel, pct) => {
      const el = rootEl.querySelector(sel);
      if (el) el.style.width = `${pct.toFixed(1)}%`;
    };
    const setText = (sel, text) => {
      const el = rootEl.querySelector(sel);
      if (el && el.textContent !== text) el.textContent = text;
    };

    setWidth('[data-live="top-activity-fill"]', m.activityPct);
    setText('[data-live="top-activity-sub"]', m.activitySub);
    setText('[data-live="top-hp-text"]', `❤️ ${m.hpCur} / ${m.hpMax}`);
    setWidth('[data-live="top-hp-fill"]', m.hpPct);

    if (snap.state.activeAction.type === 'skill' && snap.state.activeAction.recipeId) {
      setWidth(`[data-live="recipe-progress-${snap.state.activeAction.recipeId}"]`, m.recipePct);
      const activeQ = getActiveQueueItem(snap.state);
      if (activeQ) {
        setWidth(`[data-live="queue-item-progress-${activeQ.id}"]`, m.recipePct);
      }
    }

    if (snap.uiState.activeTab === 'combat') {
      setText('[data-live="player-hp-text"]', `${m.hpCur} / ${m.hpMax}`);
      setWidth('[data-live="player-hp-fill"]', m.hpPct);
      setWidth('[data-live="player-atk-fill"]', m.playerAtkPct);

      if (snap.state.activeAction.type === 'combat') {
        setText('[data-live="monster-hp-text"]', `${m.monHpCur} / ${m.monHpMax}`);
        setWidth('[data-live="monster-hp-fill"]', m.monHpPct);
        setWidth('[data-live="monster-atk-fill"]', m.monAtkPct);
      }
    }
  }

  function renderTopBar(snap) {
    const { state, gameData } = snap;
    const usedSlots = getUsedInventorySlots(state);
    const m = computeLiveMetrics(snap);
    const inRespawn = Boolean(state.activeAction.combatState?.inRespawn);
    const queueItems = state.actionQueue?.items || [];
    const activeQ = getActiveQueueItem(state);
    const potSlot = state.player.potionSlot || { itemId: null, remainingCharges: 0 };
    const potDef = potSlot.itemId ? gameData.items[potSlot.itemId] : null;
    const potStock = potSlot.itemId ? getItemCount(state, potSlot.itemId) : 0;
    const potActive = Boolean(potDef && (potSlot.remainingCharges > 0 || potStock > 0));

    const golem = ensureGolemState(state);
    const golemRunningRecipe =
      golem.unlocked && golem.activeAction.type === 'skill' ? gameData.recipes[golem.activeAction.recipeId] : null;

    const sig = [
      state.activeAction.type,
      state.activeAction.recipeId,
      state.activeAction.monsterId,
      inRespawn,
      state.progression.gold,
      usedSlots,
      state.inventory.capacity,
      m.hpMax,
      queueItems.length,
      state.actionQueue?.activeItemId || '',
      state.actionQueue?.loop || false,
      activeQ?.completedCount || 0,
      activeQ?.targetCount || 0,
      potSlot.itemId || '',
      potSlot.remainingCharges || 0,
      potStock,
      golem.level,
      golem.activeAction.type,
      golem.activeAction.recipeId || '',
    ].join('|');

    if (sig === lastTopSig) return;
    lastTopSig = sig;

    const potionPillHtml = potDef
      ? `
        <button class="stat-pill potion-pill ${potActive ? 'pill-active' : 'pill-warn'}" data-action="switch-tab" data-tab="alchemy" title="${escapeHtml(potDef.name)}：${escapeHtml(formatPotionEffects(potDef.consumable?.potion))}">
          🧪 ${escapeHtml(potDef.name)} (${potSlot.remainingCharges}${potStock > 0 ? `+${potStock}瓶` : ''})
        </button>
      `
      : '';

    const golemPillHtml = golem.unlocked
      ? `
        <button class="stat-pill golem-pill ${golemRunningRecipe ? 'pill-active' : ''}" data-action="switch-tab" data-tab="golem" title="魔偶工坊 Lv.${golem.level}（${Math.round(getGolemSpeedRatio(golem.level) * 100)}% 速度）">
          🤖 ${golemRunningRecipe ? escapeHtml(golemRunningRecipe.name) : `魔偶 Lv.${golem.level} 待機`}
        </button>
      `
      : '';

    topBarEl.innerHTML = `
      <div class="brand">
        <span class="brand-title">層界拾荒錄</span>
        <button class="brand-tag brand-tag-btn" data-action="check-update" title="點擊立即檢查是否有新版本">
          Stratum Idle V${APP_VERSION} 🔄
        </button>
      </div>

      <div class="top-activity" data-fx-anchor="top-activity">
        <div class="top-activity-row">
          <span class="activity-label">${escapeHtml(m.activityTitle)}</span>
          <div class="top-activity-btns">
            ${
              !m.isBusy && queueItems.length > 0
                ? `<button class="btn btn-xs btn-primary" data-action="queue-start">啟動佇列</button>`
                : ''
            }
            ${m.isBusy ? `<button class="btn btn-xs btn-danger" data-action="stop-action">停止</button>` : ''}
          </div>
        </div>
        <div class="progress-track progress-sm">
          <div class="progress-fill ${state.activeAction.type === 'combat' ? 'fill-combat' : 'fill-skill'}" data-live="top-activity-fill" style="width:${m.activityPct.toFixed(1)}%"></div>
        </div>
        <div class="top-activity-sub" data-live="top-activity-sub">${escapeHtml(m.activitySub)}</div>
      </div>

      <div class="top-stats">
        ${golemPillHtml}
        <button class="stat-pill queue-pill ${activeQ ? 'pill-active' : ''}" data-action="switch-tab" data-tab="queue" title="管理生活技能動作佇列">
          📋 佇列 ${queueItems.length}${state.actionQueue?.loop ? ' 🔁' : ''}
        </button>
        ${potionPillHtml}
        <div class="stat-pill hp-pill" title="玩家目前生命值">
          <span data-live="top-hp-text">❤️ ${m.hpCur} / ${m.hpMax}</span>
          <div class="mini-bar"><div class="mini-bar-fill fill-hp" data-live="top-hp-fill" style="width:${m.hpPct.toFixed(1)}%"></div></div>
        </div>
        <div class="stat-pill gold-pill">🪙 ${state.progression.gold.toLocaleString()}</div>
        <div class="stat-pill bag-pill ${usedSlots >= state.inventory.capacity ? 'pill-warn' : ''}">
          🎒 ${usedSlots} / ${state.inventory.capacity}
        </div>
        <button class="btn btn-sm" data-action="save-now">存檔</button>
        <button class="btn btn-sm btn-outline" data-action="open-save-modal">匯出／匯入</button>
      </div>
    `;
  }

  function renderSidebar(snap) {
    const { state, uiState } = snap;
    const usedSlots = getUsedInventorySlots(state);
    const layer2Unlocked = state.progression.unlockedLayers.includes('layer_2');
    const layer3Unlocked = state.progression.unlockedLayers.includes('layer_3');
    const layer4Unlocked = state.progression.unlockedLayers.includes('layer_4');
    const golem = ensureGolemState(state);
    const golemRunning = golem.unlocked && golem.activeAction.type === 'skill';
    const skillLvs = [...LIFE_SKILLS, 'combat'].map((id) => state.skills[id].level).join(',');
    const queueCount = state.actionQueue?.items?.length || 0;
    const queueRunning = Boolean(getActiveQueueItem(state));
    const queueLoop = Boolean(state.actionQueue?.loop);
    const sig = [
      uiState.activeTab,
      state.activeAction.type,
      state.activeAction.skillId,
      skillLvs,
      usedSlots,
      state.inventory.capacity,
      layer2Unlocked,
      layer3Unlocked,
      layer4Unlocked,
      golem.level,
      golemRunning,
      queueCount,
      queueRunning,
      queueLoop,
    ].join('|');

    if (sig === lastSidebarSig) return;
    lastSidebarSig = sig;

    const navItem = (id, icon, label, shortLabel, sub, isActiveAction, extraClass = '') => `
      <button class="nav-item ${extraClass} ${uiState.activeTab === id ? 'active' : ''}" data-action="switch-tab" data-tab="${id}">
        <span class="nav-left">
          <span class="nav-icon">${icon}</span>
          <span class="nav-label nav-label-full">${label}</span>
          <span class="nav-label nav-label-short">${shortLabel}</span>
        </span>
        <span class="nav-right">
          ${isActiveAction ? '<span class="pulse-dot" title="進行中"></span>' : ''}
          <span class="nav-sub">${sub}</span>
        </span>
      </button>
    `;

    sidebarEl.innerHTML = `
      <div class="nav-group">
        <div class="nav-group-title">生活技能</div>
        ${LIFE_SKILLS.map((skillId) => {
          const meta = SKILL_META[skillId];
          const lv = state.skills[skillId].level;
          const active = state.activeAction.type === 'skill' && state.activeAction.skillId === skillId;
          return navItem(skillId, meta.icon, meta.name, meta.shortName || meta.name, `Lv.${lv}`, active);
        }).join('')}
        ${navItem(
          'queue',
          '📋',
          '動作佇列',
          '佇列',
          `${queueCount}${queueLoop ? '🔁' : ''}`,
          queueRunning,
          'nav-item-queue'
        )}
      </div>

      <div class="nav-group">
        <div class="nav-group-title">層界探勘</div>
        ${navItem(
          'combat',
          SKILL_META.combat.icon,
          SKILL_META.combat.name,
          SKILL_META.combat.shortName || SKILL_META.combat.name,
          `Lv.${state.skills.combat.level}`,
          state.activeAction.type === 'combat'
        )}
        <div class="layer-status-box">
          <div class="layer-chip unlocked">第 1 層：淺層苔林 ✓</div>
          <div class="layer-chip ${layer2Unlocked ? 'unlocked' : 'locked'}">
            第 2 層：硫磺熔洞 ${layer2Unlocked ? '🔓 已開放探勘' : '🔒 擊敗苔甲巨蟹'}
          </div>
          <div class="layer-chip ${layer3Unlocked ? 'unlocked' : 'locked'}">
            第 3 層：齒輪廢都 ${layer3Unlocked ? '🔓 已開放探勘' : '🔒 擊敗炎核巨像'}
          </div>
          <div class="layer-chip ${layer4Unlocked ? 'unlocked' : 'locked'}">
            第 4 層：虛空裂隙 ${layer4Unlocked ? '✨ 已解鎖標記' : '🔒 擊敗超頻巨機'}
          </div>
        </div>
      </div>

      <div class="nav-group">
        <div class="nav-group-title">營地管理</div>
        ${navItem(
          'golem',
          '🤖',
          '魔偶工坊',
          '魔偶',
          golem.unlocked ? `Lv.${golem.level}` : layer3Unlocked ? '可組裝' : '🔒L3',
          golemRunning
        )}
        ${navItem('inventory', '🎒', '倉庫與裝備', '倉庫', `${usedSlots}/${state.inventory.capacity}`, false)}
      </div>
    `;
  }

  function renderCompactQueueStrip(state, gameData) {
    const items = state.actionQueue?.items || [];
    if (items.length === 0) {
      return `
        <div class="queue-strip queue-strip-empty">
          <div class="queue-strip-chain">
            <span class="queue-strip-title">📋 動作佇列（空）</span>
            <span class="muted small-text">點卡片 +10 / +100 快速排程，或直接開啟佇列編排</span>
          </div>
          <div class="queue-strip-actions">
            <button class="btn btn-xs btn-primary" data-action="switch-tab" data-tab="queue">開啟佇列</button>
          </div>
        </div>
      `;
    }

    const activeQ = getActiveQueueItem(state);

    const chips = items
      .slice(0, 5)
      .map((q) => {
        const recipe = gameData.recipes[q.recipeId];
        const icon = SKILL_META[q.skillId]?.icon || '•';
        const isRunning = activeQ?.id === q.id;
        const countLabel =
          q.mode === 'count' ? `${q.completedCount}/${q.targetCount}` : q.mode === 'max' ? 'MAX' : '∞';
        return `<span class="queue-strip-chip ${isRunning ? 'chip-running' : ''}">${icon} ${escapeHtml(recipe?.name || q.recipeId)} <strong>${countLabel}</strong></span>`;
      })
      .join('<span class="queue-arrow">→</span>');

    const extra = items.length > 5 ? `<span class="muted small-text">…共 ${items.length} 項</span>` : '';

    return `
      <div class="queue-strip ${activeQ ? 'queue-strip-active' : ''}">
        <div class="queue-strip-chain">
          <span class="queue-strip-title">📋 動作佇列${state.actionQueue.loop ? ' 🔁' : ''}</span>
          ${chips}${extra}
        </div>
        <div class="queue-strip-actions">
          ${
            activeQ
              ? `<button class="btn btn-xs btn-danger" data-action="queue-stop">停止佇列</button>`
              : `<button class="btn btn-xs btn-primary" data-action="queue-start">▶️ 啟動佇列</button>`
          }
          <button class="btn btn-xs btn-outline" data-action="switch-tab" data-tab="queue">管理</button>
        </div>
      </div>
    `;
  }

  function renderSkillView(snap, skillId) {
    const { state, gameData, uiState } = snap;
    const skill = state.skills[skillId];
    const meta = SKILL_META[skillId];
    const nextXp = xpForNextLevel(skill.level);
    const xpPct = Math.min(100, (skill.xp / nextXp) * 100);
    const activeQ = getActiveQueueItem(state);
    const poolBonuses = getMasteryPoolBonuses(state, skillId, gameData);
    const poolPct = Math.min(100, Number((poolBonuses.ratio * 100).toFixed(1)));
    const poolAvailable = Math.floor(skill.masteryPoolXp || 0);

    const skillPotions = Object.values(gameData.items).filter(
      (it) =>
        it.category === 'consumable' &&
        it.subCategory === 'potion' &&
        (it.consumable?.potion?.scope === 'skill' || it.consumable?.potion?.scope === 'all')
    );
    const equippedPotId = state.player.potionSlot?.itemId || '';
    const equippedPotDef = equippedPotId ? gameData.items[equippedPotId] : null;
    const equippedPotCharges = state.player.potionSlot?.remainingCharges || 0;
    const equippedPotStock = equippedPotId ? getItemCount(state, equippedPotId) : 0;

    const allRecipes = getRecipesForSkill(gameData, skillId);
    const skillLayers = Object.values(gameData.layers)
      .sort((a, b) => a.order - b.order)
      .filter((layer) => allRecipes.some((r) => r.layerId === layer.id));

    const savedLayerTab = uiState.skillLayerTabs?.[skillId];
    const activeRecipeLayer =
      state.activeAction.type === 'skill' && state.activeAction.skillId === skillId
        ? gameData.recipes[state.activeAction.recipeId]?.layerId
        : null;
    const activeLayerTab =
      savedLayerTab === 'all' || skillLayers.some((l) => l.id === savedLayerTab)
        ? savedLayerTab
        : activeRecipeLayer && skillLayers.some((l) => l.id === activeRecipeLayer)
          ? activeRecipeLayer
          : skillLayers[0]?.id || 'all';

    const recipes = activeLayerTab === 'all' ? allRecipes : allRecipes.filter((r) => r.layerId === activeLayerTab);

    const layerSubTabsHtml = `
      <div class="sub-tab-bar" role="tablist" aria-label="層界分頁">
        ${skillLayers
          .map((layer) => {
            const unlockedLayer = state.progression.unlockedLayers.includes(layer.id);
            const cnt = allRecipes.filter((r) => r.layerId === layer.id).length;
            const isAct = activeLayerTab === layer.id;
            return `<button class="sub-tab-btn ${isAct ? 'active' : ''} ${!unlockedLayer ? 'sub-tab-locked' : ''}" data-action="switch-skill-layer" data-skill-id="${skillId}" data-layer-id="${layer.id}">
              ${unlockedLayer ? '' : '🔒 '}第 ${layer.order} 層 ${escapeHtml(layer.name)} <span class="sub-tab-count">${cnt}</span>
            </button>`;
          })
          .join('')}
        <button class="sub-tab-btn ${activeLayerTab === 'all' ? 'active' : ''}" data-action="switch-skill-layer" data-skill-id="${skillId}" data-layer-id="all">
          全部 <span class="sub-tab-count">${allRecipes.length}</span>
        </button>
      </div>
    `;

    const cardsHtml = recipes
      .map((recipe) => {
        const isCurrent = state.activeAction.type === 'skill' && state.activeAction.recipeId === recipe.id;
        const isCurrentViaQueue = isCurrent && activeQ?.recipeId === recipe.id;
        const layerUnlocked = state.progression.unlockedLayers.includes(recipe.layerId);
        const levelUnlocked = skill.level >= recipe.reqLevel;
        const unlocked = layerUnlocked && levelUnlocked;
        const hasInputs = hasRecipeInputs(state, recipe);
        const canFit = canFitRecipeOutputs(state, recipe, gameData);
        const metrics = calcRecipeMetrics(state, recipe, gameData);
        const actionTimeMs = metrics.actionTimeMs;
        const progressPct = isCurrent ? Math.min(100, (state.activeAction.progressMs / actionTimeMs) * 100) : 0;

        const mastery = skill.mastery[recipe.id] || { level: 1, xp: 0 };
        const mNext = masteryXpForNextLevel(mastery.level);
        const mPct = Math.min(100, (mastery.xp / mNext) * 100);
        const needPool = Math.max(1, mNext - mastery.xp);
        const canSpendPool = mastery.level < 99 && poolAvailable >= needPool;

        const inputsHtml =
          recipe.inputs.length === 0
            ? '<span class="muted">無需原料</span>'
            : recipe.inputs
                .map((inp) => {
                  const def = gameData.items[inp.itemId];
                  const owned = getItemCount(state, inp.itemId);
                  const ok = owned >= inp.qty;
                  return `<span class="tag ${ok ? 'tag-ok' : 'tag-bad'}">${escapeHtml(def.name)} ${owned}/${inp.qty}</span>`;
                })
                .join('');

        const outputsHtml = recipe.outputs
          .map((out) => {
            const def = gameData.items[out.itemId];
            const chanceStr = out.chance < 1 ? ` (${Math.round(out.chance * 100)}%)` : '';
            return `<span class="tag tag-out">${escapeHtml(def.name)} ×${out.qty}${chanceStr}</span>`;
          })
          .join('');

        const singleOutItem = recipe.outputs.length === 1 ? gameData.items[recipe.outputs[0].itemId] : null;
        const equipPreview = singleOutItem?.equipment
          ? `<div class="muted small-text">屬性：${escapeHtml(formatEquipStats(singleOutItem.equipment))}</div>`
          : singleOutItem?.consumable?.potion
            ? `<div class="muted small-text">藥效：${escapeHtml(formatPotionEffects(singleOutItem.consumable.potion))}</div>`
            : singleOutItem?.consumable?.healAmount
              ? `<div class="muted small-text">回復：+${singleOutItem.consumable.healAmount} HP</div>`
              : '';

        const metricsLines = [
          `<span>⚡ <strong>${Math.round(metrics.actionsPerHour).toLocaleString()}</strong> 次/hr ｜ +<strong>${Math.round(metrics.xpPerHour).toLocaleString()}</strong> XP/hr</span>`,
        ];
        if (metrics.inputLimit !== null) {
          const capClass = metrics.inputLimit === 0 ? 'text-danger' : '';
          metricsLines.push(
            `<span class="${capClass}">📦 現有原料可做 <strong>${metrics.inputLimit.toLocaleString()}</strong> 次${metrics.inputLimit > 0 ? `（約 ${formatCompactDurationMs(metrics.maxDurationMs)}）` : ''}</span>`
          );
        }
        if (unlocked && metrics.actionsToNextLevel > 0) {
          metricsLines.push(
            `<span>🎯 升級還需 <strong>${metrics.actionsToNextLevel.toLocaleString()}</strong> 次（約 ${formatCompactDurationMs(metrics.timeToNextLevelMs)}）</span>`
          );
        }

        const layerBadge =
          recipe.layerId === 'layer_2'
            ? `<span class="badge layer-tag ${layerUnlocked ? '' : 'badge-warn'}">第 2 層</span>`
            : '';

        const queueBadge = isCurrentViaQueue
          ? `<span class="badge badge-ok">📋 佇列 ${activeQ.mode === 'count' ? `${activeQ.completedCount}/${activeQ.targetCount}` : activeQ.mode === 'max' ? 'MAX' : '∞'}</span>`
          : '';

        let btnHtml = '';
        if (isCurrent) {
          btnHtml = `<button class="btn btn-danger btn-block" data-action="stop-action">停止動作</button>`;
        } else if (!layerUnlocked) {
          btnHtml = `<button class="btn btn-disabled btn-block" disabled>需解鎖第 2 層（擊敗苔甲巨蟹）</button>`;
        } else if (!levelUnlocked) {
          btnHtml = `<button class="btn btn-disabled btn-block" disabled>需要 Lv.${recipe.reqLevel}</button>`;
        } else if (!hasInputs) {
          btnHtml = `<button class="btn btn-disabled btn-block" disabled>原料不足</button>`;
        } else if (!canFit) {
          btnHtml = `<button class="btn btn-disabled btn-block" disabled>倉庫已滿</button>`;
        } else {
          btnHtml = `<button class="btn btn-primary btn-block" data-action="start-recipe" data-skill-id="${skillId}" data-recipe-id="${recipe.id}">開始掛機</button>`;
        }

        const quickQueueRow = `
          <div class="quick-queue-row">
            <span class="muted small-text">排程：</span>
            ${QUEUE_QUICK_COUNTS.map(
              (cnt) =>
                `<button class="btn btn-xxs btn-outline" data-action="queue-quick-add" data-skill-id="${skillId}" data-recipe-id="${recipe.id}" data-mode="count" data-count="${cnt}" title="加入佇列：做 ${cnt} 次">+${cnt}</button>`
            ).join('')}
            ${
              recipe.inputs.length > 0
                ? `<button class="btn btn-xxs btn-outline" data-action="queue-quick-add" data-skill-id="${skillId}" data-recipe-id="${recipe.id}" data-mode="max" title="加入佇列：做到原料耗盡">+MAX</button>`
                : ''
            }
            <button class="btn btn-xxs btn-outline" data-action="queue-quick-add" data-skill-id="${skillId}" data-recipe-id="${recipe.id}" data-mode="infinite" title="加入佇列：無限執行">+∞</button>
          </div>
        `;

        return `
          <div class="card recipe-card ${isCurrent ? 'card-active' : ''} ${!unlocked ? 'card-locked' : ''}" data-recipe-card="${recipe.id}">
            <div class="card-head">
              <div>
                <div class="card-title">${escapeHtml(recipe.name)}</div>
                <div class="card-sub">需求 Lv.${recipe.reqLevel} ｜ 耗時 ${formatSeconds(actionTimeMs)} ｜ +${Math.round(recipe.xp * poolBonuses.xpMultiplier)} XP</div>
              </div>
              <div class="badge-group">
                ${layerBadge}
                ${queueBadge}
                <span class="badge">熟練 Lv.${mastery.level}</span>
              </div>
            </div>

            <div class="recipe-io">
              <div class="io-row"><span class="io-label">消耗</span><div class="tag-list">${inputsHtml}</div></div>
              <div class="io-row"><span class="io-label">產出</span><div class="tag-list">${outputsHtml}</div></div>
            </div>
            ${equipPreview}

            <div class="recipe-metrics">
              ${metricsLines.join('')}
            </div>

            <div class="mastery-row">
              <div class="mastery-head-row">
                <span class="muted">熟練度 ${mastery.xp}/${mNext}</span>
                ${mastery.level >= 99 ? '<span class="badge badge-ok">MAX</span>' : `<span class="muted small-text">Lv.${mastery.level}</span>`}
              </div>
              <div class="progress-track progress-xs">
                <div class="progress-fill fill-mastery" style="width:${mPct.toFixed(1)}%"></div>
              </div>
            </div>

            <div class="progress-track progress-md">
              <div class="progress-fill fill-skill" data-live="recipe-progress-${recipe.id}" style="width:${progressPct.toFixed(1)}%"></div>
            </div>

            ${quickQueueRow}
            <div class="card-foot">${btnHtml}</div>
          </div>
        `;
      })
      .join('');

    const milestonesHtml = MASTERY_POOL_MILESTONES.map((ms) => {
      const lit = poolBonuses.ratio >= ms.threshold;
      return `<span class="milestone-chip ${lit ? 'milestone-active' : ''}" title="${escapeHtml(ms.desc)}">${lit ? '✓ ' : ''}${ms.label} ${escapeHtml(ms.desc)}</span>`;
    }).join('');

    const safeMarginNote = poolBonuses.activeMilestone
      ? `🛡️ 不掉 ${poolBonuses.activeMilestone.label} 里程碑可花：<strong>${poolBonuses.safeSpendableXp.toLocaleString()} XP</strong>`
      : `尚未達 10% 里程碑（目前可用 ${poolAvailable.toLocaleString()} XP）`;

    return `
      <section class="panel-header">
        <div>
          <h2>${meta.icon} ${meta.name} <span class="lv-badge">Lv.${skill.level}</span></h2>
          <p class="muted">${meta.desc}</p>
        </div>
        <div class="skill-xp-box">
          <div class="xp-meta">
            <span>經驗值 ${skill.xp.toLocaleString()} / ${nextXp.toLocaleString()}</span>
            <span>公共池 ${poolPct}%</span>
          </div>
          <div class="progress-track progress-md">
            <div class="progress-fill fill-xp" style="width:${xpPct.toFixed(1)}%"></div>
          </div>
        </div>
      </section>

      ${renderCompactQueueStrip(state, gameData)}

      <div class="skill-v02-bar">
        <div class="card mastery-pool-card">
          <div class="mastery-pool-head">
            <strong>✨ 熟練公共池</strong>
            <div class="mastery-pool-head-right">
              <span class="small-text muted">${poolAvailable.toLocaleString()} / ${poolBonuses.cap.toLocaleString()} XP (${poolPct}%)</span>
              <button class="btn btn-xs btn-primary" data-action="open-mastery-modal" data-skill-id="${skillId}">✨ 分配公共池</button>
            </div>
          </div>
          <div class="progress-track progress-sm">
            <div class="progress-fill fill-mastery" style="width:${poolPct.toFixed(1)}%"></div>
          </div>
          <div class="small-text muted">${safeMarginNote}</div>
          <div class="milestone-chips">${milestonesHtml}</div>
        </div>

        <div class="card potion-bar">
          <div class="mastery-pool-head">
            <strong>🧪 技能秘藥槽</strong>
            <span class="small-text muted">${
              equippedPotDef
                ? `剩 ${equippedPotCharges} 次｜庫存 ${equippedPotStock} 瓶`
                : '未裝備'
            }</span>
          </div>
          <select class="queue-select" data-bind="potion-select">
            <option value="">（不使用秘藥）</option>
            ${skillPotions
              .map((p) => {
                const qty = getItemCount(state, p.id);
                return `<option value="${p.id}" ${equippedPotId === p.id ? 'selected' : ''}>${escapeHtml(p.name)} [庫存 ${qty} 瓶]</option>`;
              })
              .join('')}
          </select>
          <div class="small-text muted">
            ${
              equippedPotDef && (equippedPotDef.consumable?.potion?.scope === 'skill' || equippedPotDef.consumable?.potion?.scope === 'all')
                ? escapeHtml(formatPotionEffects(equippedPotDef.consumable.potion))
                : equippedPotDef
                  ? `目前已裝備戰鬥秘藥「${escapeHtml(equippedPotDef.name)}」（生活技能不消耗）`
                  : '可於「秘藥鍊金」調製疾行秘藥或炎核秘藥加速掛機。'
            }
          </div>
        </div>
      </div>

      ${layerSubTabsHtml}
      <div class="card-grid">${cardsHtml}</div>
    `;
  }

  function renderQueueView(snap) {
    const { state, gameData, uiState } = snap;
    const golem = ensureGolemState(state);
    const target = uiState.queueViewTarget === 'golem' ? 'golem' : 'player';
    const playerQueueCount = state.actionQueue?.items?.length || 0;
    const golemQueueCount = golem.actionQueue?.items?.length || 0;

    const subTabsHtml = `
      <div class="sub-tab-bar" role="tablist" aria-label="雙佇列切換">
        <button class="sub-tab-btn ${target === 'player' ? 'active' : ''}" data-action="switch-queue-target" data-target="player">
          🧭 玩家佇列 <span class="sub-tab-count">${playerQueueCount}</span>
        </button>
        <button class="sub-tab-btn ${target === 'golem' ? 'active' : ''} ${!golem.unlocked ? 'sub-tab-locked' : ''}" data-action="switch-queue-target" data-target="golem">
          🤖 魔偶佇列 ${golem.unlocked ? `<span class="sub-tab-count">${golemQueueCount}</span>` : '🔒'}
        </button>
      </div>
    `;

    const draftRecipes = ensureDraftRecipe(gameData);
    const selectedDraftRecipe = gameData.recipes[queueDraft.recipeId];

    if (target === 'golem') {
      if (!golem.unlocked) {
        return `
          <section class="panel-header">
            <div>
              <h2>🤖 雙佇列：魔偶佇列 <span class="lv-badge">尚未解鎖</span></h2>
              <p class="muted">魔偶工匠可與角色並行作業（角色去打怪，魔偶在營地自動採集／鍛造／烹飪／鍊金）。</p>
            </div>
          </section>
          ${subTabsHtml}
          <div class="card layer2-card">
            <div class="card-head">
              <div>
                <div class="card-title">🔒 尚未組裝魔偶工匠</div>
                <div class="card-sub">推進至第 3 層「齒輪廢都」收集零件與動力核心後，即可於「魔偶工坊」組裝 Lv.1 原型採集魔偶。</div>
              </div>
              <button class="btn btn-primary btn-sm" data-action="switch-tab" data-tab="golem">前往魔偶工坊</button>
            </div>
          </div>
        `;
      }

      const gQueue = golem.actionQueue;
      const activeGQ = getActiveGolemQueueItem(state);
      const speedPct = Math.round(getGolemSpeedRatio(golem.level) * 100);
      const tierInfo = getGolemTier(golem.level);

      let totalFiniteMs = 0;
      let hasUnbounded = false;
      for (const item of gQueue.items) {
        const recipe = gameData.recipes[item.recipeId];
        if (!recipe) continue;
        const dur = getGolemActionTimeMs(state, recipe);
        if (item.mode === 'count') {
          totalFiniteMs += Math.max(0, item.targetCount - item.completedCount) * dur;
        } else {
          hasUnbounded = true;
        }
      }

      const estDraftTime =
        selectedDraftRecipe && queueDraft.mode === 'count'
          ? formatCompactDurationMs(getGolemActionTimeMs(state, selectedDraftRecipe) * queueDraft.targetCount)
          : null;

      const listHtml =
        gQueue.items.length === 0
          ? `
            <div class="card queue-empty">
              <div class="card-title">魔偶佇列目前為空</div>
              <p class="muted small-text">使用上方「快速加入魔偶排程」指派生產配方，魔偶將會與你的角色戰鬥或技能動作同步並行運作！</p>
            </div>
          `
          : gQueue.items
              .map((item, idx) => {
                const recipe = gameData.recipes[item.recipeId];
                const meta = SKILL_META[item.skillId] || { icon: '•', name: item.skillId };
                const isRunning = activeGQ?.id === item.id;
                const check = canRunSkillRecipe(state, item.skillId, item.recipeId, gameData);
                const dur = recipe ? getGolemActionTimeMs(state, recipe) : 3000;
                const barPct = isRunning
                  ? Math.min(100, (golem.activeAction.progressMs / dur) * 100)
                  : item.mode === 'count' && item.targetCount > 0
                    ? Math.min(100, (item.completedCount / item.targetCount) * 100)
                    : 0;

                const statusBadge = isRunning
                  ? `<span class="badge badge-ok">🤖 執行中</span>`
                  : item.status === 'completed'
                    ? `<span class="badge badge-ok">✓ 已完成</span>`
                    : item.lastError
                      ? `<span class="badge badge-warn">⏭️ ${escapeHtml(SKIP_REASON_LABELS[item.lastError] || item.lastError)}</span>`
                      : !check.ok
                        ? `<span class="badge badge-muted">⏳ ${escapeHtml(SKIP_REASON_LABELS[check.reason] || check.reason)}</span>`
                        : `<span class="badge">⏳ 就緒</span>`;

                const progressSummary =
                  item.mode === 'count'
                    ? `進度 <strong>${item.completedCount.toLocaleString()} / ${item.targetCount.toLocaleString()}</strong> ｜ 預估剩餘 <strong>${formatCompactDurationMs(Math.max(0, item.targetCount - item.completedCount) * dur)}</strong>`
                    : item.mode === 'max'
                      ? `已完成 <strong>${item.completedCount.toLocaleString()}</strong> 次 ｜ 模式：耗盡原料`
                      : `已完成 <strong>${item.completedCount.toLocaleString()}</strong> 次 ｜ 模式：無限`;

                return `
                  <div class="card queue-item-card ${isRunning ? 'card-active' : ''}">
                    <div class="queue-item-top">
                      <div class="queue-item-title-wrap">
                        <span class="queue-index">#${idx + 1}</span>
                        <div>
                          <div class="card-title">${meta.icon} ${escapeHtml(recipe?.name || item.recipeId)}</div>
                          <div class="card-sub">${meta.name}（魔偶 ${formatSeconds(dur)}/次）｜ ${progressSummary}</div>
                        </div>
                      </div>
                      <div class="badge-group">${statusBadge}</div>
                    </div>
                    <div class="progress-track progress-sm">
                      <div class="progress-fill ${isRunning ? 'fill-skill' : 'fill-xp'}" style="width:${barPct.toFixed(1)}%"></div>
                    </div>
                    <div class="queue-item-controls">
                      <div class="queue-item-edit">
                        <select class="queue-select" data-bind="golem-queue-item-mode" data-item-id="${item.id}">
                          <option value="count" ${item.mode === 'count' ? 'selected' : ''}>指定次數</option>
                          <option value="max" ${item.mode === 'max' ? 'selected' : ''}>耗盡原料 (MAX)</option>
                          <option value="infinite" ${item.mode === 'infinite' ? 'selected' : ''}>無限</option>
                        </select>
                        ${
                          item.mode === 'count'
                            ? `<input class="queue-num-input" type="number" min="1" max="999999" value="${item.targetCount}" data-bind="golem-queue-item-count" data-item-id="${item.id}" />`
                            : ''
                        }
                      </div>
                      <div class="queue-item-btns">
                        <button class="btn btn-xs btn-outline" data-action="golem-queue-move" data-item-id="${item.id}" data-dir="-1" ${idx === 0 ? 'disabled' : ''}>↑</button>
                        <button class="btn btn-xs btn-outline" data-action="golem-queue-move" data-item-id="${item.id}" data-dir="1" ${idx === gQueue.items.length - 1 ? 'disabled' : ''}>↓</button>
                        <button class="btn btn-xs btn-outline" data-action="golem-queue-remove" data-item-id="${item.id}">✕</button>
                      </div>
                    </div>
                  </div>
                `;
              })
              .join('');

      return `
        <section class="panel-header">
          <div>
            <h2>🤖 魔偶佇列 <span class="lv-badge">Lv.${golem.level} ${escapeHtml(tierInfo?.name || '')} · ${speedPct}% 速度</span></h2>
            <p class="muted">獨立於玩家主動作並行運作（可邊打怪邊讓魔偶生產）；不套用玩家熟練公共池里程碑與技能秘藥，亦支援 24 小時離線結算。</p>
          </div>
          <div class="queue-header-actions">
            ${
              golem.activeAction.type === 'skill'
                ? `<button class="btn btn-danger" data-action="golem-stop">⏹️ 停止魔偶</button>`
                : `<button class="btn btn-primary" data-action="golem-queue-start" ${gQueue.items.length === 0 ? 'disabled' : ''}>▶️ 啟動魔偶佇列</button>`
            }
            <label class="queue-loop-toggle">
              <input type="checkbox" ${gQueue.loop ? 'checked' : ''} data-bind="golem-queue-loop-check" />
              <span>🔁 循環執行</span>
            </label>
            <button class="btn btn-outline btn-sm" data-action="golem-queue-clear" ${gQueue.items.length === 0 ? 'disabled' : ''}>清空</button>
          </div>
        </section>

        ${subTabsHtml}

        <section class="card queue-composer">
          <div class="card-head">
            <div class="card-title">➕ 快速加入魔偶排程</div>
            <span class="muted small-text">
              ${estDraftTime ? `魔偶預估耗時：${estDraftTime}` : `模式：${QUEUE_MODE_LABELS[queueDraft.mode]}`}
            </span>
          </div>
          <div class="queue-composer-grid">
            <label class="composer-field">
              <span class="small-text muted">技能</span>
              <select class="queue-select" data-bind="queue-composer-skill">
                ${LIFE_SKILLS.map(
                  (sid) =>
                    `<option value="${sid}" ${queueDraft.skillId === sid ? 'selected' : ''}>${SKILL_META[sid].icon} ${SKILL_META[sid].name}</option>`
                ).join('')}
              </select>
            </label>
            <label class="composer-field composer-field-wide">
              <span class="small-text muted">配方</span>
              <select class="queue-select" data-bind="queue-composer-recipe">
                ${draftRecipes
                  .map((r) => {
                    const lOrder = gameData.layers[r.layerId]?.order || 1;
                    return `<option value="${r.id}" ${queueDraft.recipeId === r.id ? 'selected' : ''}>${escapeHtml(r.name)} (Lv.${r.reqLevel}${lOrder > 1 ? `・第${lOrder}層` : ''})</option>`;
                  })
                  .join('')}
              </select>
            </label>
            <label class="composer-field">
              <span class="small-text muted">執行模式</span>
              <select class="queue-select" data-bind="queue-composer-mode">
                <option value="count" ${queueDraft.mode === 'count' ? 'selected' : ''}>指定次數</option>
                <option value="max" ${queueDraft.mode === 'max' ? 'selected' : ''}>耗盡原料 (MAX)</option>
                <option value="infinite" ${queueDraft.mode === 'infinite' ? 'selected' : ''}>無限</option>
              </select>
            </label>
            ${
              queueDraft.mode === 'count'
                ? `
                  <label class="composer-field">
                    <span class="small-text muted">目標次數</span>
                    <input class="queue-num-input" type="number" min="1" max="999999" value="${queueDraft.targetCount}" data-bind="queue-composer-count" />
                  </label>
                `
                : ''
            }
          </div>
          <div class="queue-composer-foot">
            <div class="preset-chips">
              <span class="small-text muted">快選次數：</span>
              ${[10, 50, 100, 200, 500]
                .map(
                  (cnt) =>
                    `<button class="btn btn-xxs ${queueDraft.mode === 'count' && queueDraft.targetCount === cnt ? 'btn-primary' : 'btn-outline'}" data-action="queue-composer-preset" data-count="${cnt}">${cnt}</button>`
                )
                .join('')}
            </div>
            <div class="composer-submit-btns">
              <button class="btn btn-outline btn-sm" data-action="golem-composer-add">＋ 加入魔偶佇列</button>
              <button class="btn btn-primary btn-sm" data-action="golem-composer-add-start">▶ 加入並啟動</button>
            </div>
          </div>
        </section>

        <div class="queue-summary-bar">
          <span>魔偶排程：<strong>${gQueue.items.length}</strong> 項（效率 ${speedPct}%）</span>
          <span>預估有限工時：<strong>${formatCompactDurationMs(totalFiniteMs)}</strong>${hasUnbounded ? ' ＋ MAX／無限項' : ''}</span>
        </div>

        <div class="queue-list">${listHtml}</div>
      `;
    }

    const queue = state.actionQueue || { items: [], loop: false, activeItemId: null };
    const activeQ = getActiveQueueItem(state);

    let totalFiniteMs = 0;
    let hasUnbounded = false;
    for (const item of queue.items) {
      const recipe = gameData.recipes[item.recipeId];
      if (!recipe) continue;
      const dur = getRecipeActionTimeMs(state, recipe, gameData);
      if (item.mode === 'count') {
        const rem = Math.max(0, item.targetCount - item.completedCount);
        totalFiniteMs += rem * dur;
      } else {
        hasUnbounded = true;
      }
    }

    const estDraftTime =
      selectedDraftRecipe && queueDraft.mode === 'count'
        ? formatCompactDurationMs(getRecipeActionTimeMs(state, selectedDraftRecipe, gameData) * queueDraft.targetCount)
        : null;

    const listHtml =
      queue.items.length === 0
        ? `
          <div class="card queue-empty">
            <div class="card-title">佇列目前為空</div>
            <p class="muted small-text">使用上方「快速排程」加入項目，或在各生活技能卡片點選 <strong>+10 / +50 / +100 / +MAX</strong> 即可串出自動化產線（例如：挖粗鐵礦 ×100 → 採苔林木 ×50 → 鍛造粗鐵短劍 MAX）。</p>
          </div>
        `
        : queue.items
            .map((item, idx) => {
              const recipe = gameData.recipes[item.recipeId];
              const meta = SKILL_META[item.skillId] || { icon: '•', name: item.skillId };
              const isRunning = activeQ?.id === item.id;
              const check = canRunSkillRecipe(state, item.skillId, item.recipeId, gameData);
              const dur = recipe ? getRecipeActionTimeMs(state, recipe, gameData) : 3000;
              const barPct = isRunning
                ? Math.min(100, (state.activeAction.progressMs / dur) * 100)
                : item.mode === 'count' && item.targetCount > 0
                  ? Math.min(100, (item.completedCount / item.targetCount) * 100)
                  : 0;

              let statusBadge = '';
              if (isRunning) {
                statusBadge = `<span class="badge badge-ok">▶ 執行中</span>`;
              } else if (item.lastSkipReason) {
                statusBadge = `<span class="badge badge-warn">⏭️ 曾略過：${escapeHtml(SKIP_REASON_LABELS[item.lastSkipReason] || item.lastSkipReason)}</span>`;
              } else if (!check.ok) {
                statusBadge = `<span class="badge badge-muted">⏳ 暫待條件：${escapeHtml(SKIP_REASON_LABELS[check.reason] || check.reason)}</span>`;
              } else {
                statusBadge = `<span class="badge">⏳ 就緒等待</span>`;
              }

              let progressSummary = '';
              if (item.mode === 'count') {
                const remCount = Math.max(0, item.targetCount - item.completedCount);
                const remMs = remCount * dur;
                progressSummary = `進度 <strong>${item.completedCount.toLocaleString()} / ${item.targetCount.toLocaleString()}</strong> ｜ 預估剩餘 <strong>${formatCompactDurationMs(remMs)}</strong>`;
              } else if (item.mode === 'max') {
                const m = recipe ? calcRecipeMetrics(state, recipe, gameData) : null;
                progressSummary = `已完成 <strong>${item.completedCount.toLocaleString()}</strong> 次 ｜ 模式：耗盡原料${m && m.inputLimit !== null ? `（目前原料可做 ${m.inputLimit} 次）` : ''}`;
              } else {
                progressSummary = `已完成 <strong>${item.completedCount.toLocaleString()}</strong> 次 ｜ 模式：無限循環直到停機或滿倉`;
              }

              return `
                <div class="card queue-item-card ${isRunning ? 'card-active' : ''}">
                  <div class="queue-item-top">
                    <div class="queue-item-title-wrap">
                      <span class="queue-index">#${idx + 1}</span>
                      <div>
                        <div class="card-title">${meta.icon} ${escapeHtml(recipe?.name || item.recipeId)}</div>
                        <div class="card-sub">${meta.name} ｜ ${progressSummary}</div>
                      </div>
                    </div>
                    <div class="badge-group">
                      ${statusBadge}
                    </div>
                  </div>

                  <div class="progress-track progress-sm">
                    <div class="progress-fill ${isRunning ? 'fill-skill' : 'fill-xp'}" ${isRunning ? `data-live="queue-item-progress-${item.id}"` : ''} style="width:${barPct.toFixed(1)}%"></div>
                  </div>

                  <div class="queue-item-controls">
                    <div class="queue-item-edit">
                      <select class="queue-select" data-bind="queue-item-mode" data-item-id="${item.id}">
                        <option value="count" ${item.mode === 'count' ? 'selected' : ''}>指定次數</option>
                        <option value="max" ${item.mode === 'max' ? 'selected' : ''}>耗盡原料 (MAX)</option>
                        <option value="infinite" ${item.mode === 'infinite' ? 'selected' : ''}>無限</option>
                      </select>
                      ${
                        item.mode === 'count'
                          ? `<input class="queue-num-input" type="number" min="1" max="999999" value="${item.targetCount}" data-bind="queue-item-count" data-item-id="${item.id}" />`
                          : ''
                      }
                    </div>
                    <div class="queue-item-btns">
                      <button class="btn btn-xs btn-outline" data-action="queue-move" data-item-id="${item.id}" data-dir="-1" ${idx === 0 ? 'disabled' : ''} title="上移">↑</button>
                      <button class="btn btn-xs btn-outline" data-action="queue-move" data-item-id="${item.id}" data-dir="1" ${idx === queue.items.length - 1 ? 'disabled' : ''} title="下移">↓</button>
                      ${
                        !isRunning
                          ? `<button class="btn btn-xs btn-primary" data-action="queue-start" data-item-id="${item.id}" title="從此項開始執行佇列">▶ 執行</button>`
                          : `<button class="btn btn-xs btn-danger" data-action="queue-stop">停止</button>`
                      }
                      <button class="btn btn-xs btn-outline" data-action="queue-remove" data-item-id="${item.id}" title="移除">✕</button>
                    </div>
                  </div>
                </div>
              `;
            })
            .join('');

    return `
      <section class="panel-header">
        <div>
          <h2>📋 動作佇列 <span class="lv-badge">${queue.items.length} / 20 項</span></h2>
          <p class="muted">串聯生活技能排程（例：採礦 ×100 → 伐木 ×50 → 鍊金 MAX）；解鎖魔偶後可切換至「魔偶佇列」實現雙佇列並行。</p>
        </div>
        <div class="queue-header-actions">
          ${
            activeQ
              ? `<button class="btn btn-danger" data-action="queue-stop">⏹️ 停止佇列</button>`
              : `<button class="btn btn-primary" data-action="queue-start" ${queue.items.length === 0 ? 'disabled' : ''}>▶️ 啟動佇列</button>`
          }
          <label class="queue-loop-toggle">
            <input type="checkbox" ${queue.loop ? 'checked' : ''} data-bind="queue-loop-check" />
            <span>🔁 循環執行</span>
          </label>
          <button class="btn btn-outline btn-sm" data-action="queue-clear" ${queue.items.length === 0 ? 'disabled' : ''}>清空</button>
        </div>
      </section>

      ${subTabsHtml}

      <section class="card queue-composer">
        <div class="card-head">
          <div class="card-title">➕ 快速加入排程</div>
          <span class="muted small-text">
            ${estDraftTime ? `此項預估耗時：${estDraftTime}` : `模式：${QUEUE_MODE_LABELS[queueDraft.mode]}`}
          </span>
        </div>
        <div class="queue-composer-grid">
          <label class="composer-field">
            <span class="small-text muted">技能</span>
            <select class="queue-select" data-bind="queue-composer-skill">
              ${LIFE_SKILLS.map(
                (sid) =>
                  `<option value="${sid}" ${queueDraft.skillId === sid ? 'selected' : ''}>${SKILL_META[sid].icon} ${SKILL_META[sid].name}</option>`
              ).join('')}
            </select>
          </label>
          <label class="composer-field composer-field-wide">
            <span class="small-text muted">配方</span>
            <select class="queue-select" data-bind="queue-composer-recipe">
              ${draftRecipes
                .map((r) => {
                  const lOrder = gameData.layers[r.layerId]?.order || 1;
                  return `<option value="${r.id}" ${queueDraft.recipeId === r.id ? 'selected' : ''}>${escapeHtml(r.name)} (Lv.${r.reqLevel}${lOrder > 1 ? `・第${lOrder}層` : ''})</option>`;
                })
                .join('')}
            </select>
          </label>
          <label class="composer-field">
            <span class="small-text muted">執行模式</span>
            <select class="queue-select" data-bind="queue-composer-mode">
              <option value="count" ${queueDraft.mode === 'count' ? 'selected' : ''}>指定次數</option>
              <option value="max" ${queueDraft.mode === 'max' ? 'selected' : ''}>耗盡原料 (MAX)</option>
              <option value="infinite" ${queueDraft.mode === 'infinite' ? 'selected' : ''}>無限</option>
            </select>
          </label>
          ${
            queueDraft.mode === 'count'
              ? `
                <label class="composer-field">
                  <span class="small-text muted">目標次數</span>
                  <input class="queue-num-input" type="number" min="1" max="999999" value="${queueDraft.targetCount}" data-bind="queue-composer-count" />
                </label>
              `
              : ''
          }
        </div>
        <div class="queue-composer-foot">
          <div class="preset-chips">
            <span class="small-text muted">快選次數：</span>
            ${[10, 50, 100, 200, 500]
              .map(
                (cnt) =>
                  `<button class="btn btn-xxs ${queueDraft.mode === 'count' && queueDraft.targetCount === cnt ? 'btn-primary' : 'btn-outline'}" data-action="queue-composer-preset" data-count="${cnt}">${cnt}</button>`
              )
              .join('')}
          </div>
          <div class="composer-submit-btns">
            <button class="btn btn-outline btn-sm" data-action="queue-composer-add">＋ 加入佇列</button>
            <button class="btn btn-primary btn-sm" data-action="queue-composer-add-start">▶ 加入並啟動</button>
          </div>
        </div>
      </section>

      <div class="queue-summary-bar">
        <span>目前排程：<strong>${queue.items.length}</strong> 項${queue.loop ? '（循環模式：完成後重置進度並從頭接續）' : '（單輪模式：完成後自動移出佇列）'}</span>
        <span>預估有限工時：<strong>${formatCompactDurationMs(totalFiniteMs)}</strong>${hasUnbounded ? ' ＋ MAX／無限項' : ''}</span>
      </div>

      <div class="queue-list">${listHtml}</div>
    `;
  }

  function renderGolemView(snap) {
    const { state, gameData } = snap;
    const golem = ensureGolemState(state);
    const layer3Unlocked = state.progression.unlockedLayers.includes('layer_3');
    const currentTier = getGolemTier(golem.level);
    const nextTier = getNextGolemTier(state);
    const upgradeCheck = canCraftOrUpgradeGolem(state, gameData);
    const speedPct = Math.round(getGolemSpeedRatio(golem.level) * 100);
    const runningRecipe =
      golem.unlocked && golem.activeAction.type === 'skill' ? gameData.recipes[golem.activeAction.recipeId] : null;
    const runningDur = runningRecipe ? getGolemActionTimeMs(state, runningRecipe) : 1;
    const runningPct = runningRecipe ? Math.min(100, (golem.activeAction.progressMs / runningDur) * 100) : 0;

    const upgradeCardHtml = nextTier
      ? `
        <section class="card golem-upgrade-card">
          <div class="card-head">
            <div>
              <div class="card-title">${golem.level === 0 ? '🔧 組裝魔偶工匠' : `⬆️ 升級至 Lv.${nextTier.level}：${escapeHtml(nextTier.name)}`}</div>
              <div class="card-sub">${escapeHtml(nextTier.desc)}（效率：${golem.level === 0 ? '0%' : `${speedPct}%`} → <strong>${Math.round(nextTier.speedRatio * 100)}%</strong>）</div>
            </div>
            <span class="badge ${upgradeCheck.ok ? 'badge-ok' : 'badge-warn'}">
              ${!layer3Unlocked ? '🔒 需解鎖第 3 層' : upgradeCheck.ok ? '可立即升級' : '素材／金幣不足'}
            </span>
          </div>
          <div class="tag-row">
            <span class="tag ${(state.progression.gold || 0) >= nextTier.goldCost ? 'tag-ok' : 'tag-bad'}">
              🪙 金幣 ${(state.progression.gold || 0).toLocaleString()} / ${nextTier.goldCost.toLocaleString()}
            </span>
            ${nextTier.materials
              .map((m) => {
                const owned = getItemCount(state, m.itemId);
                const def = gameData.items[m.itemId];
                return `<span class="tag ${owned >= m.qty ? 'tag-ok' : 'tag-bad'}">${escapeHtml(def?.name || m.itemId)} ${owned}/${m.qty}</span>`;
              })
              .join('')}
          </div>
          <div class="card-foot">
            <button class="btn btn-primary" data-action="golem-craft-upgrade" ${upgradeCheck.ok ? '' : 'disabled'}>
              ${golem.level === 0 ? '🤖 組裝原型採集魔偶' : `⬆️ 升級至 Lv.${nextTier.level}（${Math.round(nextTier.speedRatio * 100)}% 速度）`}
            </button>
          </div>
        </section>
      `
      : `
        <section class="card golem-upgrade-card card-active">
          <div class="card-title">🏆 魔偶工匠已達最高階 Lv.${GOLEM_MAX_LEVEL}（100% 玩家基準速度）</div>
          <p class="muted small-text">已完美同步的終極齒輪工匠，隨時可與你並行推進任何生活技能產線！</p>
        </section>
      `;

    const activeStatusHtml = golem.unlocked
      ? `
        <section class="card golem-status-card ${runningRecipe ? 'card-active' : ''}">
          <div class="card-head">
            <div>
              <div class="card-title">
                🤖 ${escapeHtml(currentTier?.name || '魔偶工匠')}
                <span class="badge badge-ok">Lv.${golem.level} · ${speedPct}% 速度</span>
              </div>
              <div class="card-sub">
                ${
                  runningRecipe
                    ? `作業中：${SKILL_META[runningRecipe.skillId]?.icon || ''} ${escapeHtml(runningRecipe.name)}（${formatSeconds(runningDur)} / 次）`
                    : '目前待機中 — 請前往「魔偶佇列」指派生產任務。'
                }
              </div>
            </div>
            <div class="badge-group">
              ${
                runningRecipe
                  ? `<button class="btn btn-xs btn-danger" data-action="golem-stop">停止魔偶</button>`
                  : golem.actionQueue.items.length > 0
                    ? `<button class="btn btn-xs btn-primary" data-action="golem-queue-start">▶️ 啟動魔偶佇列</button>`
                    : ''
              }
              <button class="btn btn-xs btn-outline" data-action="switch-tab" data-tab="queue" onclick="void 0">管理雙佇列</button>
            </div>
          </div>
          <div class="progress-track progress-md">
            <div class="progress-fill fill-skill" style="width:${runningPct.toFixed(1)}%"></div>
          </div>
          <div class="small-text muted">
            佇列項目：${golem.actionQueue.items.length} 項${golem.actionQueue.loop ? '（🔁 循環中）' : ''} ｜ 規則：魔偶獨立於玩家熟練公共池與技能秘藥，產出直接進入共用倉庫並獲得技能經驗。
          </div>
        </section>
      `
      : '';

    const tiersHtml = GOLEM_UPGRADE_TIERS.map((t) => {
      const done = golem.level >= t.level;
      const isCur = golem.level === t.level;
      return `
        <div class="golem-tier-row ${done ? 'tier-done' : ''} ${isCur ? 'tier-current' : ''}">
          <div>
            <strong>Lv.${t.level} ${escapeHtml(t.name)}</strong>
            <span class="badge ${done ? 'badge-ok' : ''}">${Math.round(t.speedRatio * 100)}% 效率</span>
          </div>
          <div class="small-text muted">${escapeHtml(t.desc)}</div>
        </div>
      `;
    }).join('');

    return `
      <section class="panel-header">
        <div>
          <h2>🤖 魔偶工坊 <span class="lv-badge">${golem.unlocked ? `Lv.${golem.level} / ${GOLEM_MAX_LEVEL}` : '未組裝'}</span></h2>
          <p class="muted">第 3 層「齒輪廢都」專屬系統：組裝並升級魔偶工匠，開啟「角色打怪 × 魔偶生產」雙佇列並行！</p>
        </div>
        ${
          golem.unlocked
            ? `<button class="btn btn-primary btn-sm" data-action="switch-queue-target" data-target="golem" data-tab="queue">📋 前往魔偶佇列</button>`
            : ''
        }
      </section>

      ${activeStatusHtml}
      ${upgradeCardHtml}

      <section class="card">
        <div class="card-title">⚙️ 6 階速度成長路線（50% → 100%）</div>
        <div class="golem-tier-list">${tiersHtml}</div>
      </section>
    `;
  }

  function renderCombatView(snap) {
    const { state, gameData, derivedStats, combatLogs, uiState } = snap;
    const m = computeLiveMetrics(snap);
    const combatSkill = state.skills.combat;
    const nextXp = xpForNextLevel(combatSkill.level);
    const xpPct = Math.min(100, (combatSkill.xp / nextXp) * 100);

    const activeMon =
      state.activeAction.type === 'combat' ? gameData.monsters[state.activeAction.monsterId] : null;
    const cs = state.activeAction.combatState;

    const foodItems = Object.values(gameData.items).filter(
      (it) => it.category === 'consumable' && it.subCategory === 'food'
    );
    const selectedFoodId = state.player.foodSlot.itemId || '';
    const selectedFoodDef = selectedFoodId ? gameData.items[selectedFoodId] : null;
    const selectedFoodQty = selectedFoodId ? getItemCount(state, selectedFoodId) : 0;
    const autoEatRatio = state.player.foodSlot.autoEatThreshold ?? 0.4;
    const autoEatPct = Math.round(autoEatRatio * 100);
    const autoEatHp = Math.floor(derivedStats.maxHp * autoEatRatio);

    const combatPotions = Object.values(gameData.items).filter(
      (it) =>
        it.category === 'consumable' &&
        it.subCategory === 'potion' &&
        (it.consumable?.potion?.scope === 'combat' || it.consumable?.potion?.scope === 'all')
    );
    const selectedPotId = state.player.potionSlot?.itemId || '';
    const selectedPotDef = selectedPotId ? gameData.items[selectedPotId] : null;
    const selectedPotCharges = state.player.potionSlot?.remainingCharges || 0;
    const selectedPotStock = selectedPotId ? getItemCount(state, selectedPotId) : 0;

    const ammoItems = Object.values(gameData.items).filter(
      (it) => it.category === 'consumable' && (it.subCategory === 'ammo' || it.subCategory === 'rune')
    );
    const selectedAmmoId = state.player.ammoSlot?.itemId || '';
    const selectedAmmoDef = selectedAmmoId ? gameData.items[selectedAmmoId] : null;
    const selectedAmmoQty = selectedAmmoId ? getItemCount(state, selectedAmmoId) : 0;
    const activeAmmoQty = derivedStats.activeAmmoId ? getItemCount(state, derivedStats.activeAmmoId) : 0;
    const playerStyleMeta = COMBAT_STYLE_META[derivedStats.combatStyle || 'melee'] || COMBAT_STYLE_META.melee;

    const layer1 = gameData.layers.layer_1;
    const layer2 = gameData.layers.layer_2;
    const layer3 = gameData.layers.layer_3;
    const layer4 = gameData.layers.layer_4;
    const layer2Unlocked = state.progression.unlockedLayers.includes('layer_2');
    const layer3Unlocked = state.progression.unlockedLayers.includes('layer_3');
    const layer4Unlocked = state.progression.unlockedLayers.includes('layer_4');
    const layer1Monsters = [...layer1.monsterIds, layer1.bossId].filter(Boolean);
    const layer2Monsters = [...(layer2?.monsterIds || []), layer2?.bossId].filter(Boolean);
    const layer3Monsters = [...(layer3?.monsterIds || []), layer3?.bossId].filter(Boolean);
    const layer2Hazard = calcLayerHazardDps(layer2, derivedStats);
    const layer3Hazard = calcLayerHazardDps(layer3, derivedStats);

    const triangleBadgeHtml = (triangle) => {
      if (!triangle || triangle.relation === 'neutral') return '';
      if (triangle.relation === 'advantage') {
        return `<span class="badge badge-ok" title="戰鬥三角剋制：對其傷害 +20%，承受傷害 -15%">▲ 剋制</span>`;
      }
      return `<span class="badge badge-danger" title="戰鬥三角被剋：對其傷害 -15%，承受傷害 +15%">▼ 被剋</span>`;
    };

    const hazardInlineHtml = (hazard) => {
      if (!hazard?.active) return '';
      const meta = RESIST_META[hazard.type] || { icon: '⚠️', name: '環境抗性' };
      const label = hazard.type === 'shock' ? '高壓感電' : hazard.type === 'heat' ? '環境灼燒' : '環境傷害';
      return `<div class="hazard-inline-warn">${meta.icon} ${label}：-${hazard.dps} HP/秒（${meta.name} ${hazard.resist}/${hazard.requirement}）</div>`;
    };

    const safetyBadgeHtml = (metrics) => {
      if (metrics.missingAmmo) {
        const need = derivedStats.combatStyle === 'ranged' ? '箭矢' : '符文';
        return `<span class="badge badge-danger" title="遠程／魔法武器需裝備對應且有庫存的${need}">🔴 缺少${need}</span>`;
      }
      if (metrics.safetyLevel === 'danger') {
        const label = metrics.lethalRisk ? '🔴 單擊危險' : '🔴 易暴斃';
        const tip = metrics.lethalRisk
          ? '單擊最高傷害達自動進食安全線，離線將自動撤退'
          : '未配口糧且單場預估承傷超過最大生命，請先穿裝或攜帶口糧';
        return `<span class="badge badge-danger" title="${tip}">${label}</span>`;
      }
      if (metrics.safetyLevel === 'warn') {
        return `<span class="badge badge-warn" title="口糧或彈藥續航偏短">🟡 注意補給</span>`;
      }
      return `<span class="badge badge-ok" title="單擊低於安全線且續航充足">🟢 安全穩掛</span>`;
    };

    const sustainText = (metrics) => {
      const parts = [];
      if (metrics.expectedDmgTakenPerKill <= 0) parts.push('🛡️ 幾乎無傷');
      else if (metrics.foodSustainMs === 0) parts.push('⚠️ 未配口糧');
      else parts.push(`🍲 口糧約 ${formatCompactDurationMs(metrics.foodSustainMs)}`);

      if (derivedStats.requiresAmmo) {
        const icon = derivedStats.combatStyle === 'ranged' ? '🏹' : '🔮';
        if (metrics.missingAmmo) parts.push(`${icon} 缺彈藥`);
        else parts.push(`${icon} 彈藥約 ${formatCompactDurationMs(metrics.ammoSustainMs)}`);
      }
      return parts.join(' ｜ ');
    };

    let monsterArenaHtml = `
      <div class="arena-empty">
        <p>目前未處於戰鬥中。</p>
        <p class="muted">選擇下方第 1～3 層魔物／守門首領開始掛機討伐；善用「⚔️ 近戰 &gt; 🏹 遠程 &gt; 🔮 魔法 &gt; ⚔️ 近戰」三角剋制！</p>
        ${
          state.player.hp < derivedStats.maxHp
            ? `<button class="btn btn-primary" data-action="rest-camp">在營地回滿生命</button>`
            : ''
        }
      </div>
    `;

    if (activeMon && cs) {
      const dmgTypeMeta = DAMAGE_TYPE_META[activeMon.damageType || 'physical'] || DAMAGE_TYPE_META.physical;
      const monStyleMeta = COMBAT_STYLE_META[activeMon.combatStyle || 'melee'] || COMBAT_STYLE_META.melee;
      const monLayer = gameData.layers[activeMon.layerId];
      const monMetrics = estimateCombatMetrics(
        derivedStats,
        activeMon,
        selectedFoodDef,
        selectedFoodQty,
        autoEatRatio,
        monLayer,
        activeAmmoQty
      );
      const monMaxHit = monMetrics.monMaxHit;
      const playerHitPct = monMetrics.playerHitChance;
      const monHitPct = monMetrics.monHitChance;
      const dangerWarn = monMaxHit >= autoEatHp;

      monsterArenaHtml = `
        <div class="fighter-card" data-fighter="monster">
          <div class="fighter-head">
            <strong>
              ${activeMon.isBoss ? '👑 ' : ''}${escapeHtml(activeMon.name)}
              <span class="badge style-badge style-${activeMon.combatStyle || 'melee'}">${monStyleMeta.icon} ${monStyleMeta.name}</span>
              <span class="badge">${dmgTypeMeta.icon} ${dmgTypeMeta.name}</span>
            </strong>
            <div class="badge-group">
              ${triangleBadgeHtml(monMetrics.triangle)}
              ${safetyBadgeHtml(monMetrics)}
              <span class="badge ${activeMon.isBoss ? 'badge-boss' : ''}">${cs.inRespawn ? '重生中...' : '戰鬥中'}</span>
            </div>
          </div>
          <div class="bar-label"><span>生命</span><span data-live="monster-hp-text">${m.monHpCur} / ${m.monHpMax}</span></div>
          <div class="progress-track progress-md"><div class="progress-fill fill-hp" data-live="monster-hp-fill" style="width:${m.monHpPct.toFixed(1)}%"></div></div>
          <div class="bar-label"><span>${cs.inRespawn ? '重生倒數' : '攻擊讀條'}</span><span>${formatSeconds(cs.inRespawn ? activeMon.respawnTimeMs : activeMon.stats.attackSpeedMs)}</span></div>
          <div class="progress-track progress-sm"><div class="progress-fill fill-combat" data-live="monster-atk-fill" style="width:${m.monAtkPct.toFixed(1)}%"></div></div>
          <div class="stat-mini-grid">
            <span>攻 ${activeMon.stats.attack} ｜ 防 ${activeMon.stats.defense}</span>
            <span>迴避 ${formatPct(activeMon.stats.evasion || 0)}</span>
            <span>你實際命中 ${formatPct(playerHitPct)}</span>
            <span>敵實際命中 ${formatPct(monHitPct)}</span>
            <span class="${dangerWarn ? 'text-danger' : ''}">對你實傷 ${monMaxHit}</span>
            <span>預估 ${Math.round(monMetrics.killsPerHour)} 隻/hr</span>
          </div>
          ${hazardInlineHtml(monMetrics.hazard)}
          <div class="combat-rate-strip">
            <span>📈 +${Math.round(monMetrics.xpPerHour).toLocaleString()} XP/hr ｜ +${Math.round(monMetrics.goldPerHour).toLocaleString()} 金/hr</span>
            <span>${sustainText(monMetrics)}</span>
          </div>
          <button class="btn btn-danger btn-block" data-action="stop-action">撤出戰鬥</button>
        </div>
      `;
    }

    const renderMonsterCard = (monId) => {
      const mon = gameData.monsters[monId];
      if (!mon) return '';
      const monLayer = gameData.layers[mon.layerId];
      const isFighting = activeMon?.id === mon.id;
      const defeated = state.progression.defeatedBosses.includes(mon.id);
      const dmgTypeMeta = DAMAGE_TYPE_META[mon.damageType || 'physical'] || DAMAGE_TYPE_META.physical;
      const monStyleMeta = COMBAT_STYLE_META[mon.combatStyle || 'melee'] || COMBAT_STYLE_META.melee;
      const monMetrics = estimateCombatMetrics(
        derivedStats,
        mon,
        selectedFoodDef,
        selectedFoodQty,
        autoEatRatio,
        monLayer,
        activeAmmoQty
      );
      const estPlayerDmg = monMetrics.basePlayerDmg;
      const estMonDmg = monMetrics.monMaxHit;
      const playerHitPct = monMetrics.playerHitChance;
      const monHitPct = monMetrics.monHitChance;
      const dropsText = mon.drops
        .map((d) => `${gameData.items[d.itemId].name} (${Math.round(d.chance * 100)}%)`)
        .join('、');

      return `
        <div class="card monster-card ${mon.isBoss ? 'card-boss' : ''} ${isFighting ? 'card-active' : ''}">
          <div class="card-head">
            <div>
              <div class="card-title">
                ${mon.isBoss ? '👑 ' : ''}${escapeHtml(mon.name)}
                <span class="badge style-badge style-${mon.combatStyle || 'melee'}">${monStyleMeta.icon} ${monStyleMeta.name}</span>
                <span class="badge">${dmgTypeMeta.icon} ${dmgTypeMeta.name}</span>
              </div>
              <div class="card-sub card-sub-stats">
                <span>HP ${mon.stats.maxHp}</span>
                <span>攻 ${mon.stats.attack}</span>
                <span>防 ${mon.stats.defense}</span>
                <span>迴避 ${formatPct(mon.stats.evasion || 0)}</span>
              </div>
            </div>
            <div class="badge-group">
              ${triangleBadgeHtml(monMetrics.triangle)}
              ${safetyBadgeHtml(monMetrics)}
              ${
                mon.isBoss
                  ? `<span class="badge ${defeated ? 'badge-ok' : 'badge-boss'}">${defeated ? '已擊敗 ✓' : '守門首領'}</span>`
                  : `<span class="badge">+${mon.combatXp} XP</span>`
              }
            </div>
          </div>
          <div class="combat-preview">
            <span>對其傷害 <strong>${estPlayerDmg}</strong>（命中 ${formatPct(playerHitPct)}）</span>
            <span>承傷 <strong class="${estMonDmg >= autoEatHp ? 'text-danger' : ''}">${estMonDmg}</strong>（敵命中 ${formatPct(monHitPct)}）</span>
            <span>金幣 ${mon.goldRange[0]}~${mon.goldRange[1]}</span>
          </div>
          ${hazardInlineHtml(monMetrics.hazard)}
          <div class="recipe-metrics">
            <span>⚡ 預估 <strong>${formatSeconds(monMetrics.avgKillTimeMs)}</strong>/隻（~${Math.round(monMetrics.killsPerHour)} 隻/hr ｜ +${Math.round(monMetrics.xpPerHour).toLocaleString()} XP/hr）</span>
            <span>${sustainText(monMetrics)}</span>
          </div>
          <div class="muted small-text">掉落：${escapeHtml(dropsText)}</div>
          <div class="card-foot">
            ${
              isFighting
                ? `<button class="btn btn-danger btn-block" data-action="stop-action">停止討伐</button>`
                : `<button class="btn ${mon.isBoss ? 'btn-boss' : 'btn-primary'} btn-block" data-action="start-combat" data-monster-id="${mon.id}">開始討伐</button>`
            }
          </div>
        </div>
      `;
    };

    const allLayers = Object.values(gameData.layers).sort((a, b) => a.order - b.order);
    const defaultCombatLayer =
      activeMon?.layerId || (layer3Unlocked ? 'layer_3' : layer2Unlocked ? 'layer_2' : 'layer_1');
    const activeCombatLayer =
      uiState.combatLayerTab && gameData.layers[uiState.combatLayerTab]
        ? uiState.combatLayerTab
        : defaultCombatLayer;

    const combatLayerTabsHtml = `
      <div class="sub-tab-bar" role="tablist" aria-label="探索層界分頁">
        ${allLayers
          .map((layer) => {
            const isUnlocked = state.progression.unlockedLayers.includes(layer.id);
            const hasMonsters = (layer.monsterIds?.length || 0) > 0 || Boolean(layer.bossId);
            const isAct = activeCombatLayer === layer.id;
            const prefix = !hasMonsters ? (isUnlocked ? '✨ ' : '🔒 ') : isUnlocked ? '' : '🔒 ';
            const suffix = !hasMonsters ? '（V0.4）' : '';
            return `<button class="sub-tab-btn ${isAct ? 'active' : ''} ${!isUnlocked ? 'sub-tab-locked' : ''}" data-action="switch-combat-layer" data-layer-id="${layer.id}">
              ${prefix}第 ${layer.order} 層 ${escapeHtml(layer.name)}${suffix}
            </button>`;
          })
          .join('')}
      </div>
    `;

    const layer1CardsHtml = layer1Monsters.map(renderMonsterCard).join('');
    let activeLayerContentHtml = '';
    if (activeCombatLayer === 'layer_1') {
      activeLayerContentHtml = `
        <div class="card-grid">${layer1CardsHtml}</div>
      `;
    } else if (activeCombatLayer === 'layer_2') {
      activeLayerContentHtml = layer2Unlocked
        ? `
          <div class="hazard-banner ${layer2Hazard.active ? 'hazard-active' : 'hazard-safe'}">
            <div>
              <strong>🔥 環境減益：硫磺高溫（需求高溫抗性 ${layer2.hazard.requirement}）</strong>
              <div class="small-text">
                ${
                  layer2Hazard.active
                    ? `目前高溫抗性 <strong>${layer2Hazard.resist} / ${layer2Hazard.requirement}</strong>，戰鬥中每秒承受 <strong>-${layer2Hazard.dps} HP</strong> 環境灼燒！建議裝備「耐熱秘藥」(+15) 或鍛造第 2 層耐炎裝備。`
                    : `目前高溫抗性 <strong>${layer2Hazard.resist} / ${layer2Hazard.requirement}</strong> — ✅ 已達門檻，完全免疫環境灼燒！`
                }
              </div>
            </div>
            <span class="badge ${layer2Hazard.active ? 'badge-danger' : 'badge-ok'}">${layer2Hazard.active ? `灼燒 -${layer2Hazard.dps}/s` : '免疫灼燒 ✓'}</span>
          </div>
          <div class="card-grid">${layer2Monsters.map(renderMonsterCard).join('')}</div>
        `
        : `
          <div class="card layer2-card">
            <div class="card-head">
              <div>
                <div class="card-title">第 2 層：${escapeHtml(layer2.name)}</div>
                <div class="card-sub">${escapeHtml(layer2.description)}</div>
              </div>
              <span class="badge">🔒 尚未解鎖</span>
            </div>
            <div class="muted small-text">
              解鎖條件：擊敗第 1 層守門首領「苔甲巨蟹」。環境減益預覽：🔥 高溫（目前高溫抗性 <strong>${derivedStats.hazardResist.heat} / ${layer2.hazard.requirement}</strong>，未達標每秒最高 -${Math.round(layer2.hazard.damagePctPerSec * 100)}% 生命）
            </div>
          </div>
        `;
    } else if (activeCombatLayer === 'layer_3' && layer3) {
      activeLayerContentHtml = layer3Unlocked
        ? `
          <div class="hazard-banner ${layer3Hazard.active ? 'hazard-active' : 'hazard-safe'}">
            <div>
              <strong>⚡ 環境減益：高壓雷蝕（需求雷蝕抗性 ${layer3.hazard.requirement}）</strong>
              <div class="small-text">
                ${
                  layer3Hazard.active
                    ? `目前雷蝕抗性 <strong>${layer3Hazard.resist} / ${layer3Hazard.requirement}</strong>，戰鬥中每秒承受 <strong>-${layer3Hazard.dps} HP</strong> 高壓感電！建議裝備「絕緣秘藥」(+18) 或鍛造第 3 層絕緣／齒輪防具。`
                    : `目前雷蝕抗性 <strong>${layer3Hazard.resist} / ${layer3Hazard.requirement}</strong> — ✅ 已達門檻，完全免疫高壓感電！`
                }
              </div>
            </div>
            <span class="badge ${layer3Hazard.active ? 'badge-danger' : 'badge-ok'}">${layer3Hazard.active ? `感電 -${layer3Hazard.dps}/s` : '免疫雷蝕 ✓'}</span>
          </div>
          <div class="card-grid">${layer3Monsters.map(renderMonsterCard).join('')}</div>
        `
        : `
          <div class="card layer2-card">
            <div class="card-head">
              <div>
                <div class="card-title">第 3 層：${escapeHtml(layer3.name)}</div>
                <div class="card-sub">${escapeHtml(layer3.description)}</div>
              </div>
              <span class="badge">🔒 擊敗炎核巨像解鎖</span>
            </div>
            <div class="muted small-text">
              解鎖條件：擊敗第 2 層守門首領「炎核巨像」。環境減益預覽：⚡ 雷蝕（目前雷蝕抗性 <strong>${derivedStats.hazardResist.shock} / ${layer3.hazard.requirement}</strong>，未達標每秒最高 -${Math.round(layer3.hazard.damagePctPerSec * 100)}% 生命）。解鎖後亦可組裝「🤖 魔偶工匠」！
            </div>
          </div>
        `;
    } else if (layer4) {
      activeLayerContentHtml = `
        <div class="card layer2-card ${layer4Unlocked ? 'layer2-open' : ''}">
          <div class="card-head">
            <div>
              <div class="card-title">第 4 層：${escapeHtml(layer4.name)}</div>
              <div class="card-sub">${escapeHtml(layer4.description)}</div>
            </div>
            <span class="badge ${layer4Unlocked ? 'badge-ok' : ''}">${layer4Unlocked ? '已解鎖標記 ✓（V0.4 開放）' : '🔒 擊敗超載泰坦解鎖'}</span>
          </div>
          <div class="muted small-text">
            環境減益預覽：🌑 虛空侵蝕（目前虛空抗性 <strong>${derivedStats.hazardResist.void} / ${layer4.hazard.requirement}</strong>，未達標每秒最高 -${Math.round(layer4.hazard.damagePctPerSec * 100)}% 生命）
          </div>
        </div>
      `;
    }

    const loadouts = ensureLoadouts(state);
    const combatLoadoutBarHtml = `
      <div class="combat-loadout-bar">
        <span class="small-text muted">⚡ 配裝快切：</span>
        <div class="combat-loadout-btns">
          ${loadouts
            .map((l) => {
              const hasAny =
                Object.values(l.itemIds || {}).some(Boolean) ||
                Boolean(l.foodItemId) ||
                Boolean(l.potionItemId) ||
                Boolean(l.ammoItemId);
              const isAct = state.player.activeLoadoutId === l.id;
              return `<button class="btn btn-xxs ${isAct ? 'btn-primary' : 'btn-outline'}" data-action="apply-loadout" data-loadout-id="${escapeHtml(l.id)}" ${hasAny ? '' : 'disabled'} title="${hasAny ? `一鍵切換「${escapeHtml(l.name)}」` : '尚未儲存配裝，請至倉庫與裝備頁儲存'}">${escapeHtml(l.name)}</button>`;
            })
            .join('')}
          <button class="btn btn-xxs btn-outline" data-action="switch-tab" data-tab="inventory" title="前往裝備與配裝頁編輯">編輯</button>
        </div>
      </div>
    `;

    const progressBadgeText = layer4Unlocked
      ? '✨ 第 4 層標記已解鎖'
      : layer3Unlocked
        ? '🔓 第 3 層開放中'
        : layer2Unlocked
          ? '🔓 第 2 層開放中'
          : '🔒 第 2 層未解鎖';

    return `
      <section class="panel-header">
        <div>
          <h2>⚔️ 深淵探索 <span class="lv-badge">戰鬥 Lv.${combatSkill.level}</span></h2>
          <p class="muted">戰鬥三角：⚔️ 近戰 &gt; 🏹 遠程 &gt; 🔮 魔法 &gt; ⚔️ 近戰（剋制 +20%傷/-15%承；魔法無視 30% 防禦）。</p>
        </div>
        <div class="skill-xp-box">
          <div class="xp-meta">
            <span>戰鬥經驗 ${combatSkill.xp.toLocaleString()} / ${nextXp.toLocaleString()}</span>
            <span>${progressBadgeText}</span>
          </div>
          <div class="progress-track progress-md">
            <div class="progress-fill fill-xp" style="width:${xpPct.toFixed(1)}%"></div>
          </div>
        </div>
      </section>

      ${renderDetailedStatsPanel(state, derivedStats, gameData)}

      <div class="arena-grid">
        <div class="fighter-card" data-fighter="player">
          <div class="fighter-head">
            <strong>
              🧭 探勘者（你）
              <span class="badge style-badge style-${derivedStats.combatStyle || 'melee'}">${playerStyleMeta.icon} ${playerStyleMeta.name}</span>
            </strong>
            <span class="badge">攻速 ${formatSeconds(derivedStats.attackSpeedMs)}</span>
          </div>
          ${combatLoadoutBarHtml}
          <div class="bar-label"><span>生命</span><span data-live="player-hp-text">${m.hpCur} / ${m.hpMax}</span></div>
          <div class="progress-track progress-md"><div class="progress-fill fill-hp" data-live="player-hp-fill" style="width:${m.hpPct.toFixed(1)}%"></div></div>
          <div class="bar-label"><span>攻擊讀條</span><span>命中 ${formatPct(derivedStats.accuracy)} ｜ 暴擊 ${formatPct(derivedStats.critChance)}</span></div>
          <div class="progress-track progress-sm"><div class="progress-fill fill-skill" data-live="player-atk-fill" style="width:${m.playerAtkPct.toFixed(1)}%"></div></div>
          <div class="stat-mini-grid">
            <span>攻 ${derivedStats.attack}</span>
            <span>防 ${derivedStats.defense}（-${derivedStats.defenseMitigation}）</span>
            <span>迴避 ${formatPct(derivedStats.evasion)}</span>
            <span>進食線 ${autoEatHp} HP</span>
          </div>

          <div class="food-controls">
            <label class="control-row">
              <span>🏹／🔮 彈藥／符文槽：${
                selectedAmmoDef
                  ? `<strong>${escapeHtml(selectedAmmoDef.name)} ×${selectedAmmoQty}</strong>`
                  : '<span class="muted">未裝備</span>'
              }</span>
              <select data-bind="ammo-select">
                <option value="">（未裝備彈藥／符文）</option>
                ${ammoItems
                  .map((a) => {
                    const qty = getItemCount(state, a.id);
                    const sm = COMBAT_STYLE_META[a.consumable?.ammo?.style];
                    return `<option value="${a.id}" ${selectedAmmoId === a.id ? 'selected' : ''}>${sm?.icon || ''} ${escapeHtml(a.name)} (+${a.consumable?.ammo?.attack || 0}攻) [庫存 ${qty}]</option>`;
                  })
                  .join('')}
              </select>
            </label>
            ${
              derivedStats.requiresAmmo && !derivedStats.ammoReady
                ? `<div class="text-danger small-text">⚠️ 目前穿戴${playerStyleMeta.name}武器，請裝備相容且有庫存的${derivedStats.combatStyle === 'ranged' ? '🏹 箭矢' : '🔮 符文'}才能出戰！</div>`
                : selectedAmmoDef
                  ? `<div class="small-text muted">加成：${escapeHtml(formatAmmoStats(selectedAmmoDef.consumable?.ammo))}</div>`
                  : ''
            }

            <label class="control-row">
              <span>🍲 裝備口糧：</span>
              <select data-bind="food-select">
                <option value="">（未裝備口糧）</option>
                ${foodItems
                  .map((f) => {
                    const qty = getItemCount(state, f.id);
                    return `<option value="${f.id}" ${selectedFoodId === f.id ? 'selected' : ''}>${escapeHtml(f.name)} (+${f.consumable.healAmount} HP) [庫存 ${qty}]</option>`;
                  })
                  .join('')}
              </select>
            </label>

            <label class="control-row">
              <span>🧪 戰鬥秘藥槽：${selectedPotDef ? `<strong>剩 ${selectedPotCharges} 次｜庫存 ${selectedPotStock} 瓶</strong>` : '<span class="muted">未裝備</span>'}</span>
              <select data-bind="potion-select">
                <option value="">（不使用秘藥）</option>
                ${combatPotions
                  .map((p) => {
                    const qty = getItemCount(state, p.id);
                    return `<option value="${p.id}" ${selectedPotId === p.id ? 'selected' : ''}>${escapeHtml(p.name)} [庫存 ${qty} 瓶]</option>`;
                  })
                  .join('')}
              </select>
            </label>
            ${
              selectedPotDef && (selectedPotDef.consumable?.potion?.scope === 'combat' || selectedPotDef.consumable?.potion?.scope === 'all')
                ? `<div class="small-text muted">藥效：${escapeHtml(formatPotionEffects(selectedPotDef.consumable.potion))}</div>`
                : ''
            }
            ${
              selectedPotId && selectedPotCharges === 0 && selectedPotStock === 0
                ? '<div class="text-warn small-text">⚠️ 目前裝備的秘藥已耗盡，請前往「秘藥鍊金」調製補給。</div>'
                : ''
            }

            <label class="control-row">
              <span>自動進食門檻：<strong>${autoEatPct}%</strong>（${autoEatHp} HP）</span>
              <input type="range" min="15" max="85" step="5" value="${autoEatPct}" data-bind="auto-eat-range" />
            </label>
            <label class="control-check">
              <input type="checkbox" ${state.settings.autoRetreatOnLowFood ? 'checked' : ''} data-bind="auto-retreat-check" />
              <span>口糧耗盡且低於安全線時自動撤退</span>
            </label>
            ${selectedFoodId && selectedFoodQty === 0 ? '<div class="text-warn small-text">⚠️ 目前裝備的口糧庫存為 0，請前往營地烹飪補給。</div>' : ''}
          </div>
        </div>

        ${monsterArenaHtml}
      </div>

      ${combatLayerTabsHtml}
      ${activeLayerContentHtml}

      <div class="card combat-log-card">
        <div class="card-title">戰鬥紀錄</div>
        <div class="combat-log-list">
          ${combatLogs.length === 0 ? '<div class="muted">尚無戰鬥紀錄。</div>' : combatLogs.map((l) => `<div class="log-line">${escapeHtml(l)}</div>`).join('')}
        </div>
      </div>
    `;
  }

  function renderInventoryView(snap) {
    const { state, gameData, derivedStats, uiState } = snap;
    const usedSlots = getUsedInventorySlots(state);
    const subTab = uiState.inventorySubTab || 'equipment';
    const tierFilter = uiState.inventoryTierFilter || 'all';
    const loadouts = ensureLoadouts(state);

    const subTabsHtml = `
      <div class="sub-tab-bar" role="tablist" aria-label="倉庫與裝備分頁">
        <button class="sub-tab-btn ${subTab === 'equipment' ? 'active' : ''}" data-action="switch-inv-subtab" data-subtab="equipment">
          🛡️ 裝備與配裝
        </button>
        <button class="sub-tab-btn ${subTab === 'bag' ? 'active' : ''}" data-action="switch-inv-subtab" data-subtab="bag">
          🎒 物品倉庫 <span class="sub-tab-count">${usedSlots}/${state.inventory.capacity}</span>
        </button>
      </div>
    `;

    let bodyHtml = '';

    if (subTab === 'equipment') {
      const equipSlotsHtml = Object.entries(SLOT_LABELS)
        .map(([slot, label]) => {
          const uid = state.player.equipped[slot];
          const inst = uid ? state.inventory.equipmentInstances[uid] : null;
          const itemDef = inst ? gameData.items[inst.itemId] : null;
          const candidates = groupBagEquipment(state, gameData, slot);
          const candCount = candidates.length;

          return `
            <div class="equip-slot-card equip-slot-clickable ${itemDef ? 'slot-filled' : ''}" data-action="open-equip-picker" data-slot="${slot}" role="button" tabindex="0" title="點擊更換${label}裝備">
              <div class="slot-head-row">
                <span class="slot-label">${label}</span>
                ${
                  candCount > 0
                    ? `<span class="badge badge-ok">🔄 可換 ${candCount}</span>`
                    : `<span class="muted small-text">點擊檢視</span>`
                }
              </div>
              ${
                itemDef
                  ? `
                    <div class="slot-item-name">${escapeHtml(itemDef.name)}</div>
                    <div class="small-text muted">${escapeHtml(formatEquipStats(itemDef.equipment))}</div>
                    <div class="slot-card-foot">
                      <span class="small-text slot-tap-hint">點此換裝</span>
                      <button class="btn btn-xxs btn-outline" data-action="unequip-slot" data-slot="${slot}">卸下</button>
                    </div>
                  `
                  : `
                    <div class="muted small-text">（空位）</div>
                    <div class="slot-card-foot">
                      <span class="small-text slot-tap-hint">${candCount > 0 ? '點此挑選裝備 →' : '倉庫尚無此部位裝備'}</span>
                    </div>
                  `
              }
            </div>
          `;
        })
        .join('');

      const loadoutsHtml = loadouts
        .map((l) => {
          const isAct = state.player.activeLoadoutId === l.id;
          const savedNames = Object.entries(SLOT_LABELS)
            .map(([slot, label]) => {
              const uid = l.equipped?.[slot];
              const inst = uid ? state.inventory.equipmentInstances[uid] : null;
              const itemId = inst?.itemId || l.itemIds?.[slot];
              if (!itemId) return null;
              const def = gameData.items[itemId];
              return def ? `${label}：${def.name}` : null;
            })
            .filter(Boolean);
          const foodName = l.foodItemId ? gameData.items[l.foodItemId]?.name : null;
          const potName = l.potionItemId ? gameData.items[l.potionItemId]?.name : null;
          const ammoName = l.ammoItemId ? gameData.items[l.ammoItemId]?.name : null;
          const hasAny = savedNames.length > 0 || Boolean(foodName) || Boolean(potName) || Boolean(ammoName);

          return `
            <div class="card loadout-card ${isAct ? 'card-active' : ''}">
              <div class="card-head">
                <div class="card-title">⚡ ${escapeHtml(l.name)}</div>
                <div class="badge-group">
                  ${isAct ? '<span class="badge badge-ok">使用中</span>' : ''}
                  <button class="btn btn-xxs btn-outline" data-action="rename-loadout" data-loadout-id="${escapeHtml(l.id)}" data-current-name="${escapeHtml(l.name)}" title="重新命名">✏️</button>
                </div>
              </div>
              <div class="loadout-summary small-text muted">
                ${
                  savedNames.length > 0
                    ? savedNames.map((s) => `<span class="tag">${escapeHtml(s)}</span>`).join('')
                    : '<span>尚未儲存裝備，穿好裝備後點「存目前」即可記錄。</span>'
                }
              </div>
              ${
                foodName || potName || ammoName
                  ? `<div class="small-text muted">補給：${[
                      foodName ? `🍲 ${escapeHtml(foodName)}` : '',
                      potName ? `🧪 ${escapeHtml(potName)}` : '',
                      ammoName ? `🏹 ${escapeHtml(ammoName)}` : '',
                    ]
                      .filter(Boolean)
                      .join(' ｜ ')}</div>`
                  : ''
              }
              <label class="control-check">
                <input type="checkbox" ${l.includeConsumables !== false ? 'checked' : ''} data-bind="loadout-consumables-check" data-loadout-id="${escapeHtml(l.id)}" />
                <span>切換時連帶套用口糧／秘藥／彈藥</span>
              </label>
              <div class="loadout-actions">
                <button class="btn btn-xs btn-primary" data-action="apply-loadout" data-loadout-id="${escapeHtml(l.id)}" ${hasAny ? '' : 'disabled'}>⚡ 套用</button>
                <button class="btn btn-xs btn-outline" data-action="save-loadout" data-loadout-id="${escapeHtml(l.id)}">💾 存目前</button>
                <button class="btn btn-xs btn-outline" data-action="clear-loadout" data-loadout-id="${escapeHtml(l.id)}" ${hasAny ? '' : 'disabled'}>清空</button>
              </div>
            </div>
          `;
        })
        .join('');

      bodyHtml = `
        <h3 class="section-title">穿戴裝備槽（點擊裝備欄直接換裝，不佔倉庫格）</h3>
        <div class="equip-grid">${equipSlotsHtml}</div>

        <h3 class="section-title">⚡ 自訂裝備配套（支援共用裝備，戰鬥頁也可一鍵快切）</h3>
        <div class="loadout-grid">${loadoutsHtml}</div>

        ${renderDetailedStatsPanel(state, derivedStats, gameData)}
      `;
    } else {
      const expandCost = getBagExpandCost(state.inventory.capacity);
      const canExpand = expandCost !== null && (state.progression.gold || 0) >= expandCost;
      const usedPct = Math.min(100, (usedSlots / Math.max(1, state.inventory.capacity)) * 100);

      const stackEntries = Object.entries(state.inventory.stackables)
        .filter(([, qty]) => qty > 0)
        .map(([itemId, qty]) => ({ type: 'stackable', itemId, qty, def: gameData.items[itemId] }))
        .filter((entry) => entry.def);

      const equipEntries = groupBagEquipment(state, gameData);

      const allItems = [...equipEntries, ...stackEntries].filter((entry) => {
        if (uiState.inventoryFilter !== 'all' && entry.def.category !== uiState.inventoryFilter) return false;
        if (tierFilter !== 'all' && String(entry.def.tier || 1) !== tierFilter) return false;
        return true;
      });

      const bagHtml =
        allItems.length === 0
          ? '<div class="muted">此篩選條件目前沒有物品。</div>'
          : allItems
              .map((entry) => {
                if (entry.type === 'equipment_group' || entry.type === 'equipment_unique') {
                  const slot = entry.def.equipment.slot;
                  const firstUid = entry.type === 'equipment_group' ? entry.uids[0] : entry.uid;
                  const wornUid = state.player.equipped[slot];
                  const wornInst = wornUid ? state.inventory.equipmentInstances[wornUid] : null;
                  const wornDef = wornInst ? gameData.items[wornInst.itemId] : null;
                  const diffs = computeEquipDiff(entry.def.equipment, wornDef?.equipment || null);
                  const diffHtml = !wornDef
                    ? `<div class="equip-diff-row"><span class="diff-chip diff-up">✨ 空槽直接提升</span></div>`
                    : diffs.length > 0
                      ? `<div class="equip-diff-row"><span class="small-text muted">對比身上：</span>${diffs
                          .map((d) => `<span class="diff-chip diff-${d.tone}">${escapeHtml(d.text)}</span>`)
                          .join('')}</div>`
                      : `<div class="equip-diff-row"><span class="small-text muted">與目前穿戴同屬性</span></div>`;

                  const sellButtons =
                    entry.type === 'equipment_group'
                      ? `
                        <button class="btn btn-xs btn-outline" data-action="sell-equip-batch" data-item-id="${escapeHtml(entry.itemId)}" data-qty="1">賣 1</button>
                        ${entry.qty > 1 ? `<button class="btn btn-xs btn-outline" data-action="sell-equip-batch" data-item-id="${escapeHtml(entry.itemId)}" data-qty="${entry.qty}">全賣 (${entry.qty})</button>` : ''}
                      `
                      : `<button class="btn btn-xs btn-outline" data-action="sell-equip" data-uid="${escapeHtml(entry.uid)}">售出</button>`;

                  return `
                    <div class="bag-item-card">
                      <div class="bag-item-head">
                        <strong>${escapeHtml(entry.def.name)}</strong>
                        <div class="badge-group">
                          ${entry.qty > 1 ? `<span class="badge badge-ok">×${entry.qty}</span>` : ''}
                          <span class="badge">${SLOT_LABELS[slot]}</span>
                        </div>
                      </div>
                      <div class="small-text muted">${escapeHtml(formatEquipStats(entry.def.equipment))}</div>
                      ${diffHtml}
                      <div class="small-text muted">第 ${entry.def.tier || 1} 層 ｜ 單價 ${entry.def.sellPrice} 金幣</div>
                      <div class="bag-actions">
                        <button class="btn btn-xs btn-primary" data-action="equip-item" data-uid="${escapeHtml(firstUid)}">穿戴</button>
                        ${sellButtons}
                      </div>
                    </div>
                  `;
                }

                const isFood = entry.def.category === 'consumable' && entry.def.subCategory === 'food';
                const isPotion = entry.def.category === 'consumable' && entry.def.subCategory === 'potion';
                const isAmmo =
                  entry.def.category === 'consumable' &&
                  (entry.def.subCategory === 'ammo' || entry.def.subCategory === 'rune');
                const isSelectedFood = state.player.foodSlot.itemId === entry.itemId;
                const isSelectedPotion = state.player.potionSlot?.itemId === entry.itemId;
                const isSelectedAmmo = state.player.ammoSlot?.itemId === entry.itemId;
                return `
                  <div class="bag-item-card">
                    <div class="bag-item-head">
                      <strong>${escapeHtml(entry.def.name)}</strong>
                      <span class="badge">×${entry.qty}</span>
                    </div>
                    <div class="small-text muted">
                      ${
                        isFood
                          ? `回復 +${entry.def.consumable.healAmount} HP ｜ `
                          : isPotion
                            ? `${escapeHtml(formatPotionEffects(entry.def.consumable.potion))} ｜ `
                            : isAmmo
                              ? `${escapeHtml(formatAmmoStats(entry.def.consumable.ammo))} ｜ `
                              : ''
                      }第 ${entry.def.tier || 1} 層 ｜ 單價 ${entry.def.sellPrice} 金幣
                    </div>
                    <div class="bag-actions">
                      ${
                        isFood
                          ? `<button class="btn btn-xs ${isSelectedFood ? 'btn-disabled' : 'btn-primary'}" data-action="set-food" data-item-id="${escapeHtml(entry.itemId)}" ${isSelectedFood ? 'disabled' : ''}>${isSelectedFood ? '已設為口糧' : '設為口糧'}</button>`
                          : ''
                      }
                      ${
                        isPotion
                          ? `<button class="btn btn-xs ${isSelectedPotion ? 'btn-disabled' : 'btn-primary'}" data-action="set-potion" data-item-id="${escapeHtml(entry.itemId)}" ${isSelectedPotion ? 'disabled' : ''}>${isSelectedPotion ? `已裝備秘藥（剩 ${state.player.potionSlot?.remainingCharges || 0} 次）` : '裝備秘藥'}</button>`
                          : ''
                      }
                      ${
                        isAmmo
                          ? `<button class="btn btn-xs ${isSelectedAmmo ? 'btn-disabled' : 'btn-primary'}" data-action="set-ammo" data-item-id="${escapeHtml(entry.itemId)}" ${isSelectedAmmo ? 'disabled' : ''}>${isSelectedAmmo ? '已裝備彈藥' : entry.def.subCategory === 'rune' ? '裝備符文' : '裝備箭矢'}</button>`
                          : ''
                      }
                      <button class="btn btn-xs btn-outline" data-action="sell-stackable" data-item-id="${escapeHtml(entry.itemId)}" data-qty="1">賣 1</button>
                      <button class="btn btn-xs btn-outline" data-action="sell-stackable" data-item-id="${escapeHtml(entry.itemId)}" data-qty="${entry.qty}">全賣</button>
                    </div>
                  </div>
                `;
              })
              .join('');

      bodyHtml = `
        <div class="card bag-manage-bar">
          <div class="bag-manage-info">
            <div class="mastery-pool-head">
              <strong>🎒 倉庫容量：${usedSlots} / ${state.inventory.capacity} 格</strong>
              <span class="small-text muted">上限 ${BAG_MAX_CAPACITY} 格｜同款無詞綴裝備自動合併只佔 1 格</span>
            </div>
            <div class="progress-track progress-sm">
              <div class="progress-fill ${usedPct >= 90 ? 'fill-hp' : 'fill-skill'}" style="width:${usedPct.toFixed(1)}%"></div>
            </div>
          </div>
          <div class="bag-manage-actions">
            ${
              expandCost !== null
                ? `<button class="btn btn-sm ${canExpand ? 'btn-primary' : 'btn-outline'}" data-action="expand-bag" ${canExpand ? '' : 'disabled'}>➕ 擴充 +${BAG_EXPAND_STEP} 格（🪙 ${expandCost.toLocaleString()}）</button>`
                : `<span class="badge badge-ok">已達最大容量</span>`
            }
            <button class="btn btn-sm btn-outline" data-action="sell-dup-equip" title="自動售出未綁定套組的多餘重複裝備（未穿戴者至少留 1 件）">🧹 一鍵清重複裝</button>
          </div>
        </div>

        <div class="inv-filter-bar">
          <div class="filter-pills">
            ${Object.entries(CATEGORY_LABELS)
              .map(
                ([key, label]) =>
                  `<button class="btn btn-xs ${uiState.inventoryFilter === key ? 'btn-primary' : 'btn-outline'}" data-action="filter-inv" data-filter="${key}">${label}</button>`
              )
              .join('')}
          </div>
          <div class="filter-pills">
            ${[
              ['all', '全層界'],
              ['1', '第 1 層'],
              ['2', '第 2 層'],
              ['3', '第 3 層'],
            ]
              .map(
                ([key, label]) =>
                  `<button class="btn btn-xs ${tierFilter === key ? 'btn-primary' : 'btn-outline'}" data-action="filter-inv-tier" data-tier="${key}">${label}</button>`
              )
              .join('')}
          </div>
        </div>

        <div class="bag-grid">${bagHtml}</div>
      `;
    }

    return `
      <section class="panel-header">
        <div>
          <h2>🎒 倉庫與裝備</h2>
          <p class="muted">點擊裝備欄即可直接換裝；可建立 3 套自訂配裝並用金幣擴充倉庫上限。</p>
        </div>
        <div class="derived-summary">
          <span>倉庫空間 <strong>${usedSlots} / ${state.inventory.capacity}</strong></span>
        </div>
      </section>

      ${subTabsHtml}
      ${bodyHtml}
    `;
  }

  function computeMainSignature(snap) {
    const { state, uiState, derivedStats, combatLogs } = snap;
    const tab = uiState.activeTab;

    if (LIFE_SKILLS.includes(tab)) {
      const sk = state.skills[tab];
      return JSON.stringify([
        tab,
        uiState.skillLayerTabs?.[tab] || '',
        sk.level,
        sk.xp,
        sk.masteryPoolXp,
        sk.mastery,
        state.activeAction.type,
        state.activeAction.recipeId,
        state.actionQueue,
        state.player.potionSlot,
        derivedStats.skillSpeedBonus,
        state.progression.unlockedLayers,
        state.inventory.stackables,
        Object.keys(state.inventory.equipmentInstances).length,
      ]);
    }

    if (tab === 'queue') {
      return JSON.stringify([
        tab,
        uiState.queueViewTarget,
        queueDraft,
        state.actionQueue,
        state.golem,
        state.activeAction.type,
        state.activeAction.recipeId,
        state.player.potionSlot,
        derivedStats.skillSpeedBonus,
        state.progression.unlockedLayers,
        LIFE_SKILLS.map((id) => state.skills[id].level),
        state.inventory.stackables,
        Object.keys(state.inventory.equipmentInstances).length,
      ]);
    }

    if (tab === 'golem') {
      return JSON.stringify([
        tab,
        state.golem,
        state.progression.gold,
        state.progression.unlockedLayers,
        state.inventory.stackables,
      ]);
    }

    if (tab === 'combat') {
      const cs = state.activeAction.combatState;
      const needsRestBtn = state.activeAction.type !== 'combat' && state.player.hp < derivedStats.maxHp;
      return JSON.stringify([
        tab,
        uiState.combatLayerTab || '',
        state.skills.combat.level,
        state.skills.combat.xp,
        state.activeAction.type,
        state.activeAction.monsterId,
        Boolean(cs?.inRespawn),
        needsRestBtn,
        derivedStats.combatStyle,
        derivedStats.activeAmmoId,
        derivedStats.attack,
        derivedStats.defense,
        derivedStats.maxHp,
        derivedStats.attackSpeedMs,
        derivedStats.accuracy,
        derivedStats.evasion,
        derivedStats.critChance,
        derivedStats.skillSpeedBonus,
        derivedStats.hazardResist,
        state.player.foodSlot,
        state.player.potionSlot,
        state.player.ammoSlot,
        state.player.activeLoadoutId,
        state.player.loadouts,
        state.settings.autoRetreatOnLowFood,
        state.progression.defeatedBosses,
        state.progression.unlockedLayers,
        state.inventory.stackables,
        combatLogs.slice(0, 5).join('\n'),
      ]);
    }

    return JSON.stringify([
      tab,
      uiState.inventorySubTab,
      uiState.inventoryFilter,
      uiState.inventoryTierFilter,
      state.progression.gold,
      state.inventory.capacity,
      state.player.equipped,
      state.player.foodSlot,
      state.player.potionSlot,
      state.player.ammoSlot,
      state.player.activeLoadoutId,
      state.player.loadouts,
      state.inventory.stackables,
      Object.keys(state.inventory.equipmentInstances),
      derivedStats.combatStyle,
      derivedStats.attack,
      derivedStats.defense,
      derivedStats.maxHp,
      derivedStats.accuracy,
      derivedStats.evasion,
      derivedStats.critChance,
      derivedStats.skillSpeedBonus,
      derivedStats.hazardResist,
    ]);
  }

  function renderMainView(snap) {
    const activeEl = document.activeElement;
    const isInteractingWithInput =
      !forceMainRender &&
      activeEl &&
      mainViewEl.contains(activeEl) &&
      (activeEl.tagName === 'SELECT' || (activeEl.tagName === 'INPUT' && activeEl.type !== 'checkbox'));
    if (isInteractingWithInput) return;

    const sig = computeMainSignature(snap);
    if (!forceMainRender && sig === lastMainSig) return;
    lastMainSig = sig;
    forceMainRender = false;

    const tab = snap.uiState.activeTab;
    if (LIFE_SKILLS.includes(tab)) {
      mainViewEl.innerHTML = renderSkillView(snap, tab);
    } else if (tab === 'queue') {
      mainViewEl.innerHTML = renderQueueView(snap);
    } else if (tab === 'golem') {
      mainViewEl.innerHTML = renderGolemView(snap);
    } else if (tab === 'combat') {
      mainViewEl.innerHTML = renderCombatView(snap);
    } else {
      mainViewEl.innerHTML = renderInventoryView(snap);
    }
  }

  function renderModals(snap) {
    const { state, uiState, offlineSummary, gameData } = snap;
    const pickerSlot = uiState.equipPickerSlot;
    const masterySkillId = uiState.masteryModalSkillId;
    const masterySkill = masterySkillId ? state.skills[masterySkillId] : null;
    const sig = [
      uiState.showOfflineModal,
      uiState.showSaveModal,
      pickerSlot || '',
      pickerSlot ? state.player.equipped[pickerSlot] || '' : '',
      pickerSlot ? Object.keys(state.inventory.equipmentInstances).length : 0,
      masterySkillId || '',
      uiState.masterySafeLock,
      masterySkill ? Math.floor(masterySkill.masteryPoolXp || 0) : 0,
      masterySkill ? JSON.stringify(masterySkill.mastery) : '',
      offlineSummary?.effectiveMs || 0,
      offlineSummary?.queueSteps?.length || 0,
    ].join('|');
    if (sig === lastModalSig) return;
    lastModalSig = sig;

    if (uiState.showOfflineModal && offlineSummary) {
      const gainedList = Object.entries(offlineSummary.gainedItems || {})
        .map(([id, qty]) => `<li>${escapeHtml(gameData.items[id]?.name || id)} ×${qty.toLocaleString()}</li>`)
        .join('');
      const lostList = Object.entries(offlineSummary.lostItems || {})
        .map(([id, qty]) => `<li>${escapeHtml(gameData.items[id]?.name || id)} ×${qty.toLocaleString()}</li>`)
        .join('');
      const consumedList = Object.entries(offlineSummary.consumedItems || {})
        .map(([id, qty]) => `<li>${escapeHtml(gameData.items[id]?.name || id)} ×${qty.toLocaleString()}</li>`)
        .join('');

      const queueStepsHtml =
        offlineSummary.usedQueue && offlineSummary.queueSteps?.length > 0
          ? `
            <div class="modal-list-block">
              <strong>📋 動作佇列執行明細</strong>
              <ul class="offline-queue-list">
                ${offlineSummary.queueSteps
                  .map((step) => {
                    const icon = SKILL_META[step.skillId]?.icon || '•';
                    const statusTxt =
                      step.status === 'completed'
                        ? '已達標'
                        : step.status === 'in_progress'
                          ? '進行中'
                          : `略過：${SKIP_REASON_LABELS[step.reason] || step.reason || '無法執行'}`;
                    const runsTxt = step.runs > 1 ? `（共 ${step.runs} 輪）` : '';
                    return `<li>${icon} ${escapeHtml(step.recipeName)}：完成 <strong>${step.completions.toLocaleString()}</strong> 次${runsTxt}（+${step.xpGained.toLocaleString()} XP）<span class="muted">［${escapeHtml(statusTxt)}］</span></li>`;
                  })
                  .join('')}
              </ul>
            </div>
          `
          : '';

      let alertHtml = '';
      if (offlineSummary.clockRollback) {
        alertHtml = `<div class="modal-alert alert-warn">⚠️ 偵測到系統時間回撥，本次離線結算時間已歸零且未倒扣任何進度。</div>`;
      } else if (offlineSummary.retreated) {
        const reasonText =
          offlineSummary.retreatReason === 'lethal_hit_risk'
            ? '怪物單擊最高傷害高於自動進食安全線，為避免離線暴斃已自動撤退。'
            : offlineSummary.retreatReason === 'ammo_exhausted'
              ? '離線期間箭矢／符文已耗盡，已於安全擊殺數後自動撤退回營地。'
              : offlineSummary.retreatReason === 'potion_exhausted'
                ? '離線期間戰鬥秘藥耗盡，為避免失去環境抗性或屬性加成已安全撤退回營地。'
                : offlineSummary.retreatReason === 'low_food'
                  ? '離線期間口糧耗盡，已於安全擊殺數後自動撤退回營地。'
                  : '戰鬥風險過高，已自動撤退回營地。';
        alertHtml = `<div class="modal-alert alert-warn">🛡️ ${reasonText}</div>`;
      } else if (offlineSummary.stoppedReason === 'queue_finished') {
        alertHtml = `<div class="modal-alert alert-ok">✅ 離線期間動作佇列已全部完成！</div>`;
      } else if (offlineSummary.stoppedReason === 'queue_blocked') {
        alertHtml = `<div class="modal-alert alert-warn">⚠️ 離線期間佇列中所有剩餘項目皆因原料不足、滿倉或等級不足而停止。</div>`;
      }

      const gs = offlineSummary.golemSummary;
      const golemOfflineHtml =
        gs && gs.active
          ? `
            <div class="modal-list-block golem-offline-block">
              <strong>🤖 魔偶工匠離線並行結算${gs.actionName ? `（${escapeHtml(gs.actionName)}）` : ''}</strong>
              <div class="small-text">
                完成 <strong>${gs.completions.toLocaleString()}</strong> 次 ｜ 經驗 <strong>+${gs.xpGained.toLocaleString()} XP</strong>${gs.levelsGained > 0 ? `（升級 +${gs.levelsGained}！）` : ''}
              </div>
              ${
                Object.keys(gs.gainedItems || {}).length > 0
                  ? `<ul>${Object.entries(gs.gainedItems)
                      .map(([id, qty]) => `<li>${escapeHtml(gameData.items[id]?.name || id)} ×${qty.toLocaleString()}</li>`)
                      .join('')}</ul>`
                  : ''
              }
            </div>
          `
          : '';

      const bossName = offlineSummary.bossDefeatedId
        ? gameData.monsters[offlineSummary.bossDefeatedId]?.name || offlineSummary.bossDefeatedId
        : '苔甲巨蟹';
      const unlockedLayerNames = (offlineSummary.unlockedLayers || [])
        .map((lid) => gameData.layers[lid]?.name || lid)
        .join('、');

      modalRootEl.innerHTML = `
        <div class="modal-backdrop">
          <div class="modal-card">
            <h3>⏳ 離線回歸結算</h3>
            <p class="muted">
              離線時長：<strong>${formatDurationMs(offlineSummary.effectiveMs)}</strong>
              ${offlineSummary.capped ? '（已達 24 小時離線上限）' : ''}
              ${offlineSummary.actionName ? ` ｜ 動作：${escapeHtml(offlineSummary.actionName)}` : ''}
            </p>
            ${alertHtml}
            <div class="offline-stats">
              <div>完成次數／擊殺：<strong>${offlineSummary.completions.toLocaleString()}</strong></div>
              <div>獲得經驗：<strong>+${offlineSummary.xpGained.toLocaleString()} XP</strong>${offlineSummary.levelsGained > 0 ? `（升級 +${offlineSummary.levelsGained}！）` : ''}</div>
              ${offlineSummary.goldGained > 0 ? `<div>獲得金幣：<strong>+${offlineSummary.goldGained.toLocaleString()}</strong></div>` : ''}
            </div>
            ${queueStepsHtml}
            ${golemOfflineHtml}
            ${offlineSummary.bossFirstDefeated ? `<div class="modal-alert alert-ok">🎉 離線期間首次擊敗守門首領「${escapeHtml(bossName)}」！</div>` : ''}
            ${unlockedLayerNames ? `<div class="modal-alert alert-ok">🔓 已解鎖層界「${escapeHtml(unlockedLayerNames)}」！</div>` : ''}
            ${gainedList ? `<div class="modal-list-block"><strong>獲得物品</strong><ul>${gainedList}</ul></div>` : ''}
            ${consumedList ? `<div class="modal-list-block"><strong>消耗物品</strong><ul>${consumedList}</ul></div>` : ''}
            ${lostList ? `<div class="modal-list-block"><strong>🎒 倉庫已滿未能拾取</strong><ul>${lostList}</ul></div>` : ''}
            <div class="modal-actions">
              <button class="btn btn-primary" data-action="close-offline-modal">領取並繼續探勘</button>
            </div>
          </div>
        </div>
      `;
      return;
    }

    if (uiState.showSaveModal) {
      const b64 = store.exportBase64();
      modalRootEl.innerHTML = `
        <div class="modal-backdrop">
          <div class="modal-card">
            <h3>💾 存檔管理（Base64）</h3>
            <p class="muted small-text">遊戲每 15 秒會自動寫入瀏覽器 localStorage。你也可複製以下 Base64 字串備份或跨裝置匯入。</p>
            <label class="modal-field">
              <span>匯出存檔字串</span>
              <textarea id="export-b64" rows="4" readonly>${escapeHtml(b64)}</textarea>
            </label>
            <div class="modal-actions-inline">
              <button class="btn btn-primary btn-sm" data-action="copy-b64">複製存檔字串</button>
            </div>
            <label class="modal-field">
              <span>匯入 Base64 存檔</span>
              <textarea id="import-b64" rows="4" placeholder="貼上 Base64 存檔字串..."></textarea>
            </label>
            <div id="import-error" class="text-danger small-text"></div>
            <div class="modal-actions">
              <button class="btn btn-danger btn-outline" data-action="reset-game">重置存檔</button>
              <div style="flex:1"></div>
              <button class="btn btn-outline" data-action="close-save-modal">取消</button>
              <button class="btn btn-primary" data-action="import-b64">匯入存檔</button>
            </div>
          </div>
        </div>
      `;
      return;
    }

    if (pickerSlot && SLOT_LABELS[pickerSlot]) {
      const slotLabel = SLOT_LABELS[pickerSlot];
      const wornUid = state.player.equipped[pickerSlot];
      const wornInst = wornUid ? state.inventory.equipmentInstances[wornUid] : null;
      const wornDef = wornInst ? gameData.items[wornInst.itemId] : null;
      const candidates = groupBagEquipment(state, gameData, pickerSlot);

      const currentHtml = wornDef
        ? `
          <div class="picker-current-box">
            <div class="bag-item-head">
              <strong>目前穿戴：${escapeHtml(wornDef.name)}</strong>
              <button class="btn btn-xs btn-outline" data-action="unequip-slot" data-slot="${pickerSlot}">卸下裝備</button>
            </div>
            <div class="small-text muted">${escapeHtml(formatEquipStats(wornDef.equipment))}</div>
          </div>
        `
        : `<div class="picker-current-box muted small-text">目前【${slotLabel}】為空槽，點選下方裝備即可直接穿戴。</div>`;

      const listHtml =
        candidates.length === 0
          ? `<div class="muted small-text">倉庫中目前沒有其他「${slotLabel}」裝備，可前往精煉鍛造製作或深淵探索取得。</div>`
          : candidates
              .map((entry) => {
                const firstUid = entry.type === 'equipment_group' ? entry.uids[0] : entry.uid;
                const diffs = computeEquipDiff(entry.def.equipment, wornDef?.equipment || null);
                const diffHtml = !wornDef
                  ? `<div class="equip-diff-row"><span class="diff-chip diff-up">✨ 空槽直接提升</span></div>`
                  : diffs.length > 0
                    ? `<div class="equip-diff-row">${diffs
                        .map((d) => `<span class="diff-chip diff-${d.tone}">${escapeHtml(d.text)}</span>`)
                        .join('')}</div>`
                    : `<div class="equip-diff-row"><span class="small-text muted">與目前穿戴同屬性</span></div>`;

                return `
                  <div class="picker-item-row">
                    <div class="picker-item-main">
                      <div class="bag-item-head">
                        <strong>${escapeHtml(entry.def.name)}</strong>
                        <div class="badge-group">
                          <span class="badge">第 ${entry.def.tier || 1} 層</span>
                          ${entry.qty > 1 ? `<span class="badge badge-ok">×${entry.qty}</span>` : ''}
                        </div>
                      </div>
                      <div class="small-text muted">${escapeHtml(formatEquipStats(entry.def.equipment))}</div>
                      ${diffHtml}
                    </div>
                    <div class="picker-item-btns">
                      <button class="btn btn-xs btn-primary" data-action="equip-from-picker" data-uid="${escapeHtml(firstUid)}">${wornDef ? '替換穿戴' : '穿戴'}</button>
                      ${
                        entry.type === 'equipment_group'
                          ? `<button class="btn btn-xs btn-outline" data-action="sell-equip-batch" data-item-id="${escapeHtml(entry.itemId)}" data-qty="1">賣 1</button>`
                          : `<button class="btn btn-xs btn-outline" data-action="sell-equip" data-uid="${escapeHtml(entry.uid)}">售出</button>`
                      }
                    </div>
                  </div>
                `;
              })
              .join('');

      modalRootEl.innerHTML = `
        <div class="modal-backdrop" data-action="close-equip-picker" data-backdrop-only="1">
          <div class="modal-card picker-modal-card">
            <div class="card-head">
              <h3>🛡️ 更換【${slotLabel}】裝備</h3>
              <button class="btn btn-xs btn-outline" data-action="close-equip-picker">✕</button>
            </div>
            ${currentHtml}
            <div class="picker-list">${listHtml}</div>
          </div>
        </div>
      `;
      return;
    }

    if (masterySkillId && masterySkill && SKILL_META[masterySkillId]) {
      const meta = SKILL_META[masterySkillId];
      const poolBonuses = getMasteryPoolBonuses(state, masterySkillId, gameData);
      const poolAvailable = Math.floor(masterySkill.masteryPoolXp || 0);
      const poolPct = Math.min(100, Number((poolBonuses.ratio * 100).toFixed(1)));
      const safeLock = uiState.masterySafeLock !== false;
      const recipes = getRecipesForSkill(gameData, masterySkillId);

      const milestonesHtml = MASTERY_POOL_MILESTONES.map((ms) => {
        const lit = poolBonuses.ratio >= ms.threshold;
        return `<span class="milestone-chip ${lit ? 'milestone-active' : ''}" title="${escapeHtml(ms.desc)}">${lit ? '✓ ' : ''}${ms.label}</span>`;
      }).join('');

      const safeSummaryHtml = poolBonuses.activeMilestone
        ? safeLock
          ? `<div class="mastery-safe-banner safe-on">🛡️ 安全線保護開啟：不跌破 <strong>${poolBonuses.activeMilestone.label}</strong> 里程碑可花費 <strong>${poolBonuses.safeSpendableXp.toLocaleString()} XP</strong>（底線 ${poolBonuses.safeFloorXp.toLocaleString()} XP）</div>`
          : `<div class="mastery-safe-banner safe-off">⚠️ 安全線保護已解除：總共可用 <strong>${poolAvailable.toLocaleString()} XP</strong>（跌破 <strong>${poolBonuses.activeMilestone.label}</strong> 里程碑前會再次詢問確認）</div>`
        : `<div class="mastery-safe-banner safe-neutral">目前尚未達成 10% 里程碑，總共可用 <strong>${poolAvailable.toLocaleString()} XP</strong>。</div>`;

      const buildSpendBtn = (recipe, mastery, step) => {
        const info = calcMasteryLevelUpCost(mastery, step);
        if (info.levelsToGain <= 0) return '';
        const labelLv = info.levelsToGain === 1 ? '+1 級' : `+${info.levelsToGain} 級`;
        const canAffordTotal = poolAvailable >= info.costXp;
        const willDrop = Boolean(
          poolBonuses.activeMilestone && poolAvailable - info.costXp < poolBonuses.safeFloorXp
        );

        if (!canAffordTotal) {
          return `<button class="btn btn-xs btn-outline" disabled title="公共池餘額不足（需要 ${info.costXp.toLocaleString()} XP）">${labelLv} (${info.costXp.toLocaleString()})</button>`;
        }
        if (willDrop && safeLock) {
          return `<button class="btn btn-xs btn-outline" disabled title="會跌破 ${poolBonuses.activeMilestone.label} 里程碑；取消勾選上方安全線保護才可花費">🔒 ${labelLv} (${info.costXp.toLocaleString()})</button>`;
        }
        if (willDrop && !safeLock) {
          return `<button class="btn btn-xs btn-warn" data-action="spend-mastery" data-skill-id="${masterySkillId}" data-recipe-id="${recipe.id}" data-recipe-name="${escapeHtml(recipe.name)}" data-levels="${info.levelsToGain}" data-cost-xp="${info.costXp}" data-warn-drop="${poolBonuses.activeMilestone.label}" title="注意：此操作會跌破 ${poolBonuses.activeMilestone.label} 里程碑">⚠️ ${labelLv} (${info.costXp.toLocaleString()})</button>`;
        }
        return `<button class="btn btn-xs btn-primary" data-action="spend-mastery" data-skill-id="${masterySkillId}" data-recipe-id="${recipe.id}" data-levels="${info.levelsToGain}">${labelLv} (${info.costXp.toLocaleString()})</button>`;
      };

      const rowsHtml = recipes
        .map((recipe) => {
          const mastery = masterySkill.mastery[recipe.id] || { level: 1, xp: 0 };
          const mNext = masteryXpForNextLevel(mastery.level);
          const mPct = Math.min(100, (mastery.xp / mNext) * 100);
          const layerTag = recipe.layerId === 'layer_2' ? '<span class="badge layer-tag">第 2 層</span>' : '';
          return `
            <div class="picker-item-row mastery-modal-row">
              <div class="picker-item-main">
                <div class="bag-item-head">
                  <strong>${escapeHtml(recipe.name)}</strong>
                  <div class="badge-group">
                    ${layerTag}
                    <span class="badge ${mastery.level >= 99 ? 'badge-ok' : ''}">熟練 Lv.${mastery.level}</span>
                  </div>
                </div>
                <div class="small-text muted">熟練度 ${mastery.xp.toLocaleString()} / ${mNext.toLocaleString()}</div>
                <div class="progress-track progress-xs">
                  <div class="progress-fill fill-mastery" style="width:${mPct.toFixed(1)}%"></div>
                </div>
              </div>
              <div class="picker-item-btns">
                ${
                  mastery.level >= 99
                    ? '<span class="badge badge-ok">已滿級</span>'
                    : `${buildSpendBtn(recipe, mastery, 1)}${buildSpendBtn(recipe, mastery, 5)}`
                }
              </div>
            </div>
          `;
        })
        .join('');

      modalRootEl.innerHTML = `
        <div class="modal-backdrop" data-action="close-mastery-modal" data-backdrop-only="1">
          <div class="modal-card picker-modal-card mastery-modal-card">
            <div class="card-head">
              <h3>✨ ${meta.icon} ${meta.name} — 分配熟練公共池</h3>
              <button class="btn btn-xs btn-outline" data-action="close-mastery-modal">✕</button>
            </div>
            <div class="mastery-modal-pool-box">
              <div class="mastery-pool-head">
                <strong>公共池餘額：${poolAvailable.toLocaleString()} / ${poolBonuses.cap.toLocaleString()} XP</strong>
                <span class="badge badge-ok">${poolPct}%</span>
              </div>
              <div class="progress-track progress-sm">
                <div class="progress-fill fill-mastery" style="width:${poolPct.toFixed(1)}%"></div>
              </div>
              <div class="milestone-chips">${milestonesHtml}</div>
              ${safeSummaryHtml}
              <label class="control-check">
                <input type="checkbox" ${safeLock ? 'checked' : ''} data-bind="mastery-safe-lock" />
                <span>🛡️ 鎖定里程碑保護線（防止誤花導致跌破已解鎖加成）</span>
              </label>
            </div>
            <div class="picker-list">${rowsHtml}</div>
          </div>
        </div>
      `;
      return;
    }

    modalRootEl.innerHTML = '';
  }

  function renderToasts(snap) {
    const visible = snap.notifications.filter((n) => Date.now() - (n.time || 0) < 6000).slice(0, 3);
    const sig = visible.map((n) => n.id).join('|');
    if (sig === lastToastSig) return;
    lastToastSig = sig;

    toastBarEl.innerHTML = visible
      .map((n) => `<div class="toast toast-${n.tone}">${escapeHtml(n.text)}</div>`)
      .join('');
  }

  function renderUpdateBanner(snap) {
    const upd = snap.uiState.availableUpdate;
    const sig = upd && !upd.dismissed ? `${upd.version}|${upd.notes || ''}` : '';
    if (sig === lastUpdateSig) return;
    lastUpdateSig = sig;

    if (!sig) {
      updateBannerEl.innerHTML = '';
      return;
    }

    updateBannerEl.innerHTML = `
      <div class="update-banner-text">
        <strong>🎉 發現新版本 V${escapeHtml(upd.version)}</strong>
        <span class="small-text">（目前 V${APP_VERSION}${upd.notes ? `｜${escapeHtml(upd.notes)}` : ''}）</span>
      </div>
      <div class="update-banner-actions">
        <button class="btn btn-xs btn-primary" data-action="apply-app-update" data-version="${escapeHtml(upd.version)}">💾 存檔並立即更新</button>
        <button class="btn btn-xs btn-outline" data-action="dismiss-update-banner">稍後</button>
      </div>
    `;
  }

  const unsubscribe = store.subscribe((snap) => {
    renderUpdateBanner(snap);
    renderTopBar(snap);
    renderSidebar(snap);
    renderMainView(snap);
    renderToasts(snap);
    renderModals(snap);
    patchLiveElements(snap);
  });

  const unsubscribeFx = store.subscribeEffects((eff) => {
    handleVisualEffect(eff);
  });

  return () => {
    unsubscribe();
    unsubscribeFx();
  };
}
