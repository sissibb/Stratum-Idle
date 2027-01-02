export const VALID_SKILL_IDS = ['mining', 'foraging', 'smithing', 'cooking', 'alchemy', 'combat'];
export const VALID_EQUIP_SLOTS = ['weapon', 'head', 'body', 'hands', 'feet', 'accessory'];
export const VALID_POTION_SCOPES = ['skill', 'combat', 'all'];
export const VALID_COMBAT_STYLES = ['melee', 'ranged', 'magic'];

/**
 * 驗證靜態資料表之間的外鍵與基本欄位完整性。
 * @param {{ layers: Record<string, any>, items: Record<string, any>, recipes: Record<string, any>, monsters: Record<string, any> }} gameData
 * @returns {{ valid: boolean, errors: string[] }}
 */
export function validateGameData(gameData) {
  const errors = [];
  const { layers, items, recipes, monsters } = gameData || {};

  if (!layers || !items || !recipes || !monsters) {
    return { valid: false, errors: ['缺少必要的靜態資料表（layers / items / recipes / monsters）。'] };
  }

  for (const [key, item] of Object.entries(items)) {
    if (item.id !== key) {
      errors.push(`items["${key}"].id (${item.id}) 與鍵名不符`);
    }
    if (item.category === 'equipment') {
      if (item.stackable !== false) {
        errors.push(`裝備 items["${key}"] 的 stackable 必須為 false`);
      }
      if (!item.equipment || !VALID_EQUIP_SLOTS.includes(item.equipment.slot)) {
        errors.push(`裝備 items["${key}"] 的 equipment.slot 無效`);
      }
      if (item.equipment?.combatStyle && !VALID_COMBAT_STYLES.includes(item.equipment.combatStyle)) {
        errors.push(`裝備 items["${key}"] 的 equipment.combatStyle 無效`);
      }
    }
    if (item.category === 'consumable' && item.subCategory === 'food') {
      if (!item.consumable || typeof item.consumable.healAmount !== 'number' || item.consumable.healAmount <= 0) {
        errors.push(`口糧 items["${key}"] 必須定義正數 healAmount`);
      }
    }
    if (item.category === 'consumable' && item.subCategory === 'potion') {
      const p = item.consumable?.potion;
      if (!p || !Number.isInteger(p.charges) || p.charges <= 0) {
        errors.push(`秘藥 items["${key}"] 必須定義正整數 consumable.potion.charges`);
      } else if (!VALID_POTION_SCOPES.includes(p.scope)) {
        errors.push(`秘藥 items["${key}"] 的 potion.scope 無效`);
      } else if (!p.effects || typeof p.effects !== 'object') {
        errors.push(`秘藥 items["${key}"] 缺少 potion.effects`);
      }
    }
    if (item.category === 'consumable' && (item.subCategory === 'ammo' || item.subCategory === 'rune')) {
      const a = item.consumable?.ammo;
      const expectedStyle = item.subCategory === 'ammo' ? 'ranged' : 'magic';
      if (!a || a.style !== expectedStyle) {
        errors.push(`彈藥／符文 items["${key}"] 的 consumable.ammo.style 必須為 "${expectedStyle}"`);
      } else if (typeof a.attack !== 'number' || a.attack <= 0) {
        errors.push(`彈藥／符文 items["${key}"] 必須定義正數 consumable.ammo.attack`);
      }
    }
  }

  for (const [key, layer] of Object.entries(layers)) {
    if (layer.id !== key) {
      errors.push(`layers["${key}"].id (${layer.id}) 與鍵名不符`);
    }
    for (const monId of layer.monsterIds || []) {
      if (!monsters[monId]) {
        errors.push(`layers["${key}"].monsterIds 引用不存在的怪物 "${monId}"`);
      }
    }
    if (layer.bossId && !monsters[layer.bossId]) {
      errors.push(`layers["${key}"].bossId 引用不存在的首領 "${layer.bossId}"`);
    }
    if (layer.unlockCondition?.type === 'defeat_boss') {
      const targetId = layer.unlockCondition.targetId;
      if (!monsters[targetId]) {
        errors.push(`layers["${key}"].unlockCondition 引用不存在的首領 "${targetId}"`);
      }
    }
  }

  for (const [key, recipe] of Object.entries(recipes)) {
    if (recipe.id !== key) {
      errors.push(`recipes["${key}"].id (${recipe.id}) 與鍵名不符`);
    }
    if (!VALID_SKILL_IDS.includes(recipe.skillId)) {
      errors.push(`recipes["${key}"].skillId "${recipe.skillId}" 無效`);
    }
    if (!layers[recipe.layerId]) {
      errors.push(`recipes["${key}"].layerId 引用不存在的層界 "${recipe.layerId}"`);
    }
    if (!Number.isInteger(recipe.baseTimeMs) || recipe.baseTimeMs < 400) {
      errors.push(`recipes["${key}"].baseTimeMs 必須為 >= 400 的整數毫秒`);
    }
    const seenInputs = new Set();
    for (const input of recipe.inputs || []) {
      if (seenInputs.has(input.itemId)) {
        errors.push(`recipes["${key}"].inputs 重複原料 "${input.itemId}"，請合併數量`);
      }
      seenInputs.add(input.itemId);
      if (!items[input.itemId]) {
        errors.push(`recipes["${key}"].inputs 引用不存在的物品 "${input.itemId}"`);
      } else if (!items[input.itemId].stackable) {
        errors.push(`recipes["${key}"].inputs 原料 "${input.itemId}" 必須為可堆疊物品`);
      }
      if (!Number.isInteger(input.qty) || input.qty <= 0) {
        errors.push(`recipes["${key}"].inputs["${input.itemId}"].qty 必須為正整數`);
      }
    }
    for (const output of recipe.outputs || []) {
      if (!items[output.itemId]) {
        errors.push(`recipes["${key}"].outputs 引用不存在的物品 "${output.itemId}"`);
      }
      if (!Number.isInteger(output.qty) || output.qty <= 0) {
        errors.push(`recipes["${key}"].outputs["${output.itemId}"].qty 必須為正整數`);
      }
      if (typeof output.chance !== 'number' || output.chance <= 0 || output.chance > 1) {
        errors.push(`recipes["${key}"].outputs["${output.itemId}"].chance 必須介於 (0, 1]`);
      }
    }
  }

  for (const [key, monster] of Object.entries(monsters)) {
    if (monster.id !== key) {
      errors.push(`monsters["${key}"].id (${monster.id}) 與鍵名不符`);
    }
    if (!layers[monster.layerId]) {
      errors.push(`monsters["${key}"].layerId 引用不存在的層界 "${monster.layerId}"`);
    }
    if (!Number.isInteger(monster.respawnTimeMs) || monster.respawnTimeMs < 0) {
      errors.push(`monsters["${key}"].respawnTimeMs 必須為非負整數毫秒`);
    }
    if (monster.combatStyle && !VALID_COMBAT_STYLES.includes(monster.combatStyle)) {
      errors.push(`monsters["${key}"].combatStyle "${monster.combatStyle}" 無效`);
    }
    for (const drop of monster.drops || []) {
      if (!items[drop.itemId]) {
        errors.push(`monsters["${key}"].drops 引用不存在的物品 "${drop.itemId}"`);
      }
      if (drop.minQty > drop.maxQty || drop.minQty <= 0) {
        errors.push(`monsters["${key}"].drops["${drop.itemId}"] 數量區間無效`);
      }
      if (typeof drop.chance !== 'number' || drop.chance <= 0 || drop.chance > 1) {
        errors.push(`monsters["${key}"].drops["${drop.itemId}"].chance 必須介於 (0, 1]`);
      }
    }
  }

  return { valid: errors.length === 0, errors };
}

