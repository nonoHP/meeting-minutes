# 音声議事録自動生成システム 開発ルール

> [!IMPORTANT]
> 本ワークスペースの全体仕様・詳細手順はルートの `GEMINI.md`、専門ルールは `.agents/rules/`、実行手順は `.agents/skills/meeting-minutes/SKILL.md` を正本とします。

## 運用方針
- **Python 仮想環境**: スクリプト実行・パッケージ管理は必ずワークスペース直下の `.venv` を使用すること。
- **最新 SDK**: Gemini API は `google-genai` のみ使用すること（旧 `google-generativeai` 禁止）。
- **推測禁止**: 音声・文字起こしにない数値・決定事項・担当者・期限を推測で補完しないこと。
- **機密情報保護**: `.env`、`credentials.json`、`token.json` は絶対にコミット・公開しないこと。
- **文字コード**: すべてのテキストファイルは UTF-8（BOMなし）で保存すること。
