import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateGameData } from '../data/dataLoader.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const dataDir = resolve(__dirname, '../data');

export function loadGameDataNode() {
  const loadJson = (name) => JSON.parse(readFileSync(resolve(dataDir, name), 'utf8'));
  return {
    layers: loadJson('layers.json'),
    items: loadJson('items.json'),
    recipes: loadJson('recipes.json'),
    monsters: loadJson('monsters.json'),
  };
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const gameData = loadGameDataNode();
  const result = validateGameData(gameData);
  if (!result.valid) {
    console.error('❌ 靜態資料驗證失敗：');
    for (const err of result.errors) {
      console.error(`  - ${err}`);
    }
    process.exit(1);
  }
  console.log(
    `✅ 靜態資料外鍵檢查通過：` +
      `層界 ${Object.keys(gameData.layers).length}、物品 ${Object.keys(gameData.items).length}、` +
      `配方 ${Object.keys(gameData.recipes).length}、怪物 ${Object.keys(gameData.monsters).length}`
  );
}
