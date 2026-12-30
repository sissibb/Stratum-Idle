# 《層界拾荒錄》（Stratum Idle）V0.1 MVP 開發規格書

## 1. 專案總覽
* **遊戲類型**：純介面數值掛機 RPG（Melvor-like）
* **核心題材**：垂直深淵探勘 × 魔導工藝自動化
* **目標平台**：網頁瀏覽器（PC／手機響應式，純前端本地存檔）
* **長線特色（預留擴充欄位）**：
  1. **層界環境門檻**（V0.2）：各層具環境減益，需靠生活技能拉高抗性。
  2. **「1 主線 ＋ 輔助魔偶」雙軌掛機**（V0.3）：消耗晶核維持背景產線。
  3. **輕量化詞綴與古物回收槽**（V0.4）：拆解溢出裝備洗鍊詞綴。

---

## 2. V0.1 MVP 範圍與驗收標準（Definition of Done）
**目標**：完成第 1 層「淺層苔林」的完整玩法閉環，無美術依賴，純 UI 卡片與進度條驅動。

* **開放技能**：地質勘探（`mining`）、生態採集（`foraging`）、精煉鍛造（`smithing`）、營地烹飪（`cooking`）、深淵探索（`combat`）。
* **驗收標準**：
  - [ ] 玩家可從空手開始，透過採集 → 鍛造裝備 → 烹煮口糧 → 掛機刷怪，於 30 分鐘內擊敗第 1 層守門首領「苔甲巨蟹」並解鎖第 2 層標記。
  - [ ] 倉庫容量計算正確（穿戴中裝備不佔格；消耗完原料時不發生滿倉加工死鎖）。
  - [ ] 支援 `localStorage` 自動存檔、手動匯出／匯入 Base64 存檔，重整頁面進度不遺失。
  - [ ] 支援離線進度結算（上限 24 小時），具備系統時間回撥防呆與離線資源守恆（無負數庫存）。

---

## 3. 目錄架構規劃

```text
stratum-idle/
├── data/                  # 純靜態設定表（唯讀 JSON / JS）
│   ├── layers.json        # 層界定義、環境門檻、解鎖條件
│   ├── items.json         # 素材、口糧、裝備定義
│   ├── recipes.json       # 採集與加工統一配方表
│   └── monsters.json      # 普通怪與守門首領面板、掉落表
├── engine/                # 純邏輯核心（無 DOM 依賴，支援注入 rng 測試）
│   ├── actionRunner.js    # 線上 tick、倉庫守恆、經驗與熟練度、面板推導
│   ├── combatEngine.js    # 戰鬥迴圈、自動進食、首領解鎖判定
│   └── offlineCalc.js     # O(1) 技能離線結算與確定性戰鬥外推
├── state/                 # 狀態與持久化
│   ├── store.js           # 單一資料來源（Single Source of Truth）
│   └── saveManager.js     # LocalStorage 讀寫、Base64 匯入匯出、版本遷移
└── ui/                    # 純渲染層（頂部狀態列、左側選單、中央主視窗、離線彈窗）
```

---

## 4. 核心數值公式與演算法守則

### 4.1 基礎公式
* **升級所需經驗**（等級上限 $L_{\max} = 99$）：
  $$\text{XP}_{\text{next}}(L) = \lfloor 80 \cdot L^{1.35} + 40 \cdot 1.095^{L} \rfloor$$
* **單次動作時間**（毫秒，下限 $400\text{ ms}$）：
  $$T_{\text{action}} = \max(400,\; T_{\text{base}} \cdot (1 - B_{\text{mastery}} - B_{\text{gear}} - B_{\text{potion}}))$$
* **基礎單擊傷害**：
  $$\text{Damage} = \max(1,\; \text{Attack} - \lfloor 0.5 \cdot \text{Defense} \rfloor)$$
* **熟練度公共池**：每次完成動作，額外將單項熟練度經驗的 $25\%$ 注入該技能的 `masteryPoolXp`。

### 4.2 引擎防呆與邊界規則
1. **時間單位統一**：所有計時器與耗時皆使用整數毫秒（`Ms`）。
2. **衍生屬性不入檔**：總攻擊、防禦、最大生命與抗性皆由等級與裝備即時推導，不寫入存檔。
3. **倉庫格數守恆**：
   * `stackables` 中每個數量 $> 0$ 的獨立 `itemId` 佔 1 格；歸零時立刻刪除該鍵。
   * `equipmentInstances` 中未穿戴的每件實例各佔 1 格；穿在身上的不佔格。
   * 加工前檢查容量時，須扣除「本輪剛好耗盡原料而釋出的格數」，避免滿倉死鎖。
