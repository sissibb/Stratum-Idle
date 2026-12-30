# Stratum-Idle

《層界拾荒錄》（Stratum Idle）— 純介面數值掛機 RPG（Melvor-like），垂直深淵探勘 × 魔導工藝自動化。

V0.1 MVP：第 1 層「淺層苔林」完整閉環——地質勘探、生態採集、精煉鍛造、營地烹飪、深淵探索，
擊敗守門首領「苔甲巨蟹」解鎖第 2 層標記。規格見 `v0_1_mvp.md`。

## 執行

需要本地 HTTP 伺服器（瀏覽器不允許 `file://` 載入 ES Modules 與 JSON）：

- Windows：執行 `start.bat`（http://localhost:8085）
- 或 `python -m http.server 8085` 後開啟瀏覽器

進度自動存於瀏覽器 localStorage，支援 Base64 匯出／匯入與離線結算（上限 24 小時）。

## 開發

```sh
npm run validate   # 靜態資料外鍵檢查
npm test           # 引擎單元測試（node --test）
```

目錄：`data/` 靜態資料表、`engine/` 純邏輯核心、`state/` 狀態與存檔、`ui/` 渲染層。
