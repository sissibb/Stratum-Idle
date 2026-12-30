export const SKILL_META = {
  mining: { name: '地質勘探', icon: '⛏️', desc: '開採深淵岩壁的礦脈，獲取鍛造金屬素材。' },
  foraging: { name: '生態採集', icon: '🍄', desc: '採伐苔林木與洞窟菌菇，供應鍛造與烹飪。' },
  smithing: { name: '精煉鍛造', icon: '🔨', desc: '將礦石與木材鍛造成武器、防具與護符。' },
  cooking: { name: '營地烹飪', icon: '🍲', desc: '烹煮口糧以在戰鬥中自動進食回復生命。' },
  combat: { name: '深淵探索', icon: '⚔️', desc: '討伐層界魔物與守門首領，開拓更深層界。' },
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
  consumable: '口糧',
  equipment: '裝備',
};

export const RESIST_META = {
  heat: { name: '高溫抗性', icon: '🔥', note: '第 2 層硫磺熔洞門檻 25' },
  toxin: { name: '毒霧抗性', icon: '☠️', note: '減免毒霧屬性傷害' },
  shock: { name: '雷蝕抗性', icon: '⚡', note: 'V0.3 齒輪廢都預留' },
  void: { name: '虛空抗性', icon: '🌑', note: 'V0.4 深層裂隙預留' },
};

export const DAMAGE_TYPE_META = {
  physical: { name: '物理', icon: '🗡️' },
  heat: { name: '高溫', icon: '🔥' },
  toxin: { name: '毒霧', icon: '☠️' },
  shock: { name: '雷蝕', icon: '⚡' },
  void: { name: '虛空', icon: '🌑' },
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

export function formatSeconds(ms) {
  return `${(ms / 1000).toFixed(1)}s`;
}

export function formatPct(ratio, signed = false) {
  const val = Number((ratio * 100).toFixed(1));
  if (signed && val > 0) return `+${val}%`;
  return `${val}%`;
}

export function formatEquipStats(equipment = {}) {
  const stats = equipment.stats || equipment;
  const resists = equipment.hazardResist || {};
  const parts = [];
  if (stats.attack) parts.push(`攻 +${stats.attack}`);
  if (stats.defense) parts.push(`防 +${stats.defense}`);
  if (stats.maxHp) parts.push(`血 +${stats.maxHp}`);
  if (stats.accuracy) parts.push(`命中 ${formatPct(stats.accuracy, true)}`);
  if (stats.evasion) parts.push(`迴避 ${formatPct(stats.evasion, true)}`);
  if (stats.critChance) parts.push(`暴擊 ${formatPct(stats.critChance, true)}`);
  if (stats.attackSpeedMs) parts.push(`攻速 ${(stats.attackSpeedMs / 1000).toFixed(1)}s`);

  for (const [k, v] of Object.entries(resists)) {
    if (!v) continue;
    const meta = RESIST_META[k];
    parts.push(`${meta ? meta.icon + meta.name.slice(0, 2) : k} +${v}`);
  }
  return parts.join(' ｜ ') || '無屬性';
}

export function escapeHtml(str) {
  return String(str)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}
