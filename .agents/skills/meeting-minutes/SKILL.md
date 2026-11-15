---
name: meeting-minutes
description: >-
  Googleドライブまたはローカルの長時間音声ファイル（最大6時間）から、話者認識・声紋記憶（Speaker Memory）を用いて高精度な議事録を自動生成し、未知の話者の声紋登録および一括置換を行うスキル。ユーザーが「議事録を作成して」「音声を文字起こしして」「未知の話者Aを〇〇さんとして登録・記憶して」と依頼した際に使用する。
---

# 音声議事録作成・長時間階層要約・話者記憶スキル (meeting-minutes)

本スキルは、最大6時間に及ぶ長時間会議音声から、**声紋サンプルを用いた話者認識文字起こし**、**ハルシネーションを防ぐ階層型要約（Hierarchical Summarization）**、および**未知の話者の声紋記憶（Speaker Memory）**を一貫して実行するための標準ワークフローです。

作業を開始する前に、必ず以下のルールとテンプレートを確認してください。
- 文体・推測禁止ガードレール・用語辞書: [terminology-and-style.md](../../rules/terminology-and-style.md)
- 登録済み話者リスト: [speaker-memory.md](../../rules/speaker-memory.md)
- 議事録出力テンプレート: [minutes_template.md](./resources/minutes_template.md)

---

## モードA：議事録作成ワークフロー

ユーザーから音声ファイル（ローカルパス、GoogleドライブURL、ファイルID、またはGoogleドライブ上のファイル名）を指定して議事録作成を依頼された場合、以下の手順を順番に実行します。

### ステップ1：音声取得・分割・話者認識文字起こしの実行

[transcribe_pipeline.py](./scripts/transcribe_pipeline.py) を仮想環境（`.venv`）の Python で実行し、全文文字起こしファイル `minutes_output/raw_<ファイル名>.txt` を生成します。

```powershell
# 基本実行（ローカルパス / GoogleドライブURL / ファイルID / ドライブ内ファイル名 いずれも可）
.\.venv\Scripts\python.exe .agents/skills/meeting-minutes/scripts/transcribe_pipeline.py "<音声ソース>"

# 会議の参加メンバーが事前に分かっている場合（該当者の声紋のみを添付して認識精度を向上）
.\.venv\Scripts\python.exe .agents/skills/meeting-minutes/scripts/transcribe_pipeline.py "<音声ソース>" --members "田中,鈴木"

# 分割チャンク音声を削除せず保持したい場合
.\.venv\Scripts\python.exe .agents/skills/meeting-minutes/scripts/transcribe_pipeline.py "<音声ソース>" --keep-chunks
```

- **スクリプト内部の自動処理**:
  1. Googleドライブからの自動検索・ダウンロード（`audio_inbox/` へ保存）
  2. `ffmpeg` によるモノラル・16kHz・64kbps MP3変換および20分（1200秒）ごとのチャンク分割
  3. 50KB未満の無音チャンク自動スキップ（`[HH:MM:SS] （無音・休憩区間）` として記録）
  4. `minutes_output/chunks_<ファイル名>/chunk_XXX.txt` による途中再開（レジューム）と指数バックオフリトライ（最大3回）
  5. `speakers/speaker_profiles.json` と `speakers/samples/*.mp3` を用いた声紋照合および未登録話者の仮ID付与（`未知の話者A`, `未知の話者B`...）
  6. 全チャンク完了後の通しタイムスタンプ `[HH:MM:SS]` 付き全文結合（`minutes_output/raw_<ファイル名>.txt`）および一時ファイルのクリーンアップ

---

### ステップ2：文字数判定と階層型要約（Hierarchical Summarization）

出力された `minutes_output/raw_<ファイル名>.txt` の文字数を確認し、会議の長さに応じて以下のいずれかの方法で議事録を作成します。
要約・構造化フェーズでは、推論精度の高いモデル（`gemini-3.1-pro-preview` 等）の視点を活かし、**数値・固有名詞・決定事項・ToDo・発言者の意図**を一切漏らさず抽出してください。

#### パターン1：`raw_<ファイル名>.txt` が 20,000文字以下の場合（通常会議）
1. `minutes_output/raw_<ファイル名>.txt` の全文を読み込みます。
2. [minutes_template.md](./resources/minutes_template.md) の構成と [terminology-and-style.md](../../rules/terminology-and-style.md) のルールに従い、最終議事録を `minutes_output/YYYYMMDD_<会議名>.md` に出力します。

#### パターン2：`raw_<ファイル名>.txt` が 20,000文字を超える場合（1時間〜6時間の長時間会議）
長大なテキストを一度に要約すると、中盤の議論や細かい数値・ToDoが欠落（Lost in the Middle現象）します。**必ず以下の2段階の階層要約を実行してください。**

