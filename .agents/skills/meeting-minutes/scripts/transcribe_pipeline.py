#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
transcribe_pipeline.py
Googleドライブまたはローカルの長時間音声（最大6時間）から、
話者認識・声紋記憶（Speaker Memory）を用いて高精度な文字起こしおよび議事録を生成するメインパイプライン。

主な機能:
1. Googleドライブ連携（ローカルパス / ドライブURL / ファイルID / ファイル名部分一致検索 からの自動ダウンロード＆完成議事録の自動アップロード）
2. 最大6時間音声対応（ffmpegによるモノラル・16kHz・64kbps軽量MP3変換＆20分分割、無音チャンクスキップ、チャンク単位レジューム、指数バックオフリトライ）
3. 話者認識＆話者記憶照合（speakers/speaker_profiles.json と声紋サンプルMP3の同時入力、--members による参加者フィルタ、未知の話者A/Bの一貫した識別）
4. 長時間会議の階層型要約（--summarize 指定時、2万文字超の場合はパート別中間要約 interim_*.md を経て最終議事録を生成）
5. 一時ファイル自動クリーンアップ（Gemini File API 上のファイル削除およびローカル分割チャンク audio_inbox/chunks_* の削除）
"""

import argparse
import datetime
import io
import json
import mimetypes
import os
import re
import shutil
import subprocess
import sys
import time
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

from dotenv import load_dotenv
from google import genai
from google.genai import types
from google.auth.transport.requests import Request
from google.oauth2.credentials import Credentials
from google_auth_oauthlib.flow import InstalledAppFlow
from googleapiclient.discovery import build
from googleapiclient.errors import HttpError
from googleapiclient.http import MediaFileUpload, MediaIoBaseDownload

# ==============================================================================
# パス・定数定義
# ==============================================================================
# このスクリプトは .agents/skills/meeting-minutes/scripts/transcribe_pipeline.py に配置される想定
SCRIPT_DIR = Path(__file__).resolve().parent
PROJECT_ROOT = SCRIPT_DIR.parents[3]

ENV_PATH = PROJECT_ROOT / ".env"
load_dotenv(dotenv_path=ENV_PATH, override=False)

AUDIO_INBOX_DIR = PROJECT_ROOT / "audio_inbox"
MINUTES_OUTPUT_DIR = PROJECT_ROOT / "minutes_output"
SPEAKERS_DIR = PROJECT_ROOT / "speakers"
SPEAKER_PROFILES_PATH = SPEAKERS_DIR / "speaker_profiles.json"
SPEAKER_SAMPLES_DIR = SPEAKERS_DIR / "samples"

RULES_DIR = PROJECT_ROOT / ".agents" / "rules"
TERMINOLOGY_RULE_PATH = RULES_DIR / "terminology-and-style.md"
SPEAKER_MEMORY_RULE_PATH = RULES_DIR / "speaker-memory.md"
MINUTES_TEMPLATE_PATH = SCRIPT_DIR.parent / "resources" / "minutes_template.md"

# Google Drive API スコープ（読み取り・検索および議事録アップロードの両方に対応）
GDRIVE_SCOPES = ["https://www.googleapis.com/auth/drive"]

# デフォルト設定値（.env から取得、未設定時はデフォルト値を使用）
DEFAULT_TRANSCRIBE_MODEL = os.getenv("TRANSCRIBE_MODEL", "gemini-4-hydrogen")
DEFAULT_SUMMARY_MODEL = os.getenv("SUMMARY_MODEL", "gemini-4-hydrogen")
DEFAULT_CHUNK_DURATION_SEC = int(os.getenv("CHUNK_DURATION_SEC", "1200"))  # 20分 = 1200秒
DEFAULT_SILENCE_THRESHOLD_KB = float(os.getenv("SILENCE_THRESHOLD_KB", "50"))  # 50KB未満は無音扱い
HIERARCHICAL_CHAR_THRESHOLD = 20000  # 2万文字超で階層型要約を適用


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


def format_hms(total_seconds: int) -> str:
    """秒数を HH:MM:SS 形式の文字列に変換する。"""
    total_seconds = max(0, int(total_seconds))
    hours = total_seconds // 3600
    minutes = (total_seconds % 3600) // 60
    seconds = total_seconds % 60
    return f"{hours:02d}:{minutes:02d}:{seconds:02d}"


def sanitize_stem(name: str) -> str:
    """ファイル名から拡張子を除き、ディレクトリ名やファイル名に安全な文字列へ整形する。"""
    stem = Path(name).stem
    # Windows等で禁止されている文字をアンダースコアに置換
    sanitized = re.sub(r'[\\/:*?"<>|]+', "_", stem).strip()
    return sanitized or "audio"


def ensure_directories() -> None:
    """必要なディレクトリが存在することを保証する。"""
    for d in [AUDIO_INBOX_DIR, MINUTES_OUTPUT_DIR, SPEAKERS_DIR, SPEAKER_SAMPLES_DIR, RULES_DIR]:
        d.mkdir(parents=True, exist_ok=True)


# ==============================================================================
# 1. Google Drive 連携（認証・検索・ダウンロード・自動アップロード）
# ==============================================================================
def get_drive_service():
    """
    credentials.json / token.json を用いて Google Drive API サービスオブジェクトを構築する。
    """
    creds_rel = os.getenv("GDRIVE_CREDENTIALS_PATH", "credentials.json")
    token_rel = os.getenv("GDRIVE_TOKEN_PATH", "token.json")

    creds_path = Path(creds_rel) if Path(creds_rel).is_absolute() else (PROJECT_ROOT / creds_rel)
    token_path = Path(token_rel) if Path(token_rel).is_absolute() else (PROJECT_ROOT / token_rel)

    creds: Optional[Credentials] = None
    if token_path.exists():
        try:
            creds = Credentials.from_authorized_user_file(str(token_path), GDRIVE_SCOPES)
        except Exception as e:
            log_warn(f"token.json の読み込みに失敗しました。再認証を行います: {e}")
            creds = None

    if not creds or not creds.valid:
        if creds and creds.expired and creds.refresh_token:
            log_info("Google Drive API のアクセストークンをリフレッシュしています...")
            creds.refresh(Request())
        else:
            if not creds_path.exists():
                raise FileNotFoundError(
                    f"Google Drive 認証情報ファイルが見つかりません: {creds_path}\n"
                    "Google Cloud Console から OAuth 2.0 クライアントID（デスクトップアプリ）の JSON をダウンロードし、\n"
                    f"'{creds_path}' として配置してください。"
                )
            log_info("ブラウザを開いて Google Drive API の初回OAuth認証を実行します...")
            flow = InstalledAppFlow.from_client_secrets_file(str(creds_path), GDRIVE_SCOPES)
            creds = flow.run_local_server(port=0)

        token_path.write_text(creds.to_json(), encoding="utf-8")
        log_info(f"認証トークンを保存しました: {token_path}")

    return build("drive", "v3", credentials=creds)


def extract_gdrive_file_id_from_url(url_or_str: str) -> Optional[str]:
    """
    Googleドライブの共有URLからファイルIDを抽出する。
    URLでない場合は None を返す。
    """
    if "drive.google.com" not in url_or_str and "docs.google.com" not in url_or_str:
        return None

    # パターン1: /file/d/<FILE_ID>/... または /d/<FILE_ID>/...
    m = re.search(r"/(?:file/)?d/([a-zA-Z0-9_-]{15,})", url_or_str)
    if m:
        return m.group(1)

    # パターン2: ?id=<FILE_ID> または &id=<FILE_ID>
    m = re.search(r"[?&]id=([a-zA-Z0-9_-]{15,})", url_or_str)
    if m:
        return m.group(1)

    return None


def looks_like_gdrive_file_id(candidate: str) -> bool:
    """
    文字列がGoogleドライブのファイルIDらしい形式（空白やスラッシュを含まない20文字以上の英数字・-_）か判定する。
    ただし拡張子（.mp3, .wav, .m4a等）が付いている場合はファイル名とみなす。
    """
    audio_exts = (".mp3", ".wav", ".m4a", ".aac", ".ogg", ".flac", ".mp4", ".webm", ".wma")
    if candidate.lower().endswith(audio_exts):
        return False
    return bool(re.match(r"^[a-zA-Z0-9_-]{20,}$", candidate))


def download_gdrive_file_by_id(service, file_id: str, dest_dir: Path) -> Path:
    """
    指定された Google Drive ファイルID のメタデータを取得し、dest_dir へダウンロードする。
    """
    meta = (
        service.files()
        .get(fileId=file_id, fields="id, name, size, mimeType, modifiedTime", supportsAllDrives=True)
        .execute()
    )
    file_name = meta.get("name", f"{file_id}.mp3")
    file_size = int(meta.get("size", 0))
    dest_path = dest_dir / file_name

    log_info(f"Googleドライブからダウンロード開始: '{file_name}' (ID: {file_id}, サイズ: {file_size / (1024*1024):.2f} MB)")

    request = service.files().get_media(fileId=file_id, supportsAllDrives=True)
    with io.FileIO(str(dest_path), mode="wb") as fh:
        downloader = MediaIoBaseDownload(fh, request, chunksize=10 * 1024 * 1024)  # 10MB単位
        done = False
        last_Reported_pct = -1
        while not done:
            status, done = downloader.next_chunk()
            if status:
                pct = int(status.progress() * 100)
                if pct >= last_Reported_pct + 10 or done:
                    log_info(f"  ダウンロード進捗: {pct}%")
                    last_Reported_pct = pct

    log_info(f"ダウンロード完了: {dest_path}")
    return dest_path


def search_and_download_gdrive_by_name(
    service, name_query: str, dest_dir: Path, folder_id: Optional[str] = None
) -> Path:
    """
    Googleドライブ内でファイル名（部分一致）を検索し、最新のファイルを dest_dir へダウンロードする。
    folder_id（または .env の GDRIVE_INPUT_FOLDER_ID）が指定されている場合はそのフォルダ内を優先検索する。
    """
    escaped_query = name_query.replace("\\", "\\\\").replace("'", "\\'")
    q_parts = [
        f"name contains '{escaped_query}'",
        "trashed = false",
        "mimeType != 'application/vnd.google-apps.folder'",
    ]
    effective_folder_id = (folder_id or os.getenv("GDRIVE_INPUT_FOLDER_ID", "")).strip()
    if effective_folder_id:
        q_parts.append(f"'{effective_folder_id}' in parents")
        log_info(f"Googleドライブ検索（フォルダID '{effective_folder_id}' 内）: クエリ='{name_query}'")
    else:
        log_info(f"Googleドライブ検索（マイドライブ全体）: クエリ='{name_query}'")

    query_str = " and ".join(q_parts)
    response = (
        service.files()
        .list(
            q=query_str,
            pageSize=10,
            fields="files(id, name, size, mimeType, modifiedTime)",
            orderBy="modifiedTime desc",
            supportsAllDrives=True,
            includeItemsFromAllDrives=True,
        )
        .execute()
    )
    files = response.get("files", [])

    # もしフォルダ指定でヒットしなかった場合、マイドライブ全体へフォールバック検索する
    if not files and effective_folder_id:
        log_warn(
            f"指定フォルダ（{effective_folder_id}）内に '{name_query}' に一致するファイルが見つかりませんでした。ドライブ全体を再検索します..."
        )
        fallback_q = " and ".join(q_parts[:-1])
        response = (
            service.files()
            .list(
                q=fallback_q,
                pageSize=10,
                fields="files(id, name, size, mimeType, modifiedTime)",
                orderBy="modifiedTime desc",
                supportsAllDrives=True,
                includeItemsFromAllDrives=True,
            )
            .execute()
        )
        files = response.get("files", [])

    if not files:
        raise FileNotFoundError(
            f"Googleドライブ上に '{name_query}' に部分一致するファイルが見つかりませんでした。"
        )

    if len(files) > 1:
        log_info(f"一致するファイルが {len(files)} 件見つかりました。更新日時が最新のファイルを選択します:")
        for idx, f in enumerate(files[:5], start=1):
            mark = "-> [選択]" if idx == 1 else "         "
            log_info(f"  {mark} {idx}. {f.get('name')} (ID: {f.get('id')}, 更新: {f.get('modifiedTime')})")

    target_file_id = files[0]["id"]
    return download_gdrive_file_by_id(service, target_file_id, dest_dir)


def resolve_input_audio(input_source: str, folder_id: Optional[str] = None) -> Path:
    """
    引数 input_source を自動判定して audio_inbox/ 内のローカルパスを返す。
    対応形式:
      1. ローカルファイルパス（絶対パス / カレント相対パス / プロジェクトルート相対パス / audio_inbox内ファイル名）
      2. GoogleドライブのURL
      3. GoogleドライブのファイルID
      4. Googleドライブ内のファイル名（部分一致検索）
    """
    ensure_directories()
    source_str = input_source.strip()

    # 1. ローカルファイルの存在チェック
    candidate_paths = [
        Path(source_str),
        PROJECT_ROOT / source_str,
        AUDIO_INBOX_DIR / source_str,
    ]
    for p in candidate_paths:
        if p.exists() and p.is_file():
            resolved = p.resolve()
            # audio_inbox/ の外にあるローカルファイルなら audio_inbox/ にコピーして一元管理する
            if resolved.parent != AUDIO_INBOX_DIR.resolve():
                dest = AUDIO_INBOX_DIR / resolved.name
                if dest.resolve() != resolved:
                    log_info(f"ローカルファイルを audio_inbox/ へコピーします: {resolved} -> {dest}")
                    shutil.copy2(str(resolved), str(dest))
                return dest.resolve()
            log_info(f"ローカル音声ファイルを使用します: {resolved}")
            return resolved

    # ローカルに存在しない場合は Google Drive API を使用
    service = get_drive_service()

    # 2. GoogleドライブのURL判定
    extracted_id = extract_gdrive_file_id_from_url(source_str)
    if extracted_id:
        log_info(f"GoogleドライブURLからファイルIDを検出しました: {extracted_id}")
        return download_gdrive_file_by_id(service, extracted_id, AUDIO_INBOX_DIR)

    # 3. GoogleドライブのファイルID判定
    if looks_like_gdrive_file_id(source_str):
        try:
            log_info(f"GoogleドライブのファイルIDとして取得を試みます: {source_str}")
            return download_gdrive_file_by_id(service, source_str, AUDIO_INBOX_DIR)
        except HttpError as e:
            log_warn(f"ファイルID '{source_str}' での直接取得に失敗しました（{e.resp.status}）。ファイル名検索へ切り替えます...")

    # 4. Googleドライブ内のファイル名（部分一致検索）
    return search_and_download_gdrive_by_name(service, source_str, AUDIO_INBOX_DIR, folder_id=folder_id)


def upload_to_drive(local_file_path: Path, output_folder_id: Optional[str] = None) -> Dict[str, Any]:
    """
    完成した議事録（.md）や文字起こしファイルを Googleドライブへアップロードする。
    保存先フォルダ内に同名ファイルが既に存在する場合は上書き更新し、なければ新規作成する。
    """
    if not local_file_path.exists():
        raise FileNotFoundError(f"アップロード対象のファイルが見つかりません: {local_file_path}")

    service = get_drive_service()
    folder_id = (output_folder_id or os.getenv("GDRIVE_OUTPUT_FOLDER_ID", "")).strip()

    mime_type, _ = mimetypes.guess_type(str(local_file_path))
    if local_file_path.suffix.lower() == ".md":
        mime_type = "text/markdown"
    elif not mime_type:
        mime_type = "text/plain"

    file_name = local_file_path.name
    escaped_name = file_name.replace("\\", "\\\\").replace("'", "\\'")

    # 既存ファイルの検索（同名ファイルの重複作成を防止）
    q_parts = [f"name = '{escaped_name}'", "trashed = false"]
    if folder_id:
        q_parts.append(f"'{folder_id}' in parents")

    existing_resp = (
        service.files()
        .list(
            q=" and ".join(q_parts),
            pageSize=1,
            fields="files(id, name, webViewLink)",
            supportsAllDrives=True,
            includeItemsFromAllDrives=True,
        )
        .execute()
    )
    existing_files = existing_resp.get("files", [])

    media = MediaFileUpload(str(local_file_path), mimetype=mime_type, resumable=True)

    if existing_files:
        file_id = existing_files[0]["id"]
        log_info(f"Googleドライブ上の同名ファイルを更新中: '{file_name}' (ID: {file_id})")
        updated = (
            service.files()
            .update(
                fileId=file_id,
                media_body=media,
                fields="id, name, webViewLink",
                supportsAllDrives=True,
            )
            .execute()
        )
        log_info(f"Googleドライブ更新完了: {updated.get('name')} -> {updated.get('webViewLink', updated.get('id'))}")
        return updated
    else:
        metadata: Dict[str, Any] = {"name": file_name}
        if folder_id:
            metadata["parents"] = [folder_id]
        log_info(
            f"Googleドライブへ新規アップロード中: '{file_name}'"
            + (f" (フォルダID: {folder_id})" if folder_id else " (マイドライブ直下)")
        )
        created = (
            service.files()
            .create(
                body=metadata,
                media_body=media,
                fields="id, name, webViewLink",
                supportsAllDrives=True,
            )
            .execute()
        )
        log_info(f"Googleドライブ保存完了: {created.get('name')} -> {created.get('webViewLink', created.get('id'))}")
        return created


# ==============================================================================
# 2. 音声変換・20分チャンク分割（ffmpeg）
# ==============================================================================
def check_ffmpeg_installed() -> None:
    """ffmpeg が利用可能かチェックする。"""
    try:
        subprocess.run(
            ["ffmpeg", "-version"],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            check=True,
            text=True,
            encoding="utf-8",
            errors="replace",
        )
    except (FileNotFoundError, subprocess.CalledProcessError) as e:
        raise RuntimeError(
            "ffmpeg が見つからないか実行できません。システムの PATH に ffmpeg をインストールしてください。\n"
            "Windows の場合: winget install Gyan.FFmpeg\n"
            "Mac の場合: brew install ffmpeg\n"
            "Linux の場合: sudo apt install ffmpeg"
        ) from e


def split_audio_into_chunks(
    audio_path: Path,
    chunk_duration_sec: int = DEFAULT_CHUNK_DURATION_SEC,
    force_split: bool = False,
) -> Tuple[Path, List[Path]]:
    """
    ffmpeg を用いて音声をモノラル(1ch)・16kHz・64kbpsの軽量MP3に変換しつつ、
    指定秒数（デフォルト1200秒＝20分）ごとに audio_inbox/chunks_<ファイル名>/chunk_%03d.mp3 へ分割する。
    """
    check_ffmpeg_installed()
    stem = sanitize_stem(audio_path.name)
    chunks_dir = AUDIO_INBOX_DIR / f"chunks_{stem}"
    chunks_dir.mkdir(parents=True, exist_ok=True)

    existing_chunks = sorted(chunks_dir.glob("chunk_*.mp3"))
    if existing_chunks and not force_split:
        log_info(
            f"既存の分割音声チャンクが {len(existing_chunks)} 個見つかりました（レジューム再利用）: {chunks_dir}"
        )
        return chunks_dir, existing_chunks

    # 強制再分割時は既存のチャンクMP3をクリア
    for old_mp3 in existing_chunks:
        old_mp3.unlink(missing_ok=True)

    output_pattern = str(chunks_dir / "chunk_%03d.mp3")
    cmd = [
        "ffmpeg",
        "-y",
        "-i",
        str(audio_path),
        "-vn",  # 映像トラックを除外
        "-ac",
        "1",  # モノラル
        "-ar",
        "16000",  # 16kHz
        "-b:a",
        "64k",  # 64kbps
        "-f",
        "segment",
        "-segment_time",
        str(chunk_duration_sec),
        "-reset_timestamps",
        "1",
        output_pattern,
    ]

    log_info(
        f"ffmpeg で音声を軽量MP3（モノラル/16kHz/64kbps）に変換＆{chunk_duration_sec}秒（{chunk_duration_sec // 60}分）ごとに分割中..."
    )
    proc = subprocess.run(
        cmd,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        encoding="utf-8",
        errors="replace",
    )
    if proc.returncode != 0:
        raise RuntimeError(f"ffmpeg による音声分割に失敗しました:\n{proc.stderr}")

    chunks = sorted(chunks_dir.glob("chunk_*.mp3"))
    if not chunks:
        raise RuntimeError(f"音声分割後にチャンクファイルが生成されませんでした: {chunks_dir}")

    log_info(f"音声分割完了: 合計 {len(chunks)} チャンク生成 ({chunks_dir})")
    return chunks_dir, chunks


# ==============================================================================
# 3. 話者認識＆話者記憶プロフィールの読み込み・フィルタリング
# ==============================================================================
def load_speaker_profiles(members_filter: Optional[str] = None) -> List[Dict[str, Any]]:
    """
    speakers/speaker_profiles.json から登録済み話者を読み込む。
    members_filter（例: "田中,鈴木"）が指定されている場合は該当メンバーのみに絞り込む。
    声紋サンプルファイルが実在するプロフィールのみを返す。
    """
    if not SPEAKER_PROFILES_PATH.exists():
        log_info("speakers/speaker_profiles.json が存在しないため、登録済み話者なしで実行します。")
        return []

    try:
        raw_text = SPEAKER_PROFILES_PATH.read_text(encoding="utf-8").strip()
        profiles: List[Dict[str, Any]] = json.loads(raw_text) if raw_text else []
    except Exception as e:
        log_warn(f"speaker_profiles.json の読み込みに失敗しました: {e}")
        return []

    if not profiles:
        log_info("登録済みの話者プロフィールは 0 件です。")
        return []

    # 参加者フィルタの適用
    if members_filter:
        keywords = [
            m.strip()
            for m in re.split(r"[,、，;；\s]+", members_filter)
            if m.strip()
        ]
        if keywords:
            filtered = []
            for p in profiles:
                name = str(p.get("name", ""))
                if any(kw in name or name in kw for kw in keywords):
                    filtered.append(p)
            log_info(
                f"参加者フィルタ (--members '{members_filter}') 適用: "
                f"全 {len(profiles)} 名中 {len(filtered)} 名の声紋サンプルを使用します。"
            )
            profiles = filtered

    valid_profiles = []
    for p in profiles:
        sample_rel = p.get("sample_file") or p.get("sample_path") or f"speakers/samples/{p.get('name')}.mp3"
        sample_path = Path(sample_rel) if Path(sample_rel).is_absolute() else (PROJECT_ROOT / sample_rel)
        if sample_path.exists() and sample_path.is_file():
            p_copy = dict(p)
            p_copy["_resolved_sample_path"] = sample_path
            valid_profiles.append(p_copy)
        else:
            log_warn(f"話者 '{p.get('name')}' の声紋ファイルが見つかりません（スキップ）: {sample_path}")

    return valid_profiles


def upload_speaker_samples_to_gemini(
    client: genai.Client, profiles: List[Dict[str, Any]]
) -> List[Tuple[Dict[str, Any], Any]]:
    """
    登録済み話者の声紋サンプルMP3を Gemini File API にアップロードし、(profile, uploaded_file) のリストを返す。
    """
    uploaded_samples: List[Tuple[Dict[str, Any], Any]] = []
    for p in profiles:
        sample_path: Path = p["_resolved_sample_path"]
        speaker_name = p.get("name", sample_path.stem)
        log_info(f"話者声紋サンプルを Gemini File API へアップロード中: {speaker_name} ({sample_path.name})")
        uploaded_file = client.files.upload(file=str(sample_path))
        # ACTIVE になるまで待機
        while uploaded_file.state and uploaded_file.state.name == "PROCESSING":
            time.sleep(1)
            uploaded_file = client.files.get(name=uploaded_file.name)
        uploaded_samples.append((p, uploaded_file))
    return uploaded_samples


# ==============================================================================
# 4. タイムスタンプ補正・文字起こし実行（レジューム＆指数バックオフ付き）
# ==============================================================================
def adjust_timestamps_in_transcript(
    transcript_text: str, offset_seconds: int, chunk_duration_sec: int
) -> str:
    """
    チャンク内の文字起こしテキストに含まれるタイムスタンプ `[MM:SS]` または `[HH:MM:SS]` に
    チャンク開始オフセット秒数を加算し、会議全体の通しタイムスタンプ `[HH:MM:SS]` に統一する。
    """
    timestamp_pattern = re.compile(r"\[(\d{1,2}):(\d{2})(?::(\d{2}))?\]")

    def replace_match(match: re.Match) -> str:
        g1, g2, g3 = match.group(1), match.group(2), match.group(3)
        if g3 is not None:
            raw_sec = int(g1) * 3600 + int(g2) * 60 + int(g3)
        else:
            raw_sec = int(g1) * 60 + int(g2)

        # もしモデルが既にオフセット込みの時刻を出力していないか判定
        # （チャンク内の相対時刻であれば 0 <= raw_sec <= chunk_duration_sec + 120 の範囲に収まる）
        if offset_seconds > 0 and raw_sec >= offset_seconds and raw_sec > chunk_duration_sec + 60:
            total_sec = raw_sec
        else:
            total_sec = offset_seconds + raw_sec

        return f"[{format_hms(total_sec)}]"

    adjusted_lines = []
    for line in transcript_text.splitlines():
        stripped = line.strip()
        if not stripped:
            continue
        new_line = timestamp_pattern.sub(replace_match, stripped)
        # 行頭にタイムスタンプがない発言行だった場合でも、視認性を保つためそのまま保持
        adjusted_lines.append(new_line)

    return "\n".join(adjusted_lines)


def build_transcription_contents(
    uploaded_samples: List[Tuple[Dict[str, Any], Any]],
    chunk_uploaded_file: Any,
    chunk_index: int,
    total_chunks: int,
    chunk_start_sec: int,
    chunk_end_sec: int,
    previous_context_tail: str,
) -> List[Any]:
    """
    Gemini API に渡すマルチモーダル contents リスト（声紋サンプル群 + 対象チャンク音声 + 指示プロンプト）を構築する。
    """
    contents: List[Any] = []

    if uploaded_samples:
        contents.append(
            "【事前登録された参加者の声紋サンプル一覧】\n"
            "以下の音声ファイルは、会議参加者の登録済み声紋サンプル（各約12秒）です。"
            "声の高さ・声質・話し方の特徴を記憶し、後続の会議音声チャンク内の話者識別に必ず使用してください。"
        )
        for idx, (profile, sample_file_obj) in enumerate(uploaded_samples, start=1):
            name = profile.get("name", f"登録話者{idx}")
            role = profile.get("role", "役職未設定")
            notes = profile.get("notes", "特記事項なし")
            contents.append(
                f"▼ 登録済み話者 {idx}: 氏名=「{name}」 / 役職・所属=「{role}」 / 特徴メモ=「{notes}」の声紋サンプル音声:"
            )
            contents.append(sample_file_obj)

    speaker_names_str = (
        "、".join(f"「{p.get('name')}」" for p, _ in uploaded_samples)
        if uploaded_samples
        else "（登録済み声紋サンプルなし）"
    )

    context_instruction = ""
    if previous_context_tail:
        context_instruction = (
            "\n【直前チャンク末尾の文脈・登場済み話者情報（話者IDの一貫性維持用）】\n"
            "以下は直前のチャンクの末尾数行です。既に登場している『未知の話者A』『未知の話者B』等の声質や文脈上の役割を引き継ぎ、"
            "同一人物には必ず同じ仮IDを割り当ててください:\n"
            f"---\n{previous_context_tail}\n---\n"
        )

    prompt = f"""
