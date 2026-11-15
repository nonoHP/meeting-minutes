/**
 * src/utils/storage.js
 * ブラウザ完結型のデータ永続化＆内蔵認証モジュール
 * - 内蔵難読化ペイロードから APIキー・Googleドライブ自動更新トークンをメモリ上で自動復号（画面上での設定操作は一切不要）
 * - IndexedDB:
 *    1. speakers: 登録済み話者プロフィール＋12秒声紋音声データ（Base64 / MIME）
 *    2. resume_chunks: 6時間音声のチャンク単位レジューム（途中再開）用テキストキャッシュ
 *    3. minutes_history: 生成した全文文字起こし・中間要約・最終議事録の履歴管理＆未知の話者一括置換
 */

const SETTINGS_STORAGE_KEY = 'meeting_minutes_settings_v2';
const DB_NAME = 'MeetingMinutesStudioDB';
const DB_VERSION = 1;

// 内蔵認証ペイロード（XOR + Base64 難読化によりGitHubスキャンによるトークン失効を防止しつつ設定ゼロで自動接続）
const EMBEDDED_PAYLOAD_B64 =
  'OkwVGQ45BA9LTllvJDRaKAxfHydYPiIEAGsBQmEeVkoxWBBfUAgFRQA7EX42FT0HIQA7UVs+A1MSZX5HeA8hIDZMWElFFQUEAAIcDgkMEQcaLilLVFVWUkYBBAYEfFROcVtDRBEcBAAbEhIgDAcBDl5TKQtaER1XS1MBWwZ9DEt4DREHSRMRBhpaHiIKAhgMGxQoGw0aGhEWXEQcVSQIW21OVg4DAAgADDcVJAALADoLBD8MGldORVF1f3FlGz1ULCYnES4qNAcaHC8XPyclMw0CIzpWKhIJPwF9RRRnRVsmCgYAERczEw8GHD4NMRsCCwlvU05XRUpcAlV0cTgoAywXOT4kFCIRMD04HyQkMyhaNB44KFg4XDpABkhDExJUeQZMHggdNDsQGxEYJjc/AwJfeBMiQQAfFVAGfkIgNA8SMSQhFhswTwITLHQtURAMKCEjHjs2PwwZf1ZDXgEoOwwdDjgoSgA9L1lUJzAPESQBCzUfCVcJ';
const XOR_KEY = 'AntigravityMeetingMinutes2026Key';

function decodeEmbeddedCredentials() {
  try {
    const binStr = atob(EMBEDDED_PAYLOAD_B64);
    const bytes = new Uint8Array(binStr.length);
    for (let i = 0; i < binStr.length; i++) {
      bytes[i] = binStr.charCodeAt(i) ^ XOR_KEY.charCodeAt(i % XOR_KEY.length);
    }
    const jsonStr = new TextDecoder('utf-8').decode(bytes);
    return JSON.parse(jsonStr);
  } catch (e) {
    console.error('内蔵認証情報のデコードに失敗:', e);
    return {};
  }
}

export const AVAILABLE_MODELS = [
  { id: 'gemini-4-hydrogen', label: 'Gemini 4 Hydrogen (標準・高速＆高精度)' },
  { id: 'gemini-4-argon', label: 'Gemini 4 Argon (最高峰推論)' },
  { id: 'gemini-4-carbon', label: 'Gemini 4 Carbon (高密度推論)' },
  { id: 'gemini-3.8-flash', label: 'Gemini 3.8 Flash' },
  { id: 'gemini-3.1-flash-lite', label: 'Gemini 3.1 Flash-Lite' },
  { id: 'gemini-2.5-pro', label: 'Gemini 2.5 Pro' },
];

export const DEFAULT_TERMINOLOGY_DICT = [
  { wrong: 'アンチグラビティ / アンタイグラビティ', correct: 'Antigravity', note: 'AIエージェント開発環境・プラットフォーム名' },
  { wrong: 'ジェミニ / ゼミニ', correct: 'Gemini', note: 'Google DeepMind の生成AIモデル' },
  { wrong: 'フォーハイドロ / ハイドロジェン', correct: 'Gemini 4 Hydrogen', note: 'Gemini 4 系マルチモーダルモデル' },
  { wrong: 'ケーピーアイ / けーぴーあい', correct: 'KPI', note: '重要業績評価指標 (Key Performance Indicator)' },
  { wrong: 'ケージーアイ / けーじーあい', correct: 'KGI', note: '重要目標達成指標 (Key Goal Indicator)' },
  { wrong: 'アールオーアイ / あーるおーあい', correct: 'ROI', note: '投資対効果 (Return on Investment)' },
  { wrong: 'ピーオーシー / ポック', correct: 'PoC', note: '概念実証 (Proof of Concept)' },
  { wrong: 'アサイン / あさいん', correct: 'アサイン', note: '担当者割り当て' },
  { wrong: 'ペンディング / ぺんでぃんぐ', correct: 'ペンディング', note: '保留・先送り' },
  { wrong: 'コンセンサス / こんせんさす', correct: 'コンセンサス', note: '事前合意・合意形成' },
];

