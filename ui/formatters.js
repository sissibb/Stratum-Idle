export const SKILL_META = {
  mining: { name: '地質勘探', shortName: '採礦', icon: '⛏️', desc: '開採深淵岩壁的礦脈，獲取鍛造與鍊金礦物。' },
  foraging: { name: '生態採集', shortName: '採集', icon: '🍄', desc: '採伐苔林木與洞窟草藥，供應鍛造、烹飪與鍊金。' },
  smithing: { name: '精煉鍛造', shortName: '鍛造', icon: '🔨', desc: '將礦石與素材鍛造成各層武器、防具與耐抗護符。' },
  cooking: { name: '營地烹飪', shortName: '烹飪', icon: '🍲', desc: '烹煮口糧以在戰鬥中自動進食回復生命。' },
  alchemy: { name: '秘藥鍊金', shortName: '鍊金', icon: '🧪', desc: '提煉史萊姆凝膠與深層藥草，調製抗性、加速與戰鬥秘藥。' },
  combat: { name: '深淵探索', shortName: '探勘', icon: '⚔️', desc: '討伐層界魔物與守門首領，開拓更深層界。' },
};

export const SLOT_LABELS = {
  weapon: '武器',
  head: '頭部',
  body: '身軀',
  hands: '手部',
  feet: '足部',
  accessory: '飾品',
};

export const CATEGORY_LABELS = {
  all: '全部',
  material: '素材',
  consumable: '口糧／秘藥／彈藥',
  equipment: '裝備',
};

export const RESIST_META = {
  heat: { name: '高溫抗性', icon: '🔥', note: '第 2 層硫磺熔洞門檻 25' },
  toxin: { name: '毒霧抗性', icon: '☠️', note: '減免毒霧屬性傷害' },
  shock: { name: '雷蝕抗性', icon: '⚡', note: '第 3 層齒輪廢都門檻 30' },
  void: { name: '虛空抗性', icon: '🌑', note: '第 4 層虛空裂隙門檻 35（V0.4）' },
};

export const COMBAT_STYLE_META = {
  melee: { name: '近戰', icon: '⚔️', beats: '遠程', weakTo: '魔法' },
  ranged: { name: '遠程', icon: '🏹', beats: '魔法', weakTo: '近戰' },
  magic: { name: '魔法', icon: '🔮', beats: '近戰', weakTo: '遠程' },
};

export const POTION_SCOPE_LABELS = {
  skill: '生活技能',
  combat: '深淵戰鬥',
  all: '全領域',
};

export const DAMAGE_TYPE_META = {
  physical: { name: '物理', icon: '🗡️' },
  heat: { name: '高溫', icon: '🔥' },
  toxin: { name: '毒霧', icon: '☠️' },
  shock: { name: '雷蝕', icon: '⚡' },
  void: { name: '虛空', icon: '🌑' },
};

export const QUEUE_MODE_LABELS = {
  count: '指定次數',
  max: '耗盡原料 (MAX)',
  infinite: '無限',
};

export const SKIP_REASON_LABELS = {
  level_too_low: '等級不足',
  layer_locked: '層界未解鎖',
  insufficient_inputs: '原料不足',
  inventory_full: '倉庫已滿',
  invalid_recipe: '配方無效',
};

export function formatDurationMs(ms) {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  const parts = [];
  if (hours > 0) parts.push(`${hours} 小時`);
  if (mins > 0) parts.push(`${mins} 分`);
  if (secs > 0 || parts.length === 0) parts.push(`${secs} 秒`);
  return parts.join(' ');
}

export function formatCompactDurationMs(ms) {
  if (!Number.isFinite(ms)) return '無限';
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  if (totalSec < 60) return `${totalSec}秒`;
  const hours = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  if (hours >= 24) {
    const days = Math.floor(hours / 24);
    const remH = hours % 24;
    return remH > 0 ? `${days}天${remH}時` : `${days}天`;
  }
  if (hours > 0) return mins > 0 ? `${hours}時${mins}分` : `${hours}小時`;
  return secs > 0 ? `${mins}分${secs}秒` : `${mins}分`;
}

export function formatSeconds(ms) {
  return `${(ms / 1000).toFixed(1)}s`;
}

export function formatPct(ratio, signed = false) {
  const val = Number((ratio * 100).toFixed(1));
  if (signed && val >= 0) return `+${val}%`;
  return `${val}%`;
}

export function formatEquipStats(equipment = {}) {
  const stats = equipment.stats || equipment;
  const resists = equipment.hazardResist || {};
  const parts = [];
  if (equipment.combatStyle && COMBAT_STYLE_META[equipment.combatStyle]) {
    const sm = COMBAT_STYLE_META[equipment.combatStyle];
    parts.push(`${sm.icon}${sm.name}`);
  }
  if (stats.attack) parts.push(`攻 +${stats.attack}`);
  if (stats.defense) parts.push(`防 +${stats.defense}`);
  if (stats.maxHp) parts.push(`血 +${stats.maxHp}`);
  if (stats.accuracy) parts.push(`命中 ${formatPct(stats.accuracy, true)}`);
  if (stats.evasion) parts.push(`迴避 ${formatPct(stats.evasion, true)}`);
  if (stats.critChance) parts.push(`暴擊 ${formatPct(stats.critChance, true)}`);
  if (stats.actionSpeedBonus) parts.push(`生活耗時 -${Math.round(stats.actionSpeedBonus * 100)}%`);
  if (stats.attackSpeedMs) parts.push(`攻速 ${(stats.attackSpeedMs / 1000).toFixed(1)}s`);

  for (const [k, v] of Object.entries(resists)) {
    if (!v) continue;
    const meta = RESIST_META[k];
    parts.push(`${meta ? meta.icon + meta.name.slice(0, 2) : k} +${v}`);
  }
  return parts.join(' ｜ ') || '無屬性';
}