【文字起こし対象の本編会議音声】
これより添付する音声ファイルは、会議全体の Part {chunk_index + 1} / {total_chunks}（全体タイムスタンプ区間: {format_hms(chunk_start_sec)} 〜 {format_hms(chunk_end_sec)}）です。
""".strip()

    contents.append(prompt)
    contents.append(chunk_uploaded_file)

    detailed_instructions = f"""
上記の会議音声（Part {chunk_index + 1}/{total_chunks}）を、最初から最後まで一言一句漏らさず高精度に日本語で全文文字起こししてください。

【厳守ルール】
1. **フォーマット**:
   各発言は以下の形式で1行ずつ出力してください（タイムスタンプはこのチャンク音声内の経過時間 `[00:00:00]` から始まる `[HH:MM:SS]` または `[MM:SS]` で記載してください）:
   `[00:01:15] 話者名: 発言内容`

2. **話者認識・声紋照合**:
   - 冒頭に添付した声紋サンプル（{speaker_names_str}）と声質・話し方・文脈を照合し、一致する人物は必ずその登録氏名（例: `{uploaded_samples[0][0].get('name') if uploaded_samples else '田中'}`）で出力してください。
   - 声紋サンプルに一致しない未登録の話者は、`未知の話者A`、`未知の話者B`、`未知の話者C`... のように一貫した仮IDで明確に区別してください。複数人の未知の話者がいる場合、すべて同じ「未知の話者A」にまとめず、声の違いによって A, B, C... と分けてください。
{context_instruction}
3. **省略・要約・推測の完全禁止**:
   - 「（以下省略）」「（議論が続く）」などの省略は一切禁止します。音声の最後まで全文を文字起こししてください。
   - 音声に含まれない事実や数値を推測で補完しないでください。
   - 冗長な言い淀み（「あー」「えーっと」）は読みやすく整えて構いませんが、発言の意味・数値・固有名詞・条件はすべて正確に書き起こしてください。
   - 音声が完全に無音または雑音のみのチャンクである場合は、`[00:00:00] （無音・休憩区間）` とだけ出力してください。
