import {
  getUsedInventorySlots,
  getEquippedUidSet,
  getItemCount,
  getRecipeActionTimeMs,
  hasRecipeInputs,
  canFitRecipeOutputs,
  xpForNextLevel,
  masteryXpForNextLevel,
} from '../engine/actionRunner.js';
import {
  calcHitDamage,
  calcMitigatedDamage,
  calcEffectiveHitChance,
  RESIST_TYPES,
} from '../engine/formulas.js';
import {
  SKILL_META,
  SLOT_LABELS,
  CATEGORY_LABELS,
  RESIST_META,
  DAMAGE_TYPE_META,
  formatDurationMs,
  formatSeconds,
  formatPct,
  formatEquipStats,
  escapeHtml,
} from './formatters.js';

const LIFE_SKILLS = ['mining', 'foraging', 'smithing', 'cooking'];

/**
 * 渲染角色詳細屬性面板（攻擊、命中、暴擊、防禦減傷、迴避、四系屬性抵抗）
 */
function renderDetailedStatsPanel(state, derivedStats, gameData) {
  const b = derivedStats.breakdown;
  const autoEatPct = state.player.foodSlot?.autoEatThreshold ?? 0.4;
  const autoEatHp = Math.floor(derivedStats.maxHp * autoEatPct);
  const layer2HeatReq = gameData.layers?.layer_2?.hazard?.requirement ?? 25;

  const resistRowsHtml = RESIST_TYPES.map((type) => {
    const meta = RESIST_META[type];
    const val = derivedStats.hazardResist[type] || 0;
    const dmgReduce = Math.min(75, val);
    const barTarget = type === 'heat' ? layer2HeatReq : 50;
    const barPct = Math.min(100, (val / barTarget) * 100);
    const extraLabel =
      type === 'heat'
        ? `第2層門檻 ${val}/${layer2HeatReq}`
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

  return `
    <section class="card detailed-stats-panel">
      <div class="card-head">
        <div class="card-title">📊 角色詳細戰鬥面板</div>
        <span class="muted small-text">即時推導（基礎等級 ＋ 裝備加成）</span>
      </div>
      <div class="stats-columns">
        <div class="stats-col">
          <div class="stats-col-title">進攻屬性</div>
          <div class="stat-row">
            <span>攻擊力</span>
            <strong>${derivedStats.attack} <span class="muted small-text">(${b.baseAttack} + ${b.gearAttack})</span></strong>
          </div>
          <div class="stat-row">
            <span>攻擊速度</span>
            <strong>${formatSeconds(derivedStats.attackSpeedMs)}</strong>
          </div>
          <div class="stat-row">
            <span>命中率</span>
            <strong>${formatPct(derivedStats.accuracy)} <span class="muted small-text">(${formatPct(b.baseAccuracy)} ${formatPct(b.gearAccuracy, true)})</span></strong>
          </div>
          <div class="stat-row">
            <span>暴擊率 ／ 倍率</span>
            <strong>${formatPct(derivedStats.critChance)} ／ ${derivedStats.critMultiplier}×</strong>
          </div>
        </div>

        <div class="stats-col">
          <div class="stats-col-title">防禦與生存</div>
          <div class="stat-row">
            <span>最大生命</span>
            <strong>${derivedStats.maxHp} <span class="muted small-text">(${b.baseMaxHp} + ${b.gearMaxHp})</span></strong>
          </div>
          <div class="stat-row">
            <span>防禦力</span>
            <strong>${derivedStats.defense} <span class="muted small-text">(${b.baseDefense} + ${b.gearDefense})</span></strong>
          </div>
          <div class="stat-row">
            <span>防禦格擋減傷</span>
            <strong>-${derivedStats.defenseMitigation} <span class="muted small-text">/ 次</span></strong>
          </div>
          <div class="stat-row">
            <span>迴避率</span>
            <strong>${formatPct(derivedStats.evasion)} <span class="muted small-text">(${formatPct(b.baseEvasion)} ${formatPct(b.gearEvasion, true)})</span></strong>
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
      <header id="top-bar" class="top-bar"></header>
      <div class="app-body">
        <aside id="sidebar" class="sidebar"></aside>
        <main id="main-view" class="main-view"></main>
      </div>
      <div id="toast-bar" class="toast-bar"></div>
      <div id="modal-root"></div>
    </div>
  `;

  const topBarEl = rootEl.querySelector('#top-bar');
  const sidebarEl = rootEl.querySelector('#sidebar');
  const mainViewEl = rootEl.querySelector('#main-view');
  const toastBarEl = rootEl.querySelector('#toast-bar');
  const modalRootEl = rootEl.querySelector('#modal-root');

  let lastTopSig = '';
  let lastSidebarSig = '';
  let lastMainSig = '';
  let lastToastSig = '';
  let lastModalSig = '';

  rootEl.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-action]');
    if (!btn) return;
    const action = btn.dataset.action;

    if (action === 'switch-tab') {
      store.setTab(btn.dataset.tab);
    } else if (action === 'start-recipe') {
      store.startSkill(btn.dataset.skillId, btn.dataset.recipeId);
    } else if (action === 'stop-action') {
      store.stopAction();
    } else if (action === 'start-combat') {
      store.startCombat(btn.dataset.monsterId);
    } else if (action === 'rest-camp') {
      store.restAtCamp();
    } else if (action === 'equip-item') {
      store.equip(btn.dataset.uid);
    } else if (action === 'unequip-slot') {
      store.unequip(btn.dataset.slot);
    } else if (action === 'sell-stackable') {
      store.sell({ itemId: btn.dataset.itemId, qty: Number(btn.dataset.qty || 1) });
    } else if (action === 'sell-equip') {
      store.sell({ uid: btn.dataset.uid });
    } else if (action === 'set-food') {
      store.setFoodSlot(btn.dataset.itemId);
    } else if (action === 'filter-inv') {
      store.setInventoryFilter(btn.dataset.filter);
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
      store.setFoodSlot(target.value || null);
    } else if (target.matches('[data-bind="auto-eat-range"]')) {
      store.setAutoEatThreshold(Number(target.value) / 100);
    } else if (target.matches('[data-bind="auto-retreat-check"]')) {
      store.toggleAutoRetreat(target.checked);
    }
  });

  function computeLiveMetrics(snap) {
    const { state, gameData, derivedStats } = snap;
    const hpCur = Math.floor(state.player.hp);
    const hpMax = derivedStats.maxHp;
    const hpPct = Math.min(100, Math.max(0, (state.player.hp / hpMax) * 100));

    let activityTitle = '營地待機中';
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
        const dur = getRecipeActionTimeMs(state, recipe);
        activityTitle = `${SKILL_META[recipe.skillId].icon} ${recipe.name}`;
        activityPct = Math.min(100, (state.activeAction.progressMs / dur) * 100);
        recipePct = activityPct;
        isBusy = true;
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
      }
    }

    return {
      hpCur,
      hpMax,
      hpPct,
      activityTitle,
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
    setText('[data-live="top-hp-text"]', `❤️ ${m.hpCur} / ${m.hpMax}`);
    setWidth('[data-live="top-hp-fill"]', m.hpPct);

    if (snap.state.activeAction.type === 'skill' && snap.state.activeAction.recipeId) {
      setWidth(`[data-live="recipe-progress-${snap.state.activeAction.recipeId}"]`, m.recipePct);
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
    const { state } = snap;
    const usedSlots = getUsedInventorySlots(state);
    const m = computeLiveMetrics(snap);
    const inRespawn = Boolean(state.activeAction.combatState?.inRespawn);
    const sig = [
      state.activeAction.type,
      state.activeAction.recipeId,
      state.activeAction.monsterId,
      inRespawn,
      state.progression.gold,
      usedSlots,
      state.inventory.capacity,
      m.hpMax,
    ].join('|');

    if (sig === lastTopSig) return;
    lastTopSig = sig;

    topBarEl.innerHTML = `
      <div class="brand">
        <span class="brand-title">層界拾荒錄</span>
        <span class="brand-tag">Stratum Idle V0.1</span>
      </div>

      <div class="top-activity">
        <div class="top-activity-row">
          <span class="activity-label">${escapeHtml(m.activityTitle)}</span>
          ${m.isBusy ? `<button class="btn btn-xs btn-danger" data-action="stop-action">停止</button>` : ''}
        </div>
        <div class="progress-track progress-sm">
          <div class="progress-fill ${state.activeAction.type === 'combat' ? 'fill-combat' : 'fill-skill'}" data-live="top-activity-fill" style="width:${m.activityPct.toFixed(1)}%"></div>
        </div>
      </div>

      <div class="top-stats">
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
    const skillLvs = [...LIFE_SKILLS, 'combat'].map((id) => state.skills[id].level).join(',');
    const sig = [
      uiState.activeTab,
      state.activeAction.type,
      state.activeAction.skillId,
      skillLvs,
      usedSlots,
      state.inventory.capacity,
      layer2Unlocked,
    ].join('|');

    if (sig === lastSidebarSig) return;
    lastSidebarSig = sig;

    const navItem = (id, icon, label, sub, isActiveAction) => `
      <button class="nav-item ${uiState.activeTab === id ? 'active' : ''}" data-action="switch-tab" data-tab="${id}">
        <span class="nav-left">
          <span class="nav-icon">${icon}</span>
          <span class="nav-label">${label}</span>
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
          return navItem(skillId, meta.icon, meta.name, `Lv.${lv}`, active);
        }).join('')}
      </div>

      <div class="nav-group">
        <div class="nav-group-title">層界探勘</div>
        ${navItem(
          'combat',
          SKILL_META.combat.icon,
          SKILL_META.combat.name,
          `Lv.${state.skills.combat.level}`,
          state.activeAction.type === 'combat'
        )}
        <div class="layer-status-box">
          <div class="layer-chip unlocked">第 1 層：淺層苔林 ✓</div>
          <div class="layer-chip ${layer2Unlocked ? 'unlocked' : 'locked'}">
            第 2 層：硫磺熔洞 ${layer2Unlocked ? '🔓 已解鎖標記' : '🔒 擊敗苔甲巨蟹'}
          </div>
        </div>
      </div>

      <div class="nav-group">
        <div class="nav-group-title">營地管理</div>
        ${navItem('inventory', '🎒', '倉庫與裝備', `${usedSlots}/${state.inventory.capacity}`, false)}
      </div>
    `;
  }

  function renderSkillView(snap, skillId) {
    const { state, gameData } = snap;
    const skill = state.skills[skillId];
    const meta = SKILL_META[skillId];
    const nextXp = xpForNextLevel(skill.level);
    const xpPct = Math.min(100, (skill.xp / nextXp) * 100);

    const recipes = Object.values(gameData.recipes)
      .filter((r) => r.skillId === skillId)
      .sort((a, b) => a.reqLevel - b.reqLevel);

    const cardsHtml = recipes
      .map((recipe) => {
        const isCurrent = state.activeAction.type === 'skill' && state.activeAction.recipeId === recipe.id;
        const unlocked = skill.level >= recipe.reqLevel;
        const hasInputs = hasRecipeInputs(state, recipe);
        const canFit = canFitRecipeOutputs(state, recipe, gameData);
        const actionTimeMs = getRecipeActionTimeMs(state, recipe);
        const progressPct = isCurrent ? Math.min(100, (state.activeAction.progressMs / actionTimeMs) * 100) : 0;

        const mastery = skill.mastery[recipe.id] || { level: 1, xp: 0 };
        const mNext = masteryXpForNextLevel(mastery.level);
        const mPct = Math.min(100, (mastery.xp / mNext) * 100);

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

        const equipPreview =
          recipe.outputs.length === 1 && gameData.items[recipe.outputs[0].itemId]?.equipment
            ? `<div class="muted small-text">屬性：${escapeHtml(formatEquipStats(gameData.items[recipe.outputs[0].itemId].equipment))}</div>`
            : '';

        let btnHtml = '';
        if (isCurrent) {
          btnHtml = `<button class="btn btn-danger btn-block" data-action="stop-action">停止動作</button>`;
        } else if (!unlocked) {
          btnHtml = `<button class="btn btn-disabled btn-block" disabled>需要 Lv.${recipe.reqLevel}</button>`;
        } else if (!hasInputs) {
          btnHtml = `<button class="btn btn-disabled btn-block" disabled>原料不足</button>`;
        } else if (!canFit) {
          btnHtml = `<button class="btn btn-disabled btn-block" disabled>倉庫已滿</button>`;
        } else {
          btnHtml = `<button class="btn btn-primary btn-block" data-action="start-recipe" data-skill-id="${skillId}" data-recipe-id="${recipe.id}">開始掛機</button>`;
        }

        return `
          <div class="card recipe-card ${isCurrent ? 'card-active' : ''} ${!unlocked ? 'card-locked' : ''}">
            <div class="card-head">
              <div>
                <div class="card-title">${escapeHtml(recipe.name)}</div>
                <div class="card-sub">需求 Lv.${recipe.reqLevel} ｜ 耗時 ${formatSeconds(actionTimeMs)} ｜ +${recipe.xp} XP</div>
              </div>
              <span class="badge">熟練 Lv.${mastery.level}</span>
            </div>

            <div class="recipe-io">
              <div class="io-row"><span class="io-label">消耗</span><div class="tag-list">${inputsHtml}</div></div>
              <div class="io-row"><span class="io-label">產出</span><div class="tag-list">${outputsHtml}</div></div>
            </div>
            ${equipPreview}

            <div class="mastery-row">
              <span class="muted">熟練度 ${mastery.xp}/${mNext}</span>
              <div class="progress-track progress-xs">
                <div class="progress-fill fill-mastery" style="width:${mPct.toFixed(1)}%"></div>
              </div>
            </div>

            <div class="progress-track progress-md">
              <div class="progress-fill fill-skill" data-live="recipe-progress-${recipe.id}" style="width:${progressPct.toFixed(1)}%"></div>
            </div>

            <div class="card-foot">${btnHtml}</div>
          </div>
        `;
      })
      .join('');

    return `
      <section class="panel-header">
        <div>
          <h2>${meta.icon} ${meta.name} <span class="lv-badge">Lv.${skill.level}</span></h2>
          <p class="muted">${meta.desc}</p>
        </div>
        <div class="skill-xp-box">
          <div class="xp-meta">
            <span>經驗值 ${skill.xp.toLocaleString()} / ${nextXp.toLocaleString()}</span>
            <span>熟練公共池：${Math.floor(skill.masteryPoolXp || 0).toLocaleString()} XP</span>
          </div>
          <div class="progress-track progress-md">
            <div class="progress-fill fill-xp" style="width:${xpPct.toFixed(1)}%"></div>
          </div>
        </div>
      </section>
      <div class="card-grid">${cardsHtml}</div>
    `;
  }

  function renderCombatView(snap) {
    const { state, gameData, derivedStats, combatLogs } = snap;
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
    const selectedFoodQty = selectedFoodId ? getItemCount(state, selectedFoodId) : 0;
    const autoEatPct = Math.round((state.player.foodSlot.autoEatThreshold ?? 0.4) * 100);
    const autoEatHp = Math.floor(derivedStats.maxHp * (state.player.foodSlot.autoEatThreshold ?? 0.4));

    const layer1 = gameData.layers.layer_1;
    const layer2 = gameData.layers.layer_2;
    const layer2Unlocked = state.progression.unlockedLayers.includes('layer_2');
    const monsterIds = [...layer1.monsterIds, layer1.bossId].filter(Boolean);

    let monsterArenaHtml = `
      <div class="arena-empty">
        <p>目前未處於戰鬥中。</p>
        <p class="muted">選擇下方第 1 層魔物或守門首領開始掛機討伐。</p>
        ${
          state.player.hp < derivedStats.maxHp
            ? `<button class="btn btn-primary" data-action="rest-camp">在營地回滿生命</button>`
            : ''
        }
      </div>
    `;

    if (activeMon && cs) {
      const dmgTypeMeta = DAMAGE_TYPE_META[activeMon.damageType || 'physical'] || DAMAGE_TYPE_META.physical;
      const monMaxHit = calcMitigatedDamage(
        activeMon.stats.attack,
        derivedStats.defense,
        activeMon.damageType || 'physical',
        derivedStats.hazardResist
      );
      const playerHitPct = calcEffectiveHitChance(derivedStats.accuracy, activeMon.stats.evasion || 0);
      const monHitPct = calcEffectiveHitChance(activeMon.stats.accuracy, derivedStats.evasion);
      const dangerWarn = monMaxHit >= autoEatHp;

      monsterArenaHtml = `
        <div class="fighter-card">
          <div class="fighter-head">
            <strong>${activeMon.isBoss ? '👑 ' : ''}${escapeHtml(activeMon.name)} <span class="badge">${dmgTypeMeta.icon} ${dmgTypeMeta.name}</span></strong>
            <span class="badge ${activeMon.isBoss ? 'badge-boss' : ''}">${cs.inRespawn ? '重生中...' : '戰鬥中'}</span>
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
            <span>基礎命中 ${formatPct(activeMon.stats.accuracy)}</span>
          </div>
          <button class="btn btn-danger btn-block" data-action="stop-action">撤出戰鬥</button>
        </div>
      `;
    }

    const monsterCardsHtml = monsterIds
      .map((monId) => {
        const mon = gameData.monsters[monId];
        const isFighting = activeMon?.id === mon.id;
        const defeated = state.progression.defeatedBosses.includes(mon.id);
        const dmgTypeMeta = DAMAGE_TYPE_META[mon.damageType || 'physical'] || DAMAGE_TYPE_META.physical;
        const estPlayerDmg = calcHitDamage(derivedStats.attack, mon.stats.defense);
        const estMonDmg = calcMitigatedDamage(
          mon.stats.attack,
          derivedStats.defense,
          mon.damageType || 'physical',
          derivedStats.hazardResist
        );
        const playerHitPct = calcEffectiveHitChance(derivedStats.accuracy, mon.stats.evasion || 0);
        const monHitPct = calcEffectiveHitChance(mon.stats.accuracy, derivedStats.evasion);
        const dropsText = mon.drops
          .map((d) => `${gameData.items[d.itemId].name} (${Math.round(d.chance * 100)}%)`)
          .join('、');

        return `
          <div class="card monster-card ${mon.isBoss ? 'card-boss' : ''} ${isFighting ? 'card-active' : ''}">
            <div class="card-head">
              <div>
                <div class="card-title">${mon.isBoss ? '👑 ' : ''}${escapeHtml(mon.name)} <span class="badge">${dmgTypeMeta.icon} ${dmgTypeMeta.name}</span></div>
                <div class="card-sub">HP ${mon.stats.maxHp} ｜ 攻 ${mon.stats.attack} ｜ 防 ${mon.stats.defense} ｜ 迴避 ${formatPct(mon.stats.evasion || 0)}</div>
              </div>
              ${
                mon.isBoss
                  ? `<span class="badge ${defeated ? 'badge-ok' : 'badge-boss'}">${defeated ? '已擊敗 ✓' : '守門首領'}</span>`
                  : `<span class="badge">+${mon.combatXp} XP</span>`
              }
            </div>
            <div class="combat-preview">
              <span>對其傷害 <strong>${estPlayerDmg}</strong>（命中 ${formatPct(playerHitPct)}）</span>
              <span>承傷 <strong class="${estMonDmg >= autoEatHp ? 'text-danger' : ''}">${estMonDmg}</strong>（敵命中 ${formatPct(monHitPct)}）</span>
              <span>金幣 ${mon.goldRange[0]}~${mon.goldRange[1]}</span>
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
      })
      .join('');

    return `
      <section class="panel-header">
        <div>
          <h2>⚔️ 深淵探索 <span class="lv-badge">戰鬥 Lv.${combatSkill.level}</span></h2>
          <p class="muted">第 1 層「${escapeHtml(layer1.name)}」— 擊敗守門首領「苔甲巨蟹」即可解鎖第 2 層「${escapeHtml(layer2.name)}」標記。</p>
        </div>
        <div class="skill-xp-box">
          <div class="xp-meta">
            <span>戰鬥經驗 ${combatSkill.xp.toLocaleString()} / ${nextXp.toLocaleString()}</span>
            <span>${layer2Unlocked ? '🔓 第 2 層已解鎖' : '🔒 第 2 層未解鎖'}</span>
          </div>
          <div class="progress-track progress-md">
            <div class="progress-fill fill-xp" style="width:${xpPct.toFixed(1)}%"></div>
          </div>
        </div>
      </section>

      ${renderDetailedStatsPanel(state, derivedStats, gameData)}

      <div class="arena-grid">
        <div class="fighter-card">
          <div class="fighter-head">
            <strong>🧭 探勘者（你）</strong>
            <span class="badge">攻速 ${formatSeconds(derivedStats.attackSpeedMs)}</span>
          </div>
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
              <span>裝備口糧：</span>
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

      <h3 class="section-title">第 1 層：${escapeHtml(layer1.name)}</h3>
      <div class="card-grid">${monsterCardsHtml}</div>

      <div class="card layer2-card ${layer2Unlocked ? 'layer2-open' : ''}">
        <div class="card-head">
          <div>
            <div class="card-title">第 2 層：${escapeHtml(layer2.name)}</div>
            <div class="card-sub">${escapeHtml(layer2.description)}</div>
          </div>
          <span class="badge ${layer2Unlocked ? 'badge-ok' : ''}">${layer2Unlocked ? '已解鎖標記 ✓（V0.2 開放）' : '尚未解鎖'}</span>
        </div>
        <div class="muted small-text">
          環境減益預覽：🔥 高溫（目前高溫抗性 <strong>${derivedStats.hazardResist.heat} / ${layer2.hazard.requirement}</strong>，未達標每秒 -${Math.round(layer2.hazard.damagePctPerSec * 100)}% 生命）
        </div>
      </div>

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
    const equippedSet = getEquippedUidSet(state);

    const equipSlotsHtml = Object.entries(SLOT_LABELS)
      .map(([slot, label]) => {
        const uid = state.player.equipped[slot];
        const inst = uid ? state.inventory.equipmentInstances[uid] : null;
        const itemDef = inst ? gameData.items[inst.itemId] : null;
        return `
          <div class="equip-slot-card ${itemDef ? 'slot-filled' : ''}">
            <div class="slot-label">${label}</div>
            ${
              itemDef
                ? `
                  <div class="slot-item-name">${escapeHtml(itemDef.name)}</div>
                  <div class="small-text muted">${escapeHtml(formatEquipStats(itemDef.equipment))}</div>
                  <button class="btn btn-xs btn-outline" data-action="unequip-slot" data-slot="${slot}">卸下</button>
                `
                : `<div class="muted small-text">（空位）</div>`
            }
          </div>
        `;
      })
      .join('');

    const stackEntries = Object.entries(state.inventory.stackables)
      .filter(([, qty]) => qty > 0)
      .map(([itemId, qty]) => ({ type: 'stackable', itemId, qty, def: gameData.items[itemId] }))
      .filter((entry) => entry.def);

    const equipEntries = Object.entries(state.inventory.equipmentInstances)
      .filter(([uid]) => !equippedSet.has(uid))
      .map(([uid, inst]) => ({ type: 'equipment', uid, itemId: inst.itemId, def: gameData.items[inst.itemId] }))
      .filter((entry) => entry.def);

    const allItems = [...equipEntries, ...stackEntries].filter((entry) => {
      if (uiState.inventoryFilter === 'all') return true;
      return entry.def.category === uiState.inventoryFilter;
    });

    const bagHtml =
      allItems.length === 0
        ? '<div class="muted">此分類目前沒有物品。</div>'
        : allItems
            .map((entry) => {
              if (entry.type === 'equipment') {
                return `
                  <div class="bag-item-card">
                    <div class="bag-item-head">
                      <strong>${escapeHtml(entry.def.name)}</strong>
                      <span class="badge">${SLOT_LABELS[entry.def.equipment.slot]}</span>
                    </div>
                    <div class="small-text muted">${escapeHtml(formatEquipStats(entry.def.equipment))}</div>
                    <div class="small-text muted">售價：${entry.def.sellPrice} 金幣</div>
                    <div class="bag-actions">
                      <button class="btn btn-xs btn-primary" data-action="equip-item" data-uid="${escapeHtml(entry.uid)}">穿戴</button>
                      <button class="btn btn-xs btn-outline" data-action="sell-equip" data-uid="${escapeHtml(entry.uid)}">售出</button>
                    </div>
                  </div>
                `;
              }

              const isFood = entry.def.category === 'consumable' && entry.def.subCategory === 'food';
              const isSelectedFood = state.player.foodSlot.itemId === entry.itemId;
              return `
                <div class="bag-item-card">
                  <div class="bag-item-head">
                    <strong>${escapeHtml(entry.def.name)}</strong>
                    <span class="badge">×${entry.qty}</span>
                  </div>
                  <div class="small-text muted">
                    ${isFood ? `回復 +${entry.def.consumable.healAmount} HP ｜ ` : ''}單價 ${entry.def.sellPrice} 金幣
                  </div>
                  <div class="bag-actions">
                    ${
                      isFood
                        ? `<button class="btn btn-xs ${isSelectedFood ? 'btn-disabled' : 'btn-primary'}" data-action="set-food" data-item-id="${escapeHtml(entry.itemId)}" ${isSelectedFood ? 'disabled' : ''}>${isSelectedFood ? '已設為口糧' : '設為口糧'}</button>`
                        : ''
                    }
                    <button class="btn btn-xs btn-outline" data-action="sell-stackable" data-item-id="${escapeHtml(entry.itemId)}" data-qty="1">賣 1</button>
                    <button class="btn btn-xs btn-outline" data-action="sell-stackable" data-item-id="${escapeHtml(entry.itemId)}" data-qty="${entry.qty}">全賣</button>
                  </div>
                </div>
              `;
            })
            .join('');

    return `
      <section class="panel-header">
        <div>
          <h2>🎒 倉庫與裝備</h2>
          <p class="muted">穿戴中的裝備不佔倉庫格位；加工耗盡原料時會即時釋出格位避免滿倉死鎖。</p>
        </div>
        <div class="derived-summary">
          <span>倉庫空間 <strong>${usedSlots} / ${state.inventory.capacity}</strong></span>
        </div>
      </section>

      ${renderDetailedStatsPanel(state, derivedStats, gameData)}

      <h3 class="section-title">穿戴裝備槽（不佔倉庫格）</h3>
      <div class="equip-grid">${equipSlotsHtml}</div>

      <div class="inv-filter-bar">
        <h3 class="section-title">倉庫物品</h3>
        <div class="filter-pills">
          ${Object.entries(CATEGORY_LABELS)
            .map(
              ([key, label]) =>
                `<button class="btn btn-xs ${uiState.inventoryFilter === key ? 'btn-primary' : 'btn-outline'}" data-action="filter-inv" data-filter="${key}">${label}</button>`
            )
            .join('')}
        </div>
      </div>
      <div class="bag-grid">${bagHtml}</div>
    `;
  }

  function computeMainSignature(snap) {
    const { state, uiState, derivedStats, combatLogs } = snap;
    const tab = uiState.activeTab;

    if (LIFE_SKILLS.includes(tab)) {
      const sk = state.skills[tab];
      return JSON.stringify([
        tab,
        sk.level,
        sk.xp,
        sk.masteryPoolXp,
        sk.mastery,
        state.activeAction.type,
        state.activeAction.recipeId,
        state.inventory.stackables,
        Object.keys(state.inventory.equipmentInstances).length,
      ]);
    }

    if (tab === 'combat') {
      const cs = state.activeAction.combatState;
      const needsRestBtn = state.activeAction.type !== 'combat' && state.player.hp < derivedStats.maxHp;
      return JSON.stringify([
        tab,
        state.skills.combat.level,
        state.skills.combat.xp,
        state.activeAction.type,
        state.activeAction.monsterId,
        Boolean(cs?.inRespawn),
        needsRestBtn,
        derivedStats.attack,
        derivedStats.defense,
        derivedStats.maxHp,
        derivedStats.attackSpeedMs,
        derivedStats.accuracy,
        derivedStats.evasion,
        derivedStats.critChance,
        derivedStats.hazardResist,
        state.player.foodSlot,
        state.settings.autoRetreatOnLowFood,
        state.progression.defeatedBosses,
        state.progression.unlockedLayers,
        state.inventory.stackables,
        combatLogs.slice(0, 5).join('\n'),
      ]);
    }

    return JSON.stringify([
      tab,
      uiState.inventoryFilter,
      state.player.equipped,
      state.player.foodSlot,
      state.inventory.stackables,
      Object.keys(state.inventory.equipmentInstances),
      derivedStats.attack,
      derivedStats.defense,
      derivedStats.maxHp,
      derivedStats.accuracy,
      derivedStats.evasion,
      derivedStats.critChance,
      derivedStats.hazardResist,
    ]);
  }

  function renderMainView(snap) {
    const activeEl = document.activeElement;
    const isInteractingWithInput =
      activeEl &&
      mainViewEl.contains(activeEl) &&
      (activeEl.tagName === 'SELECT' || activeEl.tagName === 'INPUT');
    if (isInteractingWithInput) return;

    const sig = computeMainSignature(snap);
    if (sig === lastMainSig) return;
    lastMainSig = sig;

    const tab = snap.uiState.activeTab;
    if (LIFE_SKILLS.includes(tab)) {
      mainViewEl.innerHTML = renderSkillView(snap, tab);
    } else if (tab === 'combat') {
      mainViewEl.innerHTML = renderCombatView(snap);
    } else {
      mainViewEl.innerHTML = renderInventoryView(snap);
    }
  }

  function renderModals(snap) {
    const { uiState, offlineSummary, gameData } = snap;
    const sig = `${uiState.showOfflineModal}_${uiState.showSaveModal}_${offlineSummary?.effectiveMs || 0}`;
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

      let alertHtml = '';
      if (offlineSummary.clockRollback) {
        alertHtml = `<div class="modal-alert alert-warn">⚠️ 偵測到系統時間回撥，本次離線結算時間已歸零且未倒扣任何進度。</div>`;
      } else if (offlineSummary.retreated) {
        const reasonText =
          offlineSummary.retreatReason === 'lethal_hit_risk'
            ? '怪物單擊最高傷害高於自動進食安全線，為避免離線暴斃已自動撤退。'
            : offlineSummary.retreatReason === 'low_food'
              ? '離線期間口糧耗盡，已於安全擊殺數後自動撤退回營地。'
              : '戰鬥風險過高，已自動撤退回營地。';
        alertHtml = `<div class="modal-alert alert-warn">🛡️ ${reasonText}</div>`;
      }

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
            ${offlineSummary.bossFirstDefeated ? '<div class="modal-alert alert-ok">🎉 離線期間首次擊敗守門首領「苔甲巨蟹」！</div>' : ''}
            ${offlineSummary.unlockedLayers?.length ? '<div class="modal-alert alert-ok">🔓 已解鎖第 2 層「硫磺熔洞」標記！</div>' : ''}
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

  const unsubscribe = store.subscribe((snap) => {
    renderTopBar(snap);
    renderSidebar(snap);
    renderMainView(snap);
    renderToasts(snap);
    renderModals(snap);
    patchLiveElements(snap);
  });

  return unsubscribe;
}
