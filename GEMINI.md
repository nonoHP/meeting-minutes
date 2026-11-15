# 音声議事録自動生成システム ワークスペース憲法 (GEMINI.md)

本ワークスペースは、**Googleドライブ上の長時間音声（最大6時間）から、話者認識・声紋記憶（Speaker Memory）を用いて高精度な議事録を自動生成するシステム**です。AIエージェント（Antigravity）は以下の原則・仕様を厳守して運用および開発を行ってください。

---

## 1. ディレクトリ・ファイル構成

```text
.
├── GEMINI.md                                      # ワークスペース全体の開発・運用ルール（本ファイル）
├── .env                                           # 環境変数設定（Git管理外）
├── .env.example                                   # 環境変数テンプレート
├── .gitignore                                     # Git除外設定
├── credentials.json                               # Google Drive OAuth クライアントシークレット（Git管理外）
├── token.json                                     # Google Drive OAuth トークンキャッシュ（Git管理外）
├── .agents/
│   ├── rules/
│   │   ├── terminology-and-style.md               # 議事録の文体・推測禁止ガードレール・用語補正辞書
│   │   └── speaker-memory.md                      # 登録済み話者リスト（register_speaker.pyにより自動更新）
│   └── skills/
│       └── meeting-minutes/
│           ├── SKILL.md                           # 議事録作成・長時間階層要約・話者登録の完全ワークフロー
│           ├── resources/
│           │   └── minutes_template.md            # 議事録出力標準テンプレート
│           └── scripts/
│               ├── transcribe_pipeline.py         # 音声取得・20分分割・声紋照合文字起こし・Drive保存スクリプト
│               └── register_speaker.py            # 声紋切り出し（12秒）・話者記憶登録・一括置換スクリプト
├── speakers/
│   ├── speaker_profiles.json                      # 話者メタデータ管理JSON
│   └── samples/                                   # 話者ごとの12秒声紋サンプル（モノラル16kHz/64kbps MP3）
├── audio_inbox/                                   # ダウンロード済み音声および一時分割チャンク格納先
└── minutes_output/                                # 文字起こし（raw_*.txt）、中間要約（interim_*.md）、完成議事録（*.md）
```

---

## 2. モデル運用・アーキテクチャ方針

1. **最新SDKの使用徹底**
   - Gemini API の呼び出しには必ず最新の `google-genai` SDK（`from google import genai` / `from google.genai import types`）を使用すること。旧 `google-generativeai` パッケージは使用禁止とする。
2. **フェーズ別の最適モデル分担**
   - **音声文字起こし・話者分離フェーズ（`transcribe_pipeline.py`）**:
     - `.env` の `TRANSCRIBE_MODEL`（デフォルト: `gemini-3.1-flash-lite`）を使用。
     - 最大6時間の音声を20分（1200秒）ごとの軽量MP3（モノラル・16kHz・64kbps）に分割し、登録済み話者の声紋サンプル（`speakers/samples/*.mp3`）と共にマルチモーダル入力して高精度な話者分離を行う。
   - **要約・議事録構造化フェーズ（エージェント または 要約処理）**:
     - 推論精度の高いモデル（`gemini-3.1-pro-preview` 等の視点）を活かし、2万文字を超える長時間会議では必ず「パート別中間要約（`interim_<ファイル名>.md`）→ 最終統合議事録（`YYYYMMDD_<会議名>.md`）」の**階層型要約（Hierarchical Summarization）**を実施し、数値・固有名詞・決定事項・ToDoの取りこぼしを防ぐ。

---

## 3. 開発・運用ルール

1. **Python仮想環境（`.venv`）の厳守**
   - スクリプト実行やパッケージ管理は必ずワークスペース直下の `.venv` を使用すること。
   - Windows環境実行例: `.\.venv\Scripts\python.exe .agents/skills/meeting-minutes/scripts/transcribe_pipeline.py ...`
2. **文字コード保護（UTF-8 BOMなし）**
   - すべてのスクリプト、Markdown、JSON、テキストファイルは常に `encoding="utf-8"`（BOMなし）で読み書きすること。
   - PowerShellの `>` や `Set-Content` による直接リダイレクトは文字化けの原因となるため厳禁とする。
3. **推測・ハルシネーションの絶対禁止**
   - 音声や文字起こしテキストに存在しない数値、決定事項、担当者、期限を推測で補完してはならない。
   - 無音区間（50KB未満のチャンク等）は自動的に `[HH:MM:SS] （無音・休憩区間）` としてスキップし、AIによる幻聴テキスト生成を防止する。
4. **リソースと機密情報の管理**
   - Gemini File API にアップロードした音声チャンクや声紋ファイルは、処理終了後に必ず `client.files.delete()` でクラウド上から削除すること。
   - `.env`、`credentials.json`、`token.json` は絶対にコミット・外部公開しないこと。