/**
 * 計算候選裝備相對於目前已穿戴同槽裝備的屬性差值（供倉庫即時對比）
 */
export function computeEquipDiff(candidateEquip, currentEquip) {
  const cStats = candidateEquip?.stats || {};
  const wStats = currentEquip?.stats || {};
  const diffs = [];

  const pushNum = (label, nextVal, curVal, isPct = false) => {
    const delta = Number(((nextVal || 0) - (curVal || 0)).toFixed(4));
    if (delta === 0) return;
    const text = isPct
      ? `${label} ${delta > 0 ? '+' : ''}${Number((delta * 100).toFixed(1))}%`
      : `${label} ${delta > 0 ? '+' : ''}${delta}`;
    diffs.push({ text, tone: delta > 0 ? 'up' : 'down' });
  };

  pushNum('攻', cStats.attack, wStats.attack);
  pushNum('防', cStats.defense, wStats.defense);
  pushNum('血', cStats.maxHp, wStats.maxHp);
  pushNum('命中', cStats.accuracy, wStats.accuracy, true);
  pushNum('迴避', cStats.evasion, wStats.evasion, true);
  pushNum('暴擊', cStats.critChance, wStats.critChance, true);
  pushNum('生活加速', cStats.actionSpeedBonus, wStats.actionSpeedBonus, true);

  if (candidateEquip?.slot === 'weapon') {
    const nextSpd = cStats.attackSpeedMs || 2400;
    const curSpd = wStats.attackSpeedMs || 2400;
    const deltaSpd = nextSpd - curSpd;
    if (deltaSpd !== 0) {
      const sec = (deltaSpd / 1000).toFixed(1);
      // 攻速數值越低代表越快，為正向提升
      diffs.push({
        text: `攻速 ${deltaSpd > 0 ? `+${sec}s` : `${sec}s`}`,
        tone: deltaSpd < 0 ? 'up' : 'down',
      });
    }
  }

  const cRes = candidateEquip?.hazardResist || {};
  const wRes = currentEquip?.hazardResist || {};
  const allResKeys = new Set([...Object.keys(cRes), ...Object.keys(wRes)]);
  for (const key of allResKeys) {
    const delta = (cRes[key] || 0) - (wRes[key] || 0);
    if (delta === 0) continue;
    const meta = RESIST_META[key];
    const label = meta ? `${meta.icon}${meta.name.slice(0, 2)}` : key;
    diffs.push({
      text: `${label} ${delta > 0 ? '+' : ''}${delta}`,
      tone: delta > 0 ? 'up' : 'down',
    });
  }

  return diffs;
}

/**
 * 格式化秘藥效果摘要（含適用範圍與單瓶使用次數）
 */
export function formatPotionEffects(potion = {}) {
  const eff = potion.effects || {};
  const parts = [];
  if (eff.actionSpeedBonus) parts.push(`動作耗時 -${Math.round(eff.actionSpeedBonus * 100)}%`);
  if (eff.attack) parts.push(`攻 +${eff.attack}`);
  if (eff.defense) parts.push(`防 +${eff.defense}`);
  if (eff.maxHp) parts.push(`血 +${eff.maxHp}`);
  if (eff.accuracy) parts.push(`命中 ${formatPct(eff.accuracy, true)}`);
  if (eff.evasion) parts.push(`迴避 ${formatPct(eff.evasion, true)}`);
  if (eff.critChance) parts.push(`暴擊 ${formatPct(eff.critChance, true)}`);
  for (const [k, v] of Object.entries(eff.hazardResist || {})) {
    if (!v) continue;
    const meta = RESIST_META[k];
    parts.push(`${meta ? meta.icon + meta.name.slice(0, 2) : k} +${v}`);
  }
  const scopeLabel = POTION_SCOPE_LABELS[potion.scope] || '';
  const chargesLabel = potion.charges ? `每瓶 ${potion.charges} 次` : '';
  return [parts.join(' ｜ '), scopeLabel && chargesLabel ? `(${scopeLabel}・${chargesLabel})` : '']
    .filter(Boolean)
    .join(' ');
}

export function formatAmmoStats(ammo = {}) {
  const parts = [];
  if (ammo.style && COMBAT_STYLE_META[ammo.style]) {
    const sm = COMBAT_STYLE_META[ammo.style];
    parts.push(`${sm.icon} ${sm.name}專用`);
  }
  if (ammo.attack) parts.push(`攻 +${ammo.attack}`);
  if (ammo.accuracy) parts.push(`命中 ${formatPct(ammo.accuracy, true)}`);
  if (ammo.critChance) parts.push(`暴擊 ${formatPct(ammo.critChance, true)}`);
  return parts.join(' ｜ ') || '消耗彈藥';
}

export function escapeHtml(str) {
  return String(str)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}