""".strip()

    contents.append(detailed_instructions)
    return contents


def transcribe_single_chunk_with_retry(
    client: genai.Client,
    model_name: str,
    chunk_mp3_path: Path,
    uploaded_samples: List[Tuple[Dict[str, Any], Any]],
    chunk_index: int,
    total_chunks: int,
    chunk_duration_sec: int,
    previous_context_tail: str,
    max_retries: int = 3,
) -> str:
    """
    1つの音声チャンクを Gemini File API にアップロードして文字起こしを実行する。
    APIレート制限（429等）や一時エラー時は指数バックオフで最大 max_retries 回リトライする。
    処理完了後、アップロードしたチャンク音声ファイルはクラウド上から即座に削除する。
    """
    chunk_start_sec = chunk_index * chunk_duration_sec
    chunk_end_sec = (chunk_index + 1) * chunk_duration_sec

    uploaded_chunk = None
    try:
        log_info(
            f"チャンク [{chunk_index + 1}/{total_chunks}] を Gemini File API へアップロード中: {chunk_mp3_path.name}"
        )
        uploaded_chunk = client.files.upload(file=str(chunk_mp3_path))
        while uploaded_chunk.state and uploaded_chunk.state.name == "PROCESSING":
            time.sleep(1)
            uploaded_chunk = client.files.get(name=uploaded_chunk.name)

        contents = build_transcription_contents(
            uploaded_samples=uploaded_samples,
            chunk_uploaded_file=uploaded_chunk,
            chunk_index=chunk_index,
            total_chunks=total_chunks,
            chunk_start_sec=chunk_start_sec,
            chunk_end_sec=chunk_end_sec,
            previous_context_tail=previous_context_tail,
        )

        config = types.GenerateContentConfig(
            temperature=0.1,
            system_instruction=(
                "あなたはプロの会議速記官および音響声紋アナリストです。"
                "与えられた声紋サンプルを基準に話者を正確に特定し、推測や省略を一切行わず、"
                "タイムスタンプ付きの正確な文字起こしテキストのみを出力してください。"
            ),
        )

        last_err: Optional[Exception] = None
        for attempt in range(1, max_retries + 1):
            try:
                log_info(
                    f"チャンク [{chunk_index + 1}/{total_chunks}] ({format_hms(chunk_start_sec)}〜) "
                    f"文字起こし実行中 (モデル: {model_name}, 試行: {attempt}/{max_retries})..."
                )
                response = client.models.generate_content(
                    model=model_name,
                    contents=contents,
                    config=config,
                )
                raw_text = (response.text or "").strip()
                if not raw_text:
                    raise RuntimeError("モデルから空のレスポンスが返されました。")

                adjusted_text = adjust_timestamps_in_transcript(
                    raw_text, offset_seconds=chunk_start_sec, chunk_duration_sec=chunk_duration_sec
                )
                return adjusted_text

            except Exception as e:
                last_err = e
                if attempt < max_retries:
                    backoff_sec = (2 ** attempt) * 5  # 10秒, 20秒, 40秒
                    log_warn(
                        f"チャンク [{chunk_index + 1}/{total_chunks}] のAPI呼び出しでエラーが発生しました: {e}\n"
                        f"  -> {backoff_sec}秒待機してリトライします ({attempt}/{max_retries})..."
                    )
                    time.sleep(backoff_sec)
                else:
                    log_error(
                        f"チャンク [{chunk_index + 1}/{total_chunks}] が最大リトライ回数 ({max_retries}回) に達しました。"
                    )
        raise RuntimeError(
            f"チャンク {chunk_mp3_path.name} の文字起こしに失敗しました: {last_err}"
        ) from last_err

    finally:
        if uploaded_chunk is not None:
            try:
                client.files.delete(name=uploaded_chunk.name)
                log_info(f"クラウド上の一時チャンクファイルを削除しました: {uploaded_chunk.name}")
            except Exception as del_err:
                log_warn(f"クラウド上の一時チャンクファイル削除に失敗しました ({uploaded_chunk.name}): {del_err}")


# ==============================================================================
# 5. 長時間会議の階層型要約（Hierarchical Summarization）
# ==============================================================================
def generate_hierarchical_minutes(
    client: genai.Client,
    raw_transcript_path: Path,
    audio_filename: str,
    summary_model: str = DEFAULT_SUMMARY_MODEL,
) -> Path:
    """
    全文文字起こし（raw_<ファイル名>.txt）から最終議事録（minutes_output/YYYYMMDD_<会議名>.md）を生成する。
    2万文字を超える長時間会議の場合は、まず Part ごとの中間要約（interim_<ファイル名>.md）を作成・保存し、
    その後すべてのパートを統合して最終議事録を出力する。
    """
    raw_text = raw_transcript_path.read_text(encoding="utf-8")
    stem = sanitize_stem(audio_filename)
    today_str = datetime.datetime.now().strftime("%Y%m%d")
    final_minutes_path = MINUTES_OUTPUT_DIR / f"{today_str}_{stem}.md"
    interim_minutes_path = MINUTES_OUTPUT_DIR / f"interim_{stem}.md"

    terminology_rule = (
        TERMINOLOGY_RULE_PATH.read_text(encoding="utf-8") if TERMINOLOGY_RULE_PATH.exists() else ""
    )
    speaker_memory_rule = (
        SPEAKER_MEMORY_RULE_PATH.read_text(encoding="utf-8") if SPEAKER_MEMORY_RULE_PATH.exists() else ""
    )
    minutes_template = (
        MINUTES_TEMPLATE_PATH.read_text(encoding="utf-8") if MINUTES_TEMPLATE_PATH.exists() else ""
    )

    system_instruction = (
        "あなたは優秀なエグゼクティブ議事録作成AIです。\n"
        "以下の『文体ルール・推測禁止ガードレール・用語補正辞書』および『登録済み話者メモリ』を厳守し、"
        "音声文字起こしに存在する事実・数値・固有名詞・決定事項・ToDo・発言者の意図を一切漏らさず構造化してください。\n\n"
        f"=== 文体ルール・推測禁止ガードレール ===\n{terminology_rule}\n\n"
        f"=== 登録済み話者メモリ ===\n{speaker_memory_rule}\n"
    )

    if len(raw_text) > HIERARCHICAL_CHAR_THRESHOLD:
        log_info(
            f"全文文字起こしが {len(raw_text):,} 文字（閾値 {HIERARCHICAL_CHAR_THRESHOLD:,} 文字超）のため、"
            f"階層型要約（Part別中間要約 -> 最終統合）を実行します (モデル: {summary_model})..."
        )
        # --- Part X --- で分割
        parts = re.split(r"(?=^--- Part \d+ .*?---$)", raw_text, flags=re.MULTILINE)
        parts = [p.strip() for p in parts if p.strip()]

        interim_sections: List[str] = [
            f"# 中間要約ログ: {audio_filename}\n",
            f"- 生成日時: {datetime.datetime.now().strftime('%Y-%m-%d %H:%M:%S')}\n",
            f"- 元文字起こし: `{raw_transcript_path.name}` ({len(raw_text):,} 文字 / {len(parts)} パート)\n\n---\n",
        ]

        for idx, part_text in enumerate(parts, start=1):
            header_line = part_text.splitlines()[0] if part_text.splitlines() else f"Part {idx}"
            log_info(f"中間要約を作成中 [{idx}/{len(parts)}]: {header_line}")

            part_prompt = f"""