/**
 * 瀏覽器端非同步載入靜態 JSON 資料並自動驗證。
 * @param {string} baseUrl
 */
export async function loadGameDataBrowser(baseUrl = './data', version = '') {
  const qs = version ? `?v=${encodeURIComponent(version)}` : '';
  const opts = { cache: 'no-cache' };
  const [layers, items, recipes, monsters] = await Promise.all([
    fetch(`${baseUrl}/layers.json${qs}`, opts).then((r) => {
      if (!r.ok) throw new Error(`無法載入 layers.json (${r.status})`);
      return r.json();
    }),
    fetch(`${baseUrl}/items.json${qs}`, opts).then((r) => {
      if (!r.ok) throw new Error(`無法載入 items.json (${r.status})`);
      return r.json();
    }),
    fetch(`${baseUrl}/recipes.json${qs}`, opts).then((r) => {
      if (!r.ok) throw new Error(`無法載入 recipes.json (${r.status})`);
      return r.json();
    }),
    fetch(`${baseUrl}/monsters.json${qs}`, opts).then((r) => {
      if (!r.ok) throw new Error(`無法載入 monsters.json (${r.status})`);
      return r.json();
    }),
  ]);

  const gameData = { layers, items, recipes, monsters };
  const check = validateGameData(gameData);
  if (!check.valid) {
    throw new Error(`靜態資料外鍵驗證失敗：\n- ${check.errors.join('\n- ')}`);
  }
  return gameData;
}
