#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
register_speaker.py
会議音声の指定タイムスタンプから12秒間の声紋サンプルを切り出し、
speakers/speaker_profiles.json および .agents/rules/speaker-memory.md を自動更新するスクリプト。

主な機能:
1. 引数: <元音声パス> <開始時刻 HH:MM:SS> <氏名> [役職・所属] [特徴メモ]
2. ffmpeg で指定時刻から12秒間の声紋サンプルを speakers/samples/<氏名>.mp3（モノラル16kHz/64kbps）として切り出し
3. speakers/speaker_profiles.json に話者情報を登録・更新（UTF-8 BOMなし）
4. .agents/rules/speaker-memory.md（フロントマター trigger: model_decision 付き）を自動生成・更新
5. オプション --replace-id 指定時、minutes_output/ 内の議事録（*.md）および全文文字起こし（raw_*.txt）内の仮ID（例: 未知の話者A）を正式な氏名へ一括置換
"""

import argparse
import datetime
import json
import re
import subprocess
import sys
from pathlib import Path
from typing import Any, Dict, List, Optional

# ==============================================================================
# パス・定数定義
# ==============================================================================
SCRIPT_DIR = Path(__file__).resolve().parent
PROJECT_ROOT = SCRIPT_DIR.parents[3]

AUDIO_INBOX_DIR = PROJECT_ROOT / "audio_inbox"
MINUTES_OUTPUT_DIR = PROJECT_ROOT / "minutes_output"
SPEAKERS_DIR = PROJECT_ROOT / "speakers"
SPEAKER_PROFILES_PATH = SPEAKERS_DIR / "speaker_profiles.json"
SPEAKER_SAMPLES_DIR = SPEAKERS_DIR / "samples"
SPEAKER_MEMORY_MD_PATH = PROJECT_ROOT / ".agents" / "rules" / "speaker-memory.md"

DEFAULT_SAMPLE_DURATION_SEC = 12


# ==============================================================================
# ユーティリティ関数
# ==============================================================================
def log_info(msg: str) -> None:
    now = datetime.datetime.now().strftime("%Y-%m-%d %H:%M:%S")
    print(f"[{now}] [INFO] {msg}", flush=True)


def log_warn(msg: str) -> None:
    now = datetime.datetime.now().strftime("%Y-%m-%d %H:%M:%S")
    print(f"[{now}] [WARN] {msg}", file=sys.stderr, flush=True)


def log_error(msg: str) -> None:
    now = datetime.datetime.now().strftime("%Y-%m-%d %H:%M:%S")
    print(f"[{now}] [ERROR] {msg}", file=sys.stderr, flush=True)


def normalize_timestamp(ts_str: str) -> str:
    """
    開始時刻（HH:MM:SS, MM:SS, または秒数、角括弧付き [00:12:34] など）を検証し、
    ffmpeg に渡せる HH:MM:SS 形式に正規化する。
    """
    cleaned = ts_str.strip().strip("[]()")
    # HH:MM:SS
    m_hms = re.match(r"^(\d{1,2}):(\d{1,2}):(\d{1,2}(?:\.\d+)?)$", cleaned)
    if m_hms:
        h, m, s = int(m_hms.group(1)), int(m_hms.group(2)), float(m_hms.group(3))
        total_sec = h * 3600 + m * 60 + s
        return format_hms_float(total_sec)

    # MM:SS
    m_ms = re.match(r"^(\d{1,3}):(\d{1,2}(?:\.\d+)?)$", cleaned)
    if m_ms:
        m, s = int(m_ms.group(1)), float(m_ms.group(2))
        total_sec = m * 60 + s
        return format_hms_float(total_sec)

    # 秒数のみ
    m_sec = re.match(r"^(\d+(?:\.\d+)?)$", cleaned)
    if m_sec:
        total_sec = float(m_sec.group(1))
        return format_hms_float(total_sec)

    raise ValueError(
        f"開始時刻の形式が不正です: '{ts_str}'。'HH:MM:SS'（例: 00:15:30）または 'MM:SS' 形式で指定してください。"
    )


def format_hms_float(total_seconds: float) -> str:
    total_seconds = max(0.0, total_seconds)
    hours = int(total_seconds // 3600)
    minutes = int((total_seconds % 3600) // 60)
    seconds = total_seconds - (hours * 3600 + minutes * 60)
    if abs(seconds - round(seconds)) < 1e-3:
        return f"{hours:02d}:{minutes:02d}:{int(round(seconds)):02d}"
    return f"{hours:02d}:{minutes:02d}:{seconds:05.2f}"


def sanitize_filename_component(name: str) -> str:
    """氏名等をファイル名として安全な文字列に整形する。"""
    sanitized = re.sub(r'[\\/:*?"<>|]+', "_", name.strip())
    return sanitized or "speaker"


def resolve_audio_path(audio_arg: str) -> Path:
    """
    指定された元音声パスを解決する（カレント基準、プロジェクトルート基準、audio_inbox/ 基準の順に探索）。
    """
    candidates = [
        Path(audio_arg),
        PROJECT_ROOT / audio_arg,
        AUDIO_INBOX_DIR / audio_arg,
    ]
    for p in candidates:
        if p.exists() and p.is_file():
            return p.resolve()

    raise FileNotFoundError(
        f"元音声ファイルが見つかりません: '{audio_arg}'\n"
        f"確認したパス: {[str(c) for c in candidates]}"
    )


# ==============================================================================
# 1. ffmpeg による12秒声紋サンプルの切り出し
# ==============================================================================
def extract_voice_sample(
    source_audio: Path,
    start_hms: str,
    speaker_name: str,
    duration_sec: int = DEFAULT_SAMPLE_DURATION_SEC,
) -> Path:
    """
    ffmpeg を用いて指定時刻から duration_sec 秒間（デフォルト12秒）の声紋サンプルを
    speakers/samples/<氏名>.mp3（モノラル・16kHz・64kbps）として切り出す。
    """
    SPEAKER_SAMPLES_DIR.mkdir(parents=True, exist_ok=True)
    safe_name = sanitize_filename_component(speaker_name)
    output_sample_path = SPEAKER_SAMPLES_DIR / f"{safe_name}.mp3"

    cmd = [
        "ffmpeg",
        "-y",
        "-ss",
        start_hms,
        "-i",
        str(source_audio),
        "-t",
        str(duration_sec),
        "-vn",
        "-ac",
        "1",  # モノラル
        "-ar",
        "16000",  # 16kHz
        "-b:a",
        "64k",  # 64kbps
        str(output_sample_path),
    ]

    log_info(
        f"声紋サンプルを切り出し中: {source_audio.name} (開始: {start_hms}, 長さ: {duration_sec}秒) -> {output_sample_path}"
    )
    try:
        proc = subprocess.run(
            cmd,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            encoding="utf-8",
            errors="replace",
        )
    except FileNotFoundError as e:
        raise RuntimeError(
            "ffmpeg がインストールされていないか、システムの PATH に含まれていません。"
        ) from e

    if proc.returncode != 0:
        raise RuntimeError(f"ffmpeg による声紋切り出しに失敗しました:\n{proc.stderr}")

    if not output_sample_path.exists() or output_sample_path.stat().st_size == 0:
        raise RuntimeError(
            f"切り出された声紋ファイルが空です。指定した開始時刻 ({start_hms}) が音声の再生時間を超えていないか確認してください。"
        )

    log_info(
        f"声紋サンプル保存完了: {output_sample_path} ({output_sample_path.stat().st_size / 1024:.1f} KB)"
    )
    return output_sample_path


# ==============================================================================
# 2. speakers/speaker_profiles.json の登録・更新
# ==============================================================================
def update_speaker_profiles_json(
    speaker_name: str,
    role: str,
    notes: str,
    sample_path: Path,
    source_audio: Path,
    start_hms: str,
) -> List[Dict[str, Any]]:
    """
    speakers/speaker_profiles.json に話者情報を登録または上書き更新する。
    """
    SPEAKERS_DIR.mkdir(parents=True, exist_ok=True)
    profiles: List[Dict[str, Any]] = []

    if SPEAKER_PROFILES_PATH.exists():
        try:
            raw = SPEAKER_PROFILES_PATH.read_text(encoding="utf-8").strip()
            if raw:
                profiles = json.loads(raw)
        except Exception as e:
            log_warn(f"既存の speaker_profiles.json の解析に失敗したため新規作成します: {e}")
            profiles = []

    try:
        rel_sample = sample_path.resolve().relative_to(PROJECT_ROOT.resolve()).as_posix()
    except ValueError:
        rel_sample = str(sample_path.resolve())

    try:
        rel_source = source_audio.resolve().relative_to(PROJECT_ROOT.resolve()).as_posix()
    except ValueError:
        rel_source = source_audio.name

    now_iso = datetime.datetime.now().astimezone().isoformat(timespec="seconds")

    new_entry: Dict[str, Any] = {
        "name": speaker_name.strip(),
        "role": role.strip() if role else "",
        "notes": notes.strip() if notes else "",
        "sample_file": rel_sample,
        "source_audio": rel_source,
        "source_timestamp": start_hms,
        "updated_at": now_iso,
    }

    updated = False
    for idx, existing in enumerate(profiles):
        if str(existing.get("name", "")).strip() == new_entry["name"]:
            # 既存の role や notes が空で今回指定されていない場合は既存値を維持
            if not new_entry["role"] and existing.get("role"):
                new_entry["role"] = existing["role"]
            if not new_entry["notes"] and existing.get("notes"):
                new_entry["notes"] = existing["notes"]
            profiles[idx] = new_entry
            updated = True
            log_info(f"既存の話者プロフィールを更新しました: {new_entry['name']}")
            break

    if not updated:
        profiles.append(new_entry)
        log_info(f"新規話者プロフィールを登録しました: {new_entry['name']}")

    SPEAKER_PROFILES_PATH.write_text(
        json.dumps(profiles, ensure_ascii=False, indent=2) + "\n",
        encoding="utf-8",
    )
    log_info(f"話者プロフィールJSONを保存しました: {SPEAKER_PROFILES_PATH} (登録数: {len(profiles)}名)")
    return profiles


# ==============================================================================
# 3. .agents/rules/speaker-memory.md の自動生成・更新
# ==============================================================================
def regenerate_speaker_memory_markdown(profiles: List[Dict[str, Any]]) -> Path:
    """
    .agents/rules/speaker-memory.md をフロントマター (trigger: model_decision) 付きで自動生成・更新する。
    """
    SPEAKER_MEMORY_MD_PATH.parent.mkdir(parents=True, exist_ok=True)

    lines: List[str] = [
        "---",
        "trigger: model_decision",
        "description: 議事録作成や話者識別・話者登録を行う際に参照する、登録済み話者（声紋サンプル・役職・特徴）の一覧。",
        "---",
        "",
        "# 登録済み話者メモリ (Speaker Memory)",
        "",
        "このファイルは `.agents/skills/meeting-minutes/scripts/register_speaker.py` によって自動生成・更新されます。",
        "議事録作成時の参加者特定や、発言者の役職・背景理解に活用してください。",
        "",
        "## 登録済み話者一覧",
        "",
    ]

    if not profiles:
        lines.extend(
            [
                "現在、登録済みの話者はいません（0名）。",
                "",
                "| 氏名 | 役職・所属 | 特徴・備考 | 声紋サンプルパス | 登録・更新日時 |",
                "| :--- | :--- | :--- | :--- | :--- |",
                "| （未登録） | - | - | - | - |",
            ]
        )
    else:
        lines.extend(
            [
                f"現在、**{len(profiles)}名** の話者が声紋登録されています。",
                "",
                "| 氏名 | 役職・所属 | 特徴・備考 | 声紋サンプルパス | 登録・更新日時 |",
                "| :--- | :--- | :--- | :--- | :--- |",
            ]
        )
        for p in profiles:
            name = str(p.get("name", "")).replace("|", "｜")
            role = str(p.get("role", "") or "-").replace("|", "｜")
            notes = str(p.get("notes", "") or "-").replace("|", "｜")
            sample = str(p.get("sample_file", "")).replace("|", "｜")
            updated_at = str(p.get("updated_at", "-")).replace("|", "｜")
            lines.append(f"| **{name}** | {role} | {notes} | `{sample}` | {updated_at} |")

    lines.extend(
        [
            "",
            "---",
            "*新しい話者を登録・更新するには、`register_speaker.py` を実行してください。*",
            "",
        ]
    )

    SPEAKER_MEMORY_MD_PATH.write_text("\n".join(lines), encoding="utf-8")
    log_info(f"ルールファイルを自動更新しました: {SPEAKER_MEMORY_MD_PATH}")
    return SPEAKER_MEMORY_MD_PATH


# ==============================================================================
# 4. 議事録・文字起こしファイル内の未知の話者ID一括置換（モードB連動）
# ==============================================================================
def replace_unknown_speaker_in_outputs(
    unknown_id: str,
    speaker_name: str,
    role: str = "",
    target_files: Optional[List[Path]] = None,
) -> List[Path]:
    """
    minutes_output/ 内の直近の議事録 (*.md) および全文文字起こし (raw_*.txt, interim_*.md) 内の
    `未知の話者X` を正式な氏名へ一括置換する。
    """
    if not MINUTES_OUTPUT_DIR.exists():
        return []

    files_to_process: List[Path] = []
    if target_files:
        files_to_process = [f for f in target_files if f.exists() and f.is_file()]
    else:
        # minutes_output 直下の .md と .txt、および chunks_* 内の .txt を対象にする
        md_files = sorted(
            [p for p in MINUTES_OUTPUT_DIR.glob("*.md") if p.is_file()],
            key=lambda p: p.stat().st_mtime,
            reverse=True,
        )
        txt_files = sorted(
            [p for p in MINUTES_OUTPUT_DIR.glob("raw_*.txt") if p.is_file()],
            key=lambda p: p.stat().st_mtime,
            reverse=True,
        )
        chunk_txts = sorted(MINUTES_OUTPUT_DIR.glob("chunks_*/*.txt"))
        files_to_process = md_files + txt_files + chunk_txts

    modified_files: List[Path] = []
    for fpath in files_to_process:
        try:
            content = fpath.read_text(encoding="utf-8")
        except Exception as e:
            log_warn(f"ファイルの読み込みに失敗しました ({fpath}): {e}")
            continue

        if unknown_id not in content:
            continue

        new_content = content.replace(unknown_id, speaker_name)
        if new_content != content:
            fpath.write_text(new_content, encoding="utf-8")
            modified_files.append(fpath)
            log_info(f"話者表記を一括置換しました ('{unknown_id}' -> '{speaker_name}'): {fpath}")

    return modified_files


# ==============================================================================
# CLI エントリポイント
# ==============================================================================
def build_arg_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="register_speaker.py",
        description=(
            "元音声の指定時刻から12秒間の声紋サンプルを speakers/samples/<氏名>.mp3 に切り出し、"
            "speakers/speaker_profiles.json と .agents/rules/speaker-memory.md を自動更新します。"
        ),
        formatter_class=argparse.RawDescriptionHelpFormatter,
        epilog="""