以下は長時間会議の {header_line} の全文文字起こしです。
後続の最終議事録統合で一切の情報欠落が起きないよう、以下の項目を詳細に抽出してMarkdownで出力してください。

1. **このパートで議論されたトピック一覧とタイムスタンプ範囲 `[HH:MM:SS - HH:MM:SS]`**
2. **重要な発言・提示された全数値・固有名詞・条件・懸念点（必ず発言者名と `[HH:MM:SS]` を付記）**
3. **このパート内で合意・決定した事項（`[HH:MM:SS]` 付き）**
4. **発生したToDo・確認事項（担当者・期限・`[HH:MM:SS]` 付き）**
5. **保留事項（ペンディング）**
6. **未知の話者（`未知の話者A` 等）が登場した場合、声紋切り出しに適した代表的なタイムスタンプ `[HH:MM:SS]` と発言抜粋**

=== 対象パート文字起こし ===
{part_text}
""".strip()

            try:
                resp = client.models.generate_content(
                    model=summary_model,
                    contents=part_prompt,
                    config=types.GenerateContentConfig(
                        temperature=0.1,
                        system_instruction=system_instruction,
                    ),
                )
            except Exception as e:
                if "NOT_FOUND" in str(e) or "404" in str(e):
                    fallback_model = "gemini-2.5-pro"
                    log_warn(f"要約モデル '{summary_model}' が未対応のため '{fallback_model}' に自動フォールバックします。")
                    summary_model = fallback_model
                    resp = client.models.generate_content(
                        model=summary_model,
                        contents=part_prompt,
                        config=types.GenerateContentConfig(
                            temperature=0.1,
                            system_instruction=system_instruction,
                        ),
                    )
                else:
                    raise
            part_summary = (resp.text or "").strip()
            interim_sections.append(f"## {header_line}\n\n{part_summary}\n\n---\n")
            # 逐次保存
            interim_minutes_path.write_text("\n".join(interim_sections), encoding="utf-8")

        log_info(f"全パートの中間要約を保存しました: {interim_minutes_path}")
        source_for_final = interim_minutes_path.read_text(encoding="utf-8")
        source_label = "全パート中間要約（階層型要約データ）"
    else:
        log_info(
            f"全文文字起こし（{len(raw_text):,} 文字）から最終議事録を生成します (モデル: {summary_model})..."
        )
        source_for_final = raw_text
        source_label = "全文文字起こしデータ"

    final_prompt = f"""