4. **離線結算策略**：
   * **時鐘回撥**：若 `nowMs < lastSavedAt`，離線時間歸零且不倒扣進度。
   * **生活技能**：取 `min(時間上限次數, 原料上限次數, 裝備格位上限次數)` 進行 $O(1)$ 結算；機率掉落於次數 $\le 200$ 採精確抽樣，$> 200$ 採常態近似二項分佈。
   * **離線戰鬥**：先模擬 10 場戰鬥取得平均單殺耗時與平均承傷，換算口糧可支撐的安全擊殺數；若怪物單擊最高傷害高於自動進食安全線，則觸發自動撤退（`retreated: true`）避免離線暴斃。

---

## 5. V0.1 靜態資料規格（JSON 範例）

### 5.1 `layers.json`
```json
{
  "layer_1": {
    "id": "layer_1",
    "order": 1,
    "name": "淺層苔林",
    "unlockCondition": null,
    "hazard": { "type": "none", "requirement": 0, "damagePctPerSec": 0 },
    "monsterIds": ["mon_moss_slime"],
    "bossId": "boss_moss_crab"
  },
  "layer_2": {
    "id": "layer_2",
    "order": 2,
    "name": "硫磺熔洞",
    "unlockCondition": { "type": "defeat_boss", "targetId": "boss_moss_crab" },
    "hazard": { "type": "heat", "requirement": 25, "damagePctPerSec": 0.03 },
    "monsterIds": [],
    "bossId": ""
  }
}
```

### 5.2 `items.json`（節錄）
```json
{
  "ore_crude_iron": {
    "id": "ore_crude_iron",
    "name": "粗鐵礦",
    "category": "material",
    "subCategory": "ore",
    "tier": 1,
    "stackable": true,
    "sellPrice": 4
  },
  "food_moss_stew": {
    "id": "food_moss_stew",
    "name": "菌菇燉湯",
    "category": "consumable",
    "subCategory": "food",
    "tier": 1,
    "stackable": true,
    "sellPrice": 12,
    "consumable": { "healAmount": 35, "buff": null }
  },
  "eq_crude_iron_sword": {
    "id": "eq_crude_iron_sword",
    "name": "粗鐵短劍",
    "category": "equipment",
    "subCategory": "weapon",
    "tier": 1,
    "stackable": false,
    "sellPrice": 40,
    "equipment": {
      "slot": "weapon",
      "stats": { "attack": 12, "defense": 0, "maxHp": 0, "attackSpeedMs": 2200 },
      "hazardResist": {},
      "maxAffixes": 0
    }
  }
}
```

### 5.3 `recipes.json`（採集與加工統一格式）
```json
{
  "mine_crude_iron": {
    "id": "mine_crude_iron",
    "skillId": "mining",
    "layerId": "layer_1",
    "name": "開採粗鐵礦脈",
    "reqLevel": 1,
    "baseTimeMs": 3000,
    "xp": 15,
    "masteryXp": 10,
    "inputs": [],
    "outputs": [{ "itemId": "ore_crude_iron", "qty": 1, "chance": 1.0 }]
  },
  "smith_crude_iron_sword": {
    "id": "smith_crude_iron_sword",
    "skillId": "smithing",
    "layerId": "layer_1",
    "name": "鍛造粗鐵短劍",
    "reqLevel": 1,
    "baseTimeMs": 4000,
    "xp": 35,
    "masteryXp": 25,
    "inputs": [
      { "itemId": "ore_crude_iron", "qty": 4 },
      { "itemId": "wood_moss", "qty": 2 }
    ],
    "outputs": [{ "itemId": "eq_crude_iron_sword", "qty": 1, "chance": 1.0 }]
  }
}
```