使用例:
  # 基本的な声紋登録
  python register_speaker.py "audio_inbox/meeting.mp3" "00:12:34" "田中太郎" "開発部長" "落ち着いた低音、技術判断を担当"

  # 声紋登録と同時に、直近の議事録・文字起こし内の「未知の話者A」を「田中太郎」に一括置換
  python register_speaker.py "audio_inbox/meeting.mp3" "00:12:34" "田中太郎" "開発部長" "低音ボイス" --replace-id "未知の話者A"
""",
    )

    parser.add_argument(
        "audio_path",
        help="元音声ファイルのパス（例: audio_inbox/meeting.mp3）",
    )
    parser.add_argument(
        "start_time",
        help="声紋を切り出す開始時刻 HH:MM:SS（例: 00:12:34）",
    )
    parser.add_argument(
        "name",
        help="登録する話者の氏名（例: 田中太郎）",
    )
    parser.add_argument(
        "role",
        nargs="?",
        default="",
        help="役職・所属（任意、例: 開発部長）",
    )
    parser.add_argument(
        "notes",
        nargs="?",
        default="",
        help="声質や発言傾向などの特徴メモ（任意、例: 落ち着いた低音、インフラ領域を担当）",
    )
    parser.add_argument(
        "--duration",
        type=int,
        default=DEFAULT_SAMPLE_DURATION_SEC,
        help=f"切り出す声紋サンプルの秒数（デフォルト: {DEFAULT_SAMPLE_DURATION_SEC}秒）",
    )
    parser.add_argument(
        "--replace-id",
        type=str,
        default=None,
        help="議事録（minutes_output/*.md）および文字起こし（raw_*.txt）内でこの氏名に一括置換する仮ID（例: '未知の話者A'）",
    )

    return parser


def main() -> int:
    parser = build_arg_parser()
    args = parser.parse_args()

    try:
        source_audio = resolve_audio_path(args.audio_path)
        start_hms = normalize_timestamp(args.start_time)
        speaker_name = args.name.strip()
        if not speaker_name:
            raise ValueError("氏名が空です。有効な氏名を指定してください。")

        # 1. ffmpeg で12秒間の声紋サンプルを切り出し
        sample_path = extract_voice_sample(
            source_audio=source_audio,
            start_hms=start_hms,
            speaker_name=speaker_name,
            duration_sec=args.duration,
        )

        # 2. speakers/speaker_profiles.json を更新
        profiles = update_speaker_profiles_json(
            speaker_name=speaker_name,
            role=args.role,
            notes=args.notes,
            sample_path=sample_path,
            source_audio=source_audio,
            start_hms=start_hms,
        )

        # 3. .agents/rules/speaker-memory.md を自動生成・更新
        regenerate_speaker_memory_markdown(profiles)

        # 4. --replace-id が指定されていれば、議事録・文字起こし内の未知の話者IDを一括置換
        if args.replace_id:
            modified = replace_unknown_speaker_in_outputs(
                unknown_id=args.replace_id.strip(),
                speaker_name=speaker_name,
                role=args.role,
            )
            log_info(f"仮ID '{args.replace_id}' の一括置換完了（更新ファイル数: {len(modified)}件）")

        log_info("============================================================")
        log_info(f"話者『{speaker_name}』の声紋記憶登録が完了しました！")
        log_info(f"  声紋ファイル  : {sample_path}")
        log_info(f"  プロフィール  : {SPEAKER_PROFILES_PATH}")
        log_info(f"  メモリルール  : {SPEAKER_MEMORY_MD_PATH}")
        log_info("============================================================")
        return 0

    except Exception as e:
        log_error(f"話者登録中にエラーが発生しました: {e}")
        return 1


if __name__ == "__main__":
    sys.exit(main())