1. **フェーズ2-1：パート別中間要約の作成（`minutes_output/interim_<ファイル名>.md`）**
   - `raw_<ファイル名>.txt` 内の `--- Part X (HH:MM:SS - HH:MM:SS) ---`（20分〜1時間ブロック）ごとにテキストを読み込みます。
   - 各ブロックについて、以下の情報を省略せず抽出した「パート別中間要約」を作成し、`minutes_output/interim_<ファイル名>.md` に逐次保存（追記）します：
     - **対象時間帯**: `Part X [HH:MM:SS - HH:MM:SS]`
     - **議論されたトピックと背景**
     - **具体的な数値・固有名詞・条件・懸念事項（発言者名と `[HH:MM:SS]` 付き）**
     - **このパート内で合意・決定した事項（`[HH:MM:SS]` 付き）**
     - **発生したToDo・確認事項（担当者・期限・`[HH:MM:SS]` 付き）**
     - **未知の話者の代表的な発言抜粋とタイムスタンプ（12秒以上明瞭に話している箇所）**
   - ※ スクリプトの `--summarize` オプション（`.env` の `SUMMARY_MODEL="gemini-3.1-pro-preview"` を使用）を実行して自動生成させることも可能です。
2. **フェーズ2-2：全パート統合と最終議事録の出力（`minutes_output/YYYYMMDD_<会議名>.md`）**
   - 全パートの中間要約が揃った `minutes_output/interim_<ファイル名>.md` を読み込みます。
   - 会議全体を通して議論がどう進展し、最終的に何が決定したかを統合・構造化し、[minutes_template.md](./resources/minutes_template.md) と [terminology-and-style.md](../../rules/terminology-and-style.md) に沿った最終議事録を `minutes_output/YYYYMMDD_<会議名>.md` に出力します。

---

### ステップ3：Googleドライブへの自動アップロード（該当する場合）

ユーザーが `--upload` を希望した場合、または `.env` に `GDRIVE_OUTPUT_FOLDER_ID` が設定されている場合は、完成した最終議事録 `.md` をGoogleドライブへアップロードします。

```powershell
.\.venv\Scripts\python.exe .agents/skills/meeting-minutes/scripts/transcribe_pipeline.py --upload-file "minutes_output/YYYYMMDD_<会議名>.md"
```

---

### ステップ4：未知の話者の確認と声紋登録の提案

作成した議事録内に `未知の話者A`、`未知の話者B` などの未登録話者が含まれていた場合は、ユーザーへの完了報告時に必ず以下を提示してください。

1. 各未知の話者（`未知の話者A` 等）の**代表的なタイムスタンプ `[HH:MM:SS]`** と**発言抜粋**
2. 「**未知の話者A〜について、お名前と役職・所属を教えていただければ、該当箇所の音声から声紋（12秒）を切り出して記憶し、今回の議事録も実名に一括更新します**」という案内メッセージ

---

## モードB：話者記憶の登録・一括置換ワークフロー

ユーザーから「`未知の話者A` は〇〇さん（役職・所属）として記憶して」または「`00:15:20` の発言者を〇〇さんとして登録して」と指示された場合、以下の手順を実行します。

### ステップ1：`register_speaker.py` による声紋切り出しとメモリ登録

対象の元音声ファイル（`audio_inbox/<元音声ファイル>`）と、その話者が明瞭に話している開始時刻 `HH:MM:SS` を確認し、[register_speaker.py](./scripts/register_speaker.py) を実行します。

```powershell
# 基本実行（声紋12秒切り出し + speaker_profiles.json更新 + speaker-memory.md更新 + 議事録内の仮ID一括置換）
.\.venv\Scripts\python.exe .agents/skills/meeting-minutes/scripts/register_speaker.py `
  "audio_inbox/<元音声ファイル名>" `
  "<開始時刻 HH:MM:SS>" `
  "<氏名>" `
  "<役職・所属>" `
  "<声質や担当領域などの特徴メモ>" `
  --replace-id "未知の話者A"
```

- **スクリプトが行う処理**:
  1. `ffmpeg` で指定時刻から12秒間の音声をモノラル・16kHz・64kbpsのMP3として `speakers/samples/<氏名>.mp3` に切り出す。
  2. `speakers/speaker_profiles.json` に話者プロフィールを登録（既存の場合は更新）する。
  3. `.agents/rules/speaker-memory.md` を最新の話者リストで自動再生成する。
  4. `--replace-id`（例：`未知の話者A`）が指定された場合、直近（または指定ファイル）の `minutes_output/*.md` および `minutes_output/raw_*.txt` 内の `未知の話者A` を `<氏名>` へ安全に一括置換する。

### ステップ2：置換結果の確認と報告

1. 対象となる議事録ファイル（`minutes_output/YYYYMMDD_<会議名>.md`）および全文文字起こし（`minutes_output/raw_<ファイル名>.txt`）内の `未知の話者A` が正式な氏名（および参加者欄では `氏名（役職・所属）`）に正しく更新されていることを確認します（必要に応じて `edit_file` で参加者一覧の役職表記や未知の話者セクションを整えます）。
2. Googleドライブ連携を使用している場合は、更新後の議事録を再度アップロードします。
3. ユーザーに声紋登録の完了（`speakers/samples/<氏名>.mp3`）と議事録の実名更新結果を報告します。

