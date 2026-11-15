# AI音声議事録スタジオ (Meeting Minutes Studio)

**Googleドライブまたはローカルの長時間音声（最大6時間）から、話者認識・声紋記憶（Speaker Memory）と Gemini 4 Hydrogen を用いて高精度な議事録を自動生成するシステム**

🌐 **公開Webサイト (GitHub Pages)**: https://nonohp.github.io/meeting-minutes/

---

## 主な機能

1. **Gemini 4 Hydrogen (`gemini-4-hydrogen`) による高速・高精度な話者認識＆階層型要約**
   - Web画面上で `gemini-4-hydrogen` / `gemini-4-argon` / `gemini-4-carbon` / `gemini-3.8-flash` / `gemini-3.1-flash-lite` 等を自由に切り替え可能。
2. **最大6時間音声対応（20分自動分割・無音スキップ・途中再開レジューム）**
   - 音声を20分（1200秒）ごとの軽量モノラル16kHzチャンクへ自動分割。
   - 無音区間（50KB未満または極小音量）はAIのハルシネーション防止のため自動スキップし `[HH:MM:SS] （無音・休憩区間）` として記録。
   - チャンク単位で途中保存されるため、万一中断しても続きのチャンクから再開可能。
3. **話者記憶 (Speaker Memory) ＆ 12秒声紋切り出し**
   - 音声の指定タイムスタンプ `[HH:MM:SS]` から12秒間の声紋サンプルを切り出して記憶。
   - 次回以降の文字起こし時に参加メンバーの声紋を同時入力して実名で識別。
   - 未登録の話者は `未知の話者A`、`未知の話者B` として一貫して区別し、完了後にワンクリックで声紋登録＆議事録内の仮IDを実名へ一括置換可能。
4. **長時間会議の2段階階層型要約（Hierarchical Summarization）**
   - 文字起こしが2万文字を超える場合は、自動的に「Part別中間要約 (`interim_*.md`) → 最終統合議事録 (`YYYYMMDD_*.md`)」の2段階要約を実行し、数値・固有名詞・決定事項・ToDoの取りこぼしを防止。
5. **Googleドライブ連携（読取＆自動保存）**
   - ドライブ共有URL / ファイルID / ファイル名（部分一致検索）からの音声読み込みと、完成した議事録 `.md` のGoogleドライブへのワンクリック保存に対応。
6. **Web版（ブラウザ完結）と Python CLI 版のハイブリッド構成**
   - ブラウザだけで完結する React Web アプリ（`src/`）と、ローカルの `ffmpeg` + Python 仮想環境で動作する CLI スクリプト（`.agents/skills/meeting-minutes/scripts/`）の両方を同梱。