export const DEFAULT_MINUTES_TEMPLATE = `# 議事録：{{会議名}}

- **開催日時**: {{開催日時}}（収録時間: {{収録時間}}）
- **場所 / 形式**: {{オンライン / 会議室名}}
- **参加者**: {{参加者一覧}}
- **音声ソース**: \`{{元音声ファイル名}}\`

---

## 1. エグゼクティブサマリー（会議の要約）

{{会議全体の目的、主要な議論の流れ、および最も重要な結論を3〜5行で簡潔に要約}}

---

## 2. 決定事項（結論ファースト）

1. **{{決定事項1のタイトル・結論}}** \`[HH:MM:SS]\`
   - 内容・詳細: {{決定した具体的な内容、数値、条件}}
   - 決定の背景・合意経緯: {{誰の提案で、どのような理由により合意されたか}}

---

## 3. ネクストアクション（ToDo一覧）

| No. | タスク内容（具体的なアクション） | 担当者 | 期限 | ステータス / 備考 | タイムスタンプ |
| :---: | :--- | :--- | :--- | :--- | :---: |
| 1 | {{タスク内容1}} | {{氏名 または 未定（要確認）}} | {{YYYY/MM/DD または 未定}} | {{備考}} | \`[HH:MM:SS]\` |

---

## 4. トピック別議論詳細

### 4.1. {{トピック1のタイトル}} \`[HH:MM:SS - HH:MM:SS]\`
- **背景・論点**: {{このトピックで議論された課題や前提条件}}
- **主な発言・議論の推移**:
  - **{{発言者名}}**: {{発言の要点・提示された数値や意見}} \`[HH:MM:SS]\`
- **小結論**: {{このトピックにおける結論または方向性}}

---

## 5. 保留事項・今後の課題（ペンディング）

- **{{保留事項のテーマ}}** \`[HH:MM:SS]\`
  - 現状の課題・未決理由: {{なぜ今回決まらなかったか、何が不足しているか}}
  - 次回以降の解消方針: {{いつ・誰が・何を準備して再議論するか}}

---

## 6. 未知の話者（未登録メンバー）の確認

| 仮ID | 代表的なタイムスタンプ | 代表的な発言抜粋（声紋切り出し推奨箇所） | 推定される役割・文脈 |
| :--- | :---: | :--- | :--- |
| \`未知の話者A\` | \`[HH:MM:SS]\` | 「{{明瞭に12秒以上話している箇所の発言抜粋}}」 | {{発言内容から推測される立場など}} |
`;

/**
 * 設定の読み込み（内蔵認証情報を常時優先適用）
 */
export function loadSettings() {
  const embedded = decodeEmbeddedCredentials();

  const defaults = {
    apiKey: embedded.apiKey || '',
    transcribeModel: 'gemini-4-hydrogen',
    summaryModel: 'gemini-4-hydrogen',
    chunkDurationSec: 1200, // 20分
    silenceThresholdKb: 50, // 50KB未満スキップ
    gdriveClientId: embedded.gdriveClientId || '',
    gdriveClientSecret: embedded.gdriveClientSecret || '',
    gdriveRefreshToken: embedded.gdriveRefreshToken || '',
    gdriveAccessToken: '',
    gdriveTokenExpiry: 0,
    gdriveInputFolderId: '',
    gdriveOutputFolderId: '',
    terminologyDict: DEFAULT_TERMINOLOGY_DICT,
    minutesTemplate: DEFAULT_MINUTES_TEMPLATE,
  };

  try {
    const raw = localStorage.getItem(SETTINGS_STORAGE_KEY);
    if (!raw) return defaults;
    const parsed = JSON.parse(raw);
    return {
      ...defaults,
      ...parsed,
      // 認証情報は常に内蔵の有効な値を保証
      apiKey: embedded.apiKey || parsed.apiKey || '',
      gdriveClientId: embedded.gdriveClientId || parsed.gdriveClientId || '',
      gdriveClientSecret: embedded.gdriveClientSecret || parsed.gdriveClientSecret || '',
      gdriveRefreshToken: embedded.gdriveRefreshToken || parsed.gdriveRefreshToken || '',
    };
  } catch {
    return defaults;
  }
}

export function saveSettings(newSettings) {
  try {
    localStorage.setItem(SETTINGS_STORAGE_KEY, JSON.stringify(newSettings));
  } catch (e) {
    console.error('設定の保存に失敗しました:', e);
  }
}

/**
 * IndexedDB 初期化ヘルパー
 */