### 5.4 `monsters.json`
```json
{
  "mon_moss_slime": {
    "id": "mon_moss_slime",
    "layerId": "layer_1",
    "name": "苔蘚史萊姆",
    "isBoss": false,
    "stats": { "maxHp": 60, "attack": 7, "defense": 2, "attackSpeedMs": 2600, "accuracy": 0.85 },
    "respawnTimeMs": 1500,
    "combatXp": 22,
    "goldRange": [4, 9],
    "drops": [
      { "itemId": "mat_glow_shroom", "minQty": 1, "maxQty": 2, "chance": 0.5 },
      { "itemId": "ore_crude_iron", "minQty": 1, "maxQty": 1, "chance": 0.25 }
    ]
  },
  "boss_moss_crab": {
    "id": "boss_moss_crab",
    "layerId": "layer_1",
    "name": "苔甲巨蟹",
    "isBoss": true,
    "stats": { "maxHp": 280, "attack": 18, "defense": 6, "attackSpeedMs": 2800, "accuracy": 0.9 },
    "respawnTimeMs": 3000,
    "combatXp": 120,
    "goldRange": [35, 60],
    "drops": [
      { "itemId": "mat_crab_shell", "minQty": 1, "maxQty": 2, "chance": 1.0 },
      { "itemId": "eq_moss_vest", "minQty": 1, "maxQty": 1, "chance": 0.2 }
    ]
  }
}
```

### 5.5 `saveState.json`（存檔骨架）
```json
{
  "saveVersion": 1,
  "meta": { "createdAt": 0, "lastSavedAt": 0, "totalPlayTimeMs": 0 },
  "progression": { "gold": 0, "unlockedLayers": ["layer_1"], "defeatedBosses": [] },
  "skills": {
    "mining": { "level": 1, "xp": 0, "masteryPoolXp": 0, "mastery": {} },
    "foraging": { "level": 1, "xp": 0, "masteryPoolXp": 0, "mastery": {} },
    "smithing": { "level": 1, "xp": 0, "masteryPoolXp": 0, "mastery": {} },
    "cooking": { "level": 1, "xp": 0, "masteryPoolXp": 0, "mastery": {} },
    "combat": { "level": 1, "xp": 0, "masteryPoolXp": 0, "mastery": {} }
  },
  "inventory": {
    "capacity": 40,
    "nextEquipUid": 1,
    "stackables": {},
    "equipmentInstances": {}
  },
  "player": {
    "hp": 100,
    "equipped": { "weapon": null, "head": null, "body": null, "hands": null, "feet": null, "accessory": null },
    "foodSlot": { "itemId": null, "autoEatThreshold": 0.4 },
    "potionSlot": { "itemId": null, "remainingCharges": 0 }
  },
  "activeAction": {
    "type": "idle",
    "skillId": null,
    "recipeId": null,
    "monsterId": null,
    "progressMs": 0,
    "combatState": null
  },
  "golems": [],
  "settings": { "offlineCapHours": 24, "autoRetreatOnLowFood": true }
}
```

---

## 6. 開發任務清單（V0.1 MVP Checklist）

### Phase 1：資料層與靜態驗證
- [ ] 建立 `data/` 目錄與第 1 層完整 `layers.json`、`items.json`、`recipes.json`、`monsters.json`。
- [ ] 撰寫啟動時外鍵檢查腳本（驗證所有 `itemId`、`layerId` 引用完整性）。

### Phase 2：核心引擎與單元測試
- [ ] 實作 `engine/actionRunner.js`（經驗升級、熟練度、倉庫格數與防死鎖判定、`tickSkillAction`、面板推導）。
- [ ] 實作 `engine/combatEngine.js`（獨立攻速讀條、自動進食門檻、掉落結算、首領擊敗與層界解鎖）。
- [ ] 實作 `engine/offlineCalc.js`（24h 上限、時間回撥防呆、技能 $O(1)$ 結算、戰鬥 10 場樣本安全外推）。
- [ ] 補齊單元測試：滿倉加工邊界、原料不足自動停機、時間回撥歸零、離線口糧耗盡自動撤退。

### Phase 3：存檔與前端介面
- [ ] 實作 `state/store.js` 與 `state/saveManager.js`（自動定時存檔、Base64 匯入／匯出）。
- [ ] 實作三區段純介面 UI（頂部進度狀態列、左側技能導覽、中央卡片／戰鬥視窗）。
- [ ] 實作離線回歸結算彈窗（顯示離線時長、產出／消耗摘要、升級與解鎖提示）。

---

## 7. 後續版本規劃（Roadmap）
* **V0.2 環境與鍊金**：開放第 2 層「硫磺熔洞」、環境減益扣血、秘藥鍊金、藥水槽與熟練度加成。
* **V0.3 魔偶自動化**：開放第 3 層「齒輪廢都」、魔導工程、輔助魔偶槽位與雙軌離線資源守恆。
* **V0.4 遺物與流派**：開放第 4～5 層、遺跡打撈、古物解析（裝備拆解回收槽）與詞綴洗鍊。
* **V1.0 終局打磨**：無盡裂隙自選詞條副本、成就與統計頁、全期數值平衡。