以下の「{source_label}」をもとに、指定された「議事録テンプレート」に厳密に沿って最終議事録を作成してください。

【重要事項】
- 会議の決定事項（結論ファースト）、担当者・期限付きのToDo一覧表、トピック別議論詳細、保留事項を漏れなく記載すること。
- 数値・固有名詞・タイムスタンプ `[HH:MM:SS]` を正確に保持すること。
- 文字起こし内に `未知の話者A`、`未知の話者B` などの未登録話者が存在する場合は、テンプレート末尾の「6. 未知の話者（未登録メンバー）の確認」セクションに代表的なタイムスタンプと発言抜粋を必ず記載すること。

=== 議事録出力テンプレート ===
{minutes_template}

=== {source_label}（元音声: {audio_filename}） ===
{source_for_final}
""".strip()

    try:
        resp = client.models.generate_content(
            model=summary_model,
            contents=final_prompt,
            config=types.GenerateContentConfig(
                temperature=0.1,
                system_instruction=system_instruction,
            ),
        )
    except Exception as e:
        if "NOT_FOUND" in str(e) or "404" in str(e):
            fallback_model = "gemini-2.5-pro"
            log_warn(f"要約モデル '{summary_model}' が未対応のため '{fallback_model}' に自動フォールバックします。")
            summary_model = fallback_model
            resp = client.models.generate_content(
                model=summary_model,
                contents=final_prompt,
                config=types.GenerateContentConfig(
                    temperature=0.1,
                    system_instruction=system_instruction,
                ),
            )
        else:
            raise
    final_md = (resp.text or "").strip()
    final_minutes_path.write_text(final_md + "\n", encoding="utf-8")
    log_info(f"最終議事録を保存しました: {final_minutes_path}")
    return final_minutes_path


# ==============================================================================
# 6. メインパイプライン処理
# ==============================================================================
def run_pipeline(
    input_source: str,
    members: Optional[str] = None,
    transcribe_model: str = DEFAULT_TRANSCRIBE_MODEL,
    summary_model: str = DEFAULT_SUMMARY_MODEL,
    chunk_duration_sec: int = DEFAULT_CHUNK_DURATION_SEC,
    silence_threshold_kb: float = DEFAULT_SILENCE_THRESHOLD_KB,
    keep_chunks: bool = False,
    force_split: bool = False,
    force_transcribe: bool = False,
    summarize: bool = False,
    upload: bool = False,
    input_folder_id: Optional[str] = None,
    output_folder_id: Optional[str] = None,
) -> Tuple[Path, Optional[Path]]:
    """
    音声取得 -> 20分分割 -> 話者認識文字起こし（レジューム＆無音スキップ対応） -> 全文結合 ->
    （任意）階層要約 -> （任意）Googleドライブアップロード -> クリーンアップ を一貫して実行する。
    """
    ensure_directories()

    api_key = os.getenv("GEMINI_API_KEY", "").strip()
    if not api_key or api_key == "your_gemini_api_key_here":
        raise RuntimeError(
            "環境変数 GEMINI_API_KEY が設定されていません。プロジェクトルートの .env ファイルに設定してください。"
        )

    client = genai.Client(api_key=api_key)

    # 1. 入力音声の解決・ダウンロード
    audio_path = resolve_input_audio(input_source, folder_id=input_folder_id)
    stem = sanitize_stem(audio_path.name)

    # 2. 音声の20分分割
    chunks_audio_dir, chunk_mp3_files = split_audio_into_chunks(
        audio_path=audio_path,
        chunk_duration_sec=chunk_duration_sec,
        force_split=force_split,
    )

    # 3. 出力先ディレクトリ（レジューム用チャンクテキスト格納先）の準備
    chunks_text_dir = MINUTES_OUTPUT_DIR / f"chunks_{stem}"
    chunks_text_dir.mkdir(parents=True, exist_ok=True)
    raw_output_path = MINUTES_OUTPUT_DIR / f"raw_{stem}.txt"

    # 4. 話者プロフィールの読み込みと声紋サンプルのアップロード
    speaker_profiles = load_speaker_profiles(members_filter=members)
    uploaded_samples: List[Tuple[Dict[str, Any], Any]] = []

    silence_threshold_bytes = int(silence_threshold_kb * 1024)
    total_chunks = len(chunk_mp3_files)
    all_parts_texts: List[str] = []
    previous_context_tail = ""

    try:
        # まだ未処理のチャンクが1つ以上ある場合のみ、声紋サンプルを Gemini File API へアップロードする
        need_api_call = False
        for idx, mp3_file in enumerate(chunk_mp3_files):
            txt_file = chunks_text_dir / f"chunk_{idx:03d}.txt"
            if force_transcribe or not txt_file.exists() or txt_file.stat().st_size == 0:
                if mp3_file.stat().st_size >= silence_threshold_bytes:
                    need_api_call = True
                    break

        if need_api_call and speaker_profiles:
            uploaded_samples = upload_speaker_samples_to_gemini(client, speaker_profiles)

        # 5. 各チャンクの文字起こしループ
        for idx, mp3_file in enumerate(chunk_mp3_files):
            chunk_start_sec = idx * chunk_duration_sec
            chunk_end_sec = (idx + 1) * chunk_duration_sec
            part_header = (
                f"--- Part {idx + 1} ({format_hms(chunk_start_sec)} - {format_hms(chunk_end_sec)}) ---"
            )
            chunk_txt_path = chunks_text_dir / f"chunk_{idx:03d}.txt"

            # (A) レジューム判定：既に文字起こし済みテキストが存在する場合
            if not force_transcribe and chunk_txt_path.exists() and chunk_txt_path.stat().st_size > 0:
                log_info(
                    f"チャンク [{idx + 1}/{total_chunks}] は既に文字起こし済みのためスキップします（レジューム）: {chunk_txt_path.name}"
                )
                chunk_text = chunk_txt_path.read_text(encoding="utf-8").strip()
            else:
                # (B) 無音チャンクスキップ判定：ファイルサイズが閾値（例: 50KB）未満の場合
                file_size_bytes = mp3_file.stat().st_size
                if file_size_bytes < silence_threshold_bytes:
                    log_info(
                        f"チャンク [{idx + 1}/{total_chunks}] ({mp3_file.name}) はサイズ {file_size_bytes / 1024:.1f}KB "
                        f"（閾値 {silence_threshold_kb}KB 未満）のため無音区間としてスキップします。"
                    )
                    chunk_text = f"[{format_hms(chunk_start_sec)}] （無音・休憩区間）"
                    chunk_txt_path.write_text(chunk_text + "\n", encoding="utf-8")
                else:
                    # (C) Gemini API による話者認識・文字起こし実行
                    chunk_text = transcribe_single_chunk_with_retry(
                        client=client,
                        model_name=transcribe_model,
                        chunk_mp3_path=mp3_file,
                        uploaded_samples=uploaded_samples,
                        chunk_index=idx,
                        total_chunks=total_chunks,
                        chunk_duration_sec=chunk_duration_sec,
                        previous_context_tail=previous_context_tail,
                    )
                    chunk_txt_path.write_text(chunk_text + "\n", encoding="utf-8")
                    log_info(f"チャンク [{idx + 1}/{total_chunks}] の文字起こしを保存しました: {chunk_txt_path}")

            all_parts_texts.append(f"{part_header}\n{chunk_text}\n")

            # 次チャンクへ引き継ぐ末尾コンテキスト（直近10行）を更新
            non_empty_lines = [
                ln for ln in chunk_text.splitlines() if ln.strip() and "（無音・休憩区間）" not in ln
            ]
            if non_empty_lines:
                previous_context_tail = "\n".join(non_empty_lines[-10:])

        # 6. 全チャンク完了後、通しタイムスタンプ付き全文を raw_<ファイル名>.txt に結合保存
        combined_header = (
            f"# 全文文字起こしログ: {audio_path.name}\n"
            f"# 生成日時: {datetime.datetime.now().strftime('%Y-%m-%d %H:%M:%S')}\n"
            f"# 使用モデル: {transcribe_model}\n"
            f"# チャンク数: {total_chunks} (1チャンク={chunk_duration_sec}秒)\n"
            f"# 照合話者: {', '.join(p.get('name', '') for p in speaker_profiles) if speaker_profiles else 'なし（未登録）'}\n\n"
        )
        full_transcript = combined_header + "\n".join(all_parts_texts)
        raw_output_path.write_text(full_transcript, encoding="utf-8")
        log_info(
            f"全文文字起こしの結合・保存が完了しました: {raw_output_path} (総文字数: {len(full_transcript):,} 文字)"
        )

        # 未知の話者の出現チェックとサマリーログ出力
        unknown_matches = sorted(set(re.findall(r"未知の話者[A-Z0-9Ａ-Ｚ０-９]+", full_transcript)))
        if unknown_matches:
            log_info(
                f"文字起こし内に未登録の話者が検出されました: {', '.join(unknown_matches)} "
                "（議事録作成後に register_speaker.py で声紋登録が可能です）"
            )

        # 7. オプション：自動階層要約による議事録(.md)生成
        generated_minutes_path: Optional[Path] = None
        effective_output_folder = (output_folder_id or os.getenv("GDRIVE_OUTPUT_FOLDER_ID", "")).strip()

        if summarize:
            generated_minutes_path = generate_hierarchical_minutes(
                client=client,
                raw_transcript_path=raw_output_path,
                audio_filename=audio_path.name,
                summary_model=summary_model,
            )

        # 8. Googleドライブへの自動アップロード判定
        # (--upload 指定時、または .env に GDRIVE_OUTPUT_FOLDER_ID が設定されており完成議事録が存在する場合)
        if upload or effective_output_folder:
            target_md = generated_minutes_path
            if target_md is None:
                # 既に minutes_output/ に対応する議事録 .md が存在するか確認
                candidates = sorted(
                    MINUTES_OUTPUT_DIR.glob(f"*_{stem}.md"),
                    key=lambda p: p.stat().st_mtime,
                    reverse=True,
                )
                candidates = [c for c in candidates if not c.name.startswith("interim_")]
                if candidates:
                    target_md = candidates[0]

            if target_md and target_md.exists():
                upload_to_drive(target_md, output_folder_id=effective_output_folder or None)
            elif upload:
                log_info(
                    "完成議事録 (.md) がまだ作成されていないため、階層要約を実行して議事録 (.md) を生成し Googleドライブへアップロードします..."
                )
                generated_minutes_path = generate_hierarchical_minutes(
                    client=client,
                    raw_transcript_path=raw_output_path,
                    audio_filename=audio_path.name,
                    summary_model=summary_model,
                )
                upload_to_drive(generated_minutes_path, output_folder_id=effective_output_folder or None)
            else:
                log_info(
                    f"GDRIVE_OUTPUT_FOLDER_ID が設定されています。議事録 (.md) 作成後に "
                    f"`python transcribe_pipeline.py --upload-file <議事録.md>` でアップロードできます。"
                )

    finally:
        # 9. クラウド上のアップロード済み声紋サンプルファイルを必ずクリーンアップ
        for profile, sample_file_obj in uploaded_samples:
            try:
                client.files.delete(name=sample_file_obj.name)
                log_info(
                    f"クラウド上の声紋サンプル一時ファイルを削除しました: {profile.get('name')} ({sample_file_obj.name})"
                )
            except Exception as e:
                log_warn(f"クラウド上の声紋サンプル削除に失敗しました ({sample_file_obj.name}): {e}")

    # 10. ローカルの分割音声チャンク（audio_inbox/chunks_*）の自動クリーンアップ
    if not keep_chunks and chunks_audio_dir.exists():
        try:
            shutil.rmtree(str(chunks_audio_dir))
            log_info(f"ローカルの分割音声チャンクディレクトリを削除しました: {chunks_audio_dir}")
        except Exception as e:
            log_warn(f"分割音声チャンクディレクトリの削除に失敗しました ({chunks_audio_dir}): {e}")
    elif keep_chunks:
        log_info(f"--keep-chunks が指定されているため、分割音声チャンクを保持します: {chunks_audio_dir}")

    return raw_output_path, generated_minutes_path


# ==============================================================================
# CLI エントリポイント
# ==============================================================================
def build_arg_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="transcribe_pipeline.py",
        description=(
            "Googleドライブまたはローカルの長時間音声（最大6時間）を20分ごとに分割し、"
            "登録済み話者の声紋サンプルと照合しながら高精度な全文文字起こし・階層要約議事録を生成します。"
        ),
        formatter_class=argparse.RawDescriptionHelpFormatter,
        epilog="""