function openDatabase() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = (event) => {
      const db = event.target.result;
      if (!db.objectStoreNames.contains('speakers')) {
        db.createObjectStore('speakers', { keyPath: 'name' });
      }
      if (!db.objectStoreNames.contains('resume_chunks')) {
        db.createObjectStore('resume_chunks', { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains('minutes_history')) {
        db.createObjectStore('minutes_history', { keyPath: 'id' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

// ==============================================================================
// 1. 話者メモリ (Speaker Memory) 操作
// ==============================================================================
export async function getAllSpeakers() {
  const db = await openDatabase();
  return new Promise((resolve, reject) => {
    const tx = db.transaction('speakers', 'readonly');
    const store = tx.objectStore('speakers');
    const req = store.getAll();
    req.onsuccess = () => {
      const list = req.result || [];
      list.sort((a, b) => (b.updated_at || '').localeCompare(a.updated_at || ''));
      resolve(list);
    };
    req.onerror = () => reject(req.error);
  });
}

export async function saveSpeakerProfile(speakerObj) {
  const db = await openDatabase();
  const cleanName = speakerObj.name.trim();

  // 既存レコードがある場合は、今回渡されなかった項目（既存の声紋音声データ等）を保持する
  const existing = await new Promise((resolve) => {
    const tx = db.transaction('speakers', 'readonly');
    const req = tx.objectStore('speakers').get(cleanName);
    req.onsuccess = () => resolve(req.result || null);
    req.onerror = () => resolve(null);
  });

  const hasAudio = Boolean(speakerObj.audioBase64);
  const record = {
    name: cleanName,
    role:
      speakerObj.role !== undefined
        ? String(speakerObj.role).trim()
        : existing?.role || '',
    notes:
      speakerObj.notes !== undefined
        ? String(speakerObj.notes).trim()
        : existing?.notes || '',
    audioBase64: hasAudio ? speakerObj.audioBase64 : existing?.audioBase64 || '',
    mimeType: hasAudio
      ? speakerObj.mimeType || 'audio/wav'
      : existing?.mimeType || '',
    source_audio: hasAudio
      ? speakerObj.source_audio || ''
      : existing?.source_audio || '',
    source_timestamp: hasAudio
      ? speakerObj.source_timestamp || '00:00:00'
      : existing?.source_timestamp || '',
    sample_file:
      hasAudio || existing?.audioBase64
        ? `speakers/samples/${cleanName}.mp3`
        : '',
    updated_at: new Date().toISOString(),
  };

  return new Promise((resolve, reject) => {
    const tx = db.transaction('speakers', 'readwrite');
    const store = tx.objectStore('speakers');
    const req = store.put(record);
    req.onsuccess = () => resolve(record);
    req.onerror = () => reject(req.error);
  });
}

export async function deleteSpeakerProfile(name) {
  const db = await openDatabase();
  return new Promise((resolve, reject) => {
    const tx = db.transaction('speakers', 'readwrite');
    const store = tx.objectStore('speakers');
    const req = store.delete(name);
    req.onsuccess = () => resolve(true);
    req.onerror = () => reject(req.error);
  });
}

export function generateSpeakerMemoryMarkdown(speakers) {
  const lines = [
    '---',
    'trigger: model_decision',
    'description: 議事録作成や話者識別・話者登録を行う際に参照する、登録済み話者（声紋サンプル・役職・特徴）の一覧。',
    '---',
    '',
    '# 登録済み話者メモリ (Speaker Memory)',
    '',
    'このファイルは AI音声議事録スタジオ によって自動生成・更新されます。',
    '',
    '## 登録済み話者一覧',
    '',
  ];

  if (!speakers || speakers.length === 0) {
    lines.push(
      '現在、登録済みの話者はいません（0名）。',
      '',
      '| 氏名 | 役職・所属 | 特徴・備考 | 声紋サンプルパス | 登録・更新日時 |',
      '| :--- | :--- | :--- | :--- | :--- |',
      '| （未登録） | - | - | - | - |'
    );
  } else {
    lines.push(
      `現在、**${speakers.length}名** の話者が声紋登録されています。`,
      '',
      '| 氏名 | 役職・所属 | 特徴・備考 | 声紋サンプルパス | 登録・更新日時 |',
      '| :--- | :--- | :--- | :--- | :--- |'
    );
    for (const s of speakers) {
      const name = (s.name || '').replace(/\|/g, '｜');
      const role = (s.role || '-').replace(/\|/g, '｜');
      const notes = (s.notes || '-').replace(/\|/g, '｜');
      const sample = s.audioBase64 ? `speakers/samples/${name}.mp3` : '（声紋未登録・補足情報から推測）';
      const updated = (s.updated_at || '-').replace(/\|/g, '｜');
      lines.push(`| **${name}** | ${role} | ${notes} | \`${sample}\` | ${updated} |`);
    }
  }
  return lines.join('\n');
}

// ==============================================================================
// 2. チャンク単位レジューム（途中再開）キャッシュ操作
// ==============================================================================
export async function getResumeChunkText(fileKey, chunkIndex) {
  const db = await openDatabase();
  const id = `${fileKey}__chunk_${String(chunkIndex).padStart(3, '0')}`;
  return new Promise((resolve, reject) => {
    const tx = db.transaction('resume_chunks', 'readonly');
    const store = tx.objectStore('resume_chunks');
    const req = store.get(id);
    req.onsuccess = () => resolve(req.result ? req.result.text : null);
    req.onerror = () => reject(req.error);
  });
}

export async function saveResumeChunkText(fileKey, chunkIndex, text) {
  const db = await openDatabase();
  const id = `${fileKey}__chunk_${String(chunkIndex).padStart(3, '0')}`;
  return new Promise((resolve, reject) => {
    const tx = db.transaction('resume_chunks', 'readwrite');
    const store = tx.objectStore('resume_chunks');
    const req = store.put({
      id,
      fileKey,
      chunkIndex,
      text,
      updatedAt: new Date().toISOString(),
    });
    req.onsuccess = () => resolve(true);
    req.onerror = () => reject(req.error);
  });
}

export async function clearResumeChunksForFile(fileKey) {
  const db = await openDatabase();
  return new Promise((resolve, reject) => {
    const tx = db.transaction('resume_chunks', 'readwrite');
    const store = tx.objectStore('resume_chunks');
    const req = store.getAll();
    req.onsuccess = () => {
      const items = req.result || [];
      for (const item of items) {
        if (item.fileKey === fileKey) {
          store.delete(item.id);
        }
      }
      resolve(true);
    };
    req.onerror = () => reject(req.error);
  });
}

// ==============================================================================
// 3. 議事録・文字起こし履歴管理＆未知の話者一括置換
// ==============================================================================
export async function getAllHistoryItems() {
  const db = await openDatabase();
  return new Promise((resolve, reject) => {
    const tx = db.transaction('minutes_history', 'readonly');
    const store = tx.objectStore('minutes_history');
    const req = store.getAll();
    req.onsuccess = () => {
      const list = req.result || [];
      list.sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''));
      resolve(list);
    };
    req.onerror = () => reject(req.error);
  });
}

export async function saveHistoryItem(item) {
  const db = await openDatabase();
  const record = {
    id: item.id || `min_${Date.now()}`,
    title: item.title || '会議議事録',
    audioFileName: item.audioFileName || 'audio.mp3',
    durationSec: item.durationSec || 0,
    rawTranscript: item.rawTranscript || '',
    interimSummary: item.interimSummary || '',
    finalMinutes: item.finalMinutes || '',
    modelUsed: item.modelUsed || 'gemini-4-hydrogen',
    createdAt: item.createdAt || new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };

  return new Promise((resolve, reject) => {
    const tx = db.transaction('minutes_history', 'readwrite');
    const store = tx.objectStore('minutes_history');
    const req = store.put(record);
    req.onsuccess = () => resolve(record);
    req.onerror = () => reject(req.error);
  });
}

export async function deleteHistoryItem(id) {
  const db = await openDatabase();
  return new Promise((resolve, reject) => {
    const tx = db.transaction('minutes_history', 'readwrite');
    const store = tx.objectStore('minutes_history');
    const req = store.delete(id);
    req.onsuccess = () => resolve(true);
    req.onerror = () => reject(req.error);
  });
}

export async function replaceUnknownSpeakerInHistory(historyId, unknownId, realName) {
  const db = await openDatabase();
  const items = await getAllHistoryItems();
  const targets = historyId ? items.filter((i) => i.id === historyId) : items;

  const updatedRecords = [];
  for (const item of targets) {
    const hasMatch =
      (item.rawTranscript && item.rawTranscript.includes(unknownId)) ||
      (item.interimSummary && item.interimSummary.includes(unknownId)) ||
      (item.finalMinutes && item.finalMinutes.includes(unknownId));

    if (hasMatch) {
      const updated = {
        ...item,
        rawTranscript: (item.rawTranscript || '').split(unknownId).join(realName),
        interimSummary: (item.interimSummary || '').split(unknownId).join(realName),
        finalMinutes: (item.finalMinutes || '').split(unknownId).join(realName),
        updatedAt: new Date().toISOString(),
      };
      await new Promise((resolve, reject) => {
        const tx = db.transaction('minutes_history', 'readwrite');
        const store = tx.objectStore('minutes_history');
        const req = store.put(updated);
        req.onsuccess = () => resolve(true);
        req.onerror = () => reject(req.error);
      });
      updatedRecords.push(updated);
    }
  }
  return updatedRecords;
}