使用例:
  # 1. ローカル音声ファイルまたはGoogleドライブURL/ファイルID/ファイル名から文字起こし
  python transcribe_pipeline.py "定例会議_20261115.mp3"

  # 2. 参加メンバーを指定して声紋照合精度を高め、完成後にGoogleドライブへアップロード
  python transcribe_pipeline.py "https://drive.google.com/file/d/XXXX/view" --members "田中,鈴木" --summarize --upload

  # 3. 作成済みの議事録 (.md) をGoogleドライブへ単体アップロード
  python transcribe_pipeline.py --upload-file "minutes_output/20261115_定例会議.md"
""",
    )

    parser.add_argument(
        "input_source",
        nargs="?",
        help=(
            "入力音声ソース（ローカルファイルパス / GoogleドライブURL / GoogleドライブのファイルID / "
            "Googleドライブ内のファイル名［部分一致］）。"
            "※ `upload` サブコマンドまたは `--upload-file` 使用時は省略可能。"
        ),
    )
    parser.add_argument(
        "extra_arg",
        nargs="?",
        help="サブコマンド `upload <ファイルパス>` 形式で呼び出した際の対象ファイルパス（任意）。",
    )
    parser.add_argument(
        "--members",
        type=str,
        default=None,
        help="会議に参加している登録済み話者名をカンマ区切りで指定（例: --members '田中,鈴木'）。未指定時は全員の声紋を添付。",
    )
    parser.add_argument(
        "--model",
        type=str,
        default=DEFAULT_TRANSCRIBE_MODEL,
        help=f"文字起こしに使用するGeminiモデル名（デフォルト: {DEFAULT_TRANSCRIBE_MODEL}）",
    )
    parser.add_argument(
        "--summary-model",
        type=str,
        default=DEFAULT_SUMMARY_MODEL,
        help=f"階層要約・議事録生成に使用するGeminiモデル名（デフォルト: {DEFAULT_SUMMARY_MODEL}）",
    )
    parser.add_argument(
        "--chunk-seconds",
        type=int,
        default=DEFAULT_CHUNK_DURATION_SEC,
        help=f"音声分割の1チャンク秒数（デフォルト: {DEFAULT_CHUNK_DURATION_SEC}秒 = 20分）",
    )
    parser.add_argument(
        "--silence-kb",
        type=float,
        default=DEFAULT_SILENCE_THRESHOLD_KB,
        help=f"無音区間とみなしてスキップするMP3チャンクサイズ閾値KB（デフォルト: {DEFAULT_SILENCE_THRESHOLD_KB}KB）",
    )
    parser.add_argument(
        "--keep-chunks",
        action="store_true",
        help="処理完了後もローカルの分割チャンク音声（audio_inbox/chunks_*）を削除せず保持する",
    )
    parser.add_argument(
        "--force-split",
        action="store_true",
        help="既存の分割チャンク音声があっても最初から ffmpeg で再分割する",
    )
    parser.add_argument(
        "--force-transcribe",
        action="store_true",
        help="レジューム用の既存チャンク文字起こし（minutes_output/chunks_*/*.txt）を無視して再文字起こしする",
    )
    parser.add_argument(
        "--summarize",
        action="store_true",
        help="文字起こし完了後、自動的に階層要約（2万文字超時は中間要約経由）を実行して最終議事録(.md)を生成する",
    )
    parser.add_argument(
        "--upload",
        action="store_true",
        help="完成した議事録(.md)をGoogleドライブへ自動アップロードする",
    )
    parser.add_argument(
        "--upload-file",
        type=str,
        default=None,
        help="指定した議事録ファイル(.md)のみをGoogleドライブへアップロードして終了する",
    )
    parser.add_argument(
        "--input-folder-id",
        type=str,
        default=None,
        help="Googleドライブ検索時に絞り込む入力フォルダID（未指定時は .env の GDRIVE_INPUT_FOLDER_ID を参照）",
    )
    parser.add_argument(
        "--output-folder-id",
        type=str,
        default=None,
        help="Googleドライブ保存先のフォルダID（未指定時は .env の GDRIVE_OUTPUT_FOLDER_ID を参照）",
    )

    return parser


def main() -> int:
    parser = build_arg_parser()
    args = parser.parse_args()

    try:
        # 1. 単体アップロードモード（--upload-file <path> または upload <path> サブコマンド）
        upload_only_target: Optional[str] = args.upload_file
        if not upload_only_target and args.input_source == "upload" and args.extra_arg:
            upload_only_target = args.extra_arg

        if upload_only_target:
            target_path = Path(upload_only_target)
            if not target_path.is_absolute() and not target_path.exists():
                target_path = PROJECT_ROOT / upload_only_target
            upload_to_drive(target_path, output_folder_id=args.output_folder_id)
            return 0

        if not args.input_source:
            parser.print_help()
            log_error("入力音声ソース（input_source）または --upload-file を指定してください。")
            return 1

        # 2. 通常パイプライン実行
        raw_path, md_path = run_pipeline(
            input_source=args.input_source,
            members=args.members,
            transcribe_model=args.model,
            summary_model=args.summary_model,
            chunk_duration_sec=args.chunk_seconds,
            silence_threshold_kb=args.silence_kb,
            keep_chunks=args.keep_chunks,
            force_split=args.force_split,
            force_transcribe=args.force_transcribe,
            summarize=args.summarize,
            upload=args.upload,
            input_folder_id=args.input_folder_id,
            output_folder_id=args.output_folder_id,
        )

        log_info("============================================================")
        log_info(f"パイプライン処理が正常に完了しました！")
        log_info(f"  全文文字起こし: {raw_path}")
        if md_path:
            log_info(f"  生成議事録(.md): {md_path}")
        log_info("============================================================")
        return 0

    except Exception as e:
        log_error(f"実行中にエラーが発生しました: {e}")
        return 1


if __name__ == "__main__":
    sys.exit(main())

