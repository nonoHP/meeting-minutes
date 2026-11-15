/**
 * src/utils/geminiClient.js
 * Gemini 4 Hydrogen (および Gemini 4 Argon / Carbon 等) による
 * 話者認識・声紋記憶照合文字起こし＆2万文字超対応階層型要約エンジン
 *
 * 主な機能:
 * 1. Gemini File API (Resumable Upload + 自動DELETEクリーンアップ) と inlineData の自動ハイブリッド送信
 * 2. 登録済み話者の12秒声紋サンプル同時入力と参加者フィルタ (--members 相当)
 * 3. 未登録話者の一貫した仮ID識別 (未知の話者A, 未知の話者B...) と前チャンク末尾文脈引き継ぎ
 * 4. APIレート制限 (429) や一時エラー時の指数バックオフリトライ (最大3回)
 * 5. 通しタイムスタンプ [HH:MM:SS] のオフセット加算補正
 * 6. 20,000文字超の長時間会議における 2段階階層型要約 (Part別中間要約 -> 最終議事録統合)
 */

import { blobToBase64, formatHms } from './audioProcessor.js';
import { generateSpeakerMemoryMarkdown } from './storage.js';

const GEMINI_API_BASE = 'https://generativelanguage.googleapis.com/v1beta';
const GEMINI_UPLOAD_BASE = 'https://generativelanguage.googleapis.com/upload/v1beta/files';
const HIERARCHICAL_CHAR_THRESHOLD = 20000;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * チャンク内の相対タイムスタンプ [MM:SS] または [HH:MM:SS] にチャンク開始オフセット秒数を加算し、
 * 会議全体の通しタイムスタンプ [HH:MM:SS] に正規化する
 */
export function adjustTimestampsInTranscript(transcriptText, offsetSeconds, chunkDurationSec) {
  const tsPattern = /\[(\d{1,2}):(\d{2})(?::(\d{2}))?\]/g;

  return String(transcriptText || '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) =>
      line.replace(tsPattern, (_, g1, g2, g3) => {
        const rawSec =
          g3 !== undefined
            ? Number(g1) * 3600 + Number(g2) * 60 + Number(g3)
            : Number(g1) * 60 + Number(g2);

        const totalSec =
          offsetSeconds > 0 && rawSec >= offsetSeconds && rawSec > chunkDurationSec + 60
            ? rawSec
            : offsetSeconds + rawSec;

        return `[${formatHms(totalSec)}]`;
      })
    )
    .join('\n');
}

/**
 * 全文文字起こしから `未知の話者A`, `未知の話者B` 等の代表的なタイムスタンプと発言抜粋を自動抽出する
 */
export function extractUnknownSpeakersFromTranscript(rawTranscript) {
  const lines = String(rawTranscript || '').split(/\r?\n/);
  const map = new Map();

  const lineRegex = /^\[(\d{2}:\d{2}:\d{2})\]\s*(未知の話者[A-Z0-9Ａ-Ｚ０-９]+)\s*[:：]\s*(.+)$/;
  for (const line of lines) {
    const m = line.trim().match(lineRegex);
    if (!m) continue;
    const [, timestamp, speakerId, utterance] = m;
    const existing = map.get(speakerId);
    // より長い（声紋12秒切り出しに適した明瞭な）発言を代表抜粋として優先保存
    if (!existing || utterance.length > existing.utterance.length) {
      map.set(speakerId, {
        speakerId,
        timestamp,
        utterance: utterance.slice(0, 120),
        count: (existing?.count || 0) + 1,
      });
    } else {
      existing.count += 1;
    }
  }

  return Array.from(map.values()).sort((a, b) => a.speakerId.localeCompare(b.speakerId));
}

/**
 * Gemini File API (Resumable Upload) で音声Blobをアップロードする
 */
export async function uploadBlobToGeminiFileApi(apiKey, blob, displayName = 'audio_chunk') {
  const mimeType = blob.type || 'audio/wav';
  const startResp = await fetch(`${GEMINI_UPLOAD_BASE}?key=${encodeURIComponent(apiKey)}`, {
    method: 'POST',
    headers: {
      'X-Goog-Upload-Protocol': 'resumable',
      'X-Goog-Upload-Command': 'start',
      'X-Goog-Upload-Header-Content-Length': String(blob.size),
      'X-Goog-Upload-Header-Content-Type': mimeType,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ file: { display_name: displayName } }),
  });

  if (!startResp.ok) {
    const errText = await startResp.text();
    throw new Error(`Gemini File API 初期化失敗 (${startResp.status}): ${errText}`);
  }

  const uploadUrl = startResp.headers.get('x-goog-upload-url');
  if (!uploadUrl) {
    throw new Error('Gemini File API のアップロードURLが取得できませんでした。');
  }

  const uploadResp = await fetch(uploadUrl, {
    method: 'POST',
    headers: {
      'Content-Length': String(blob.size),
      'X-Goog-Upload-Offset': '0',
      'X-Goog-Upload-Command': 'upload, finalize',
    },
    body: blob,
  });

  if (!uploadResp.ok) {
    const errText = await uploadResp.text();
    throw new Error(`Gemini File API アップロード失敗 (${uploadResp.status}): ${errText}`);
  }

  const data = await uploadResp.json();
  let fileInfo = data.file;

  // PROCESSING の場合は ACTIVE になるまでポーリング
  for (let i = 0; i < 30 && fileInfo?.state === 'PROCESSING'; i++) {
    await sleep(1500);
    const checkResp = await fetch(
      `${GEMINI_API_BASE}/${fileInfo.name}?key=${encodeURIComponent(apiKey)}`
    );
    if (checkResp.ok) {
      fileInfo = await checkResp.json();
    }
  }

  return fileInfo;
}

/**
 * Gemini File API 上の一時ファイルを削除する（クリーンアップ）
 */
export async function deleteGeminiUploadedFile(apiKey, fileName) {
  if (!fileName) return;
  try {
    await fetch(`${GEMINI_API_BASE}/${fileName}?key=${encodeURIComponent(apiKey)}`, {
      method: 'DELETE',
    });
  } catch (e) {
    console.warn(`Gemini File API 一時ファイル削除失敗 (${fileName}):`, e);
  }
}

/**
 * 指数バックオフリトライ付き Gemini generateContent 呼び出し
 */
export async function callGeminiGenerateContentWithRetry({
  apiKey,
  modelId = 'gemini-4-hydrogen',
  systemInstruction = '',
  parts = [],
  temperature = 0.1,
  maxRetries = 3,
  onStatus = () => {},
}) {
  let currentModel = modelId.replace(/^models\//, '');
  let lastError = null;

  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      const url = `${GEMINI_API_BASE}/models/${encodeURIComponent(
        currentModel
      )}:generateContent?key=${encodeURIComponent(apiKey)}`;

      const body = {
        contents: [{ role: 'user', parts }],
        generationConfig: { temperature },
      };

      if (systemInstruction) {
        body.systemInstruction = {
          parts: [{ text: systemInstruction }],
        };
      }

      const resp = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });

      if (!resp.ok) {
        const errText = await resp.text();
        // モデル未対応(404)の場合は gemini-4-hydrogen または gemini-3.1-flash-lite へフォールバック
        if (resp.status === 404 && currentModel !== 'gemini-4-hydrogen') {
          onStatus(`モデル ${currentModel} が見つからないため gemini-4-hydrogen に切り替えます...`);
          currentModel = 'gemini-4-hydrogen';
          continue;
        }
        throw new Error(`HTTP ${resp.status}: ${errText}`);
      }

      const data = await resp.json();
      const text =
        data?.candidates?.[0]?.content?.parts
          ?.map((p) => p.text || '')
          .join('')
          .trim() || '';

      if (!text) {
        throw new Error('モデルから空の応答が返されました。');
      }
      return text;
    } catch (err) {
      lastError = err;
      if (attempt < maxRetries) {
        const waitSec = Math.pow(2, attempt) * 4; // 8秒, 16秒
        onStatus(
          `API通信エラー (${err.message.slice(0, 80)}) -> ${waitSec}秒後にリトライします (${attempt}/${maxRetries})...`
        );
        await sleep(waitSec * 1000);
      }
    }
  }

  throw new Error(`Gemini API 呼び出しが最大リトライ回数 (${maxRetries}回) に達しました: ${lastError?.message}`);
}

/**
 * 1つの音声チャンクを声紋サンプル群と照合しながら文字起こしする
 */
export async function transcribeAudioChunk({
  apiKey,
  modelId = 'gemini-4-hydrogen',
  chunk,
  totalChunks,
  chunkDurationSec,
  selectedSpeakers = [],
  previousContextTail = '',
  terminologyDict = [],
  onStatus = () => {},
}) {
  let uploadedFileObj = null;

  try {
    const parts = [];

    // 1. 選択された参加メンバーの声紋サンプル（12秒）および事前登録プロフィールを分離して整理
    const validSpeakers = selectedSpeakers.filter((s) => s.audioBase64);
    const profileOnlySpeakers = selectedSpeakers.filter((s) => !s.audioBase64);

    if (validSpeakers.length > 0) {
      parts.push({
        text:
          '【事前登録された参加者の声紋サンプル一覧】\n' +
          '以下の音声データは、会議参加者の登録済み声紋サンプル（各12秒）です。声の高さ・声質・話し方の特徴を記憶し、後続の会議音声チャンク内の話者識別に必ず使用してください。',
      });

      validSpeakers.forEach((sp, i) => {
        parts.push({
          text: `▼ 声紋登録済み話者 ${i + 1}: 氏名=「${sp.name}」 / 役職・所属=「${
            sp.role || '未設定'
          }」 / 補足説明・特徴=「${sp.notes || '特記事項なし'}」の声紋サンプル音声:`,
        });
        parts.push({
          inlineData: {
            mimeType: sp.mimeType || 'audio/wav',
            data: sp.audioBase64,
          },
        });
      });
    }

    if (profileOnlySpeakers.length > 0) {
      const profileLines = profileOnlySpeakers.map(
        (sp, i) =>
          `${i + 1}. 氏名=「${sp.name}」 / 役職・所属=「${sp.role || '未設定'}」 / 補足説明・推測ヒント=「${
            sp.notes || '特記事項なし'
          }」`
      );
      parts.push({
        text:
          '【声紋未登録の事前参加者リスト（補足説明から話者を推測・特定すること）】\n' +
          '以下のメンバーは今回の会議に参加していますが、声紋サンプルはまだありません。\n' +
          '音声内の呼びかけ（「〇〇さん」等）、会話の文脈、担当領域、役職、声質・話し方の補足説明を手がかりに、該当する人物の発言には可能な限りその登録氏名（確信が持てない場合は `未知の話者A` 等）を割り当ててください：\n' +
          profileLines.join('\n'),
      });
    }

    // 2. 本編チャンク音声の添付（14MB以下は高速なinlineData、14MB超はGemini File APIを使用）
    parts.push({
      text: `【文字起こし対象の本編会議音声】\nこれより添付する音声データは、会議全体の Part ${
        chunk.index + 1
      } / ${totalChunks}（全体タイムスタンプ区間: ${formatHms(chunk.startSec)} 〜 ${formatHms(
        chunk.endSec
      )}）です。`,
    });

    if (chunk.blob.size <= 14 * 1024 * 1024) {
      const b64 = await blobToBase64(chunk.blob);
      parts.push({
        inlineData: {
          mimeType: chunk.mimeType || 'audio/wav',
          data: b64,
        },
      });
    } else {
      onStatus(
        `チャンク [${chunk.index + 1}/${totalChunks}] (${(chunk.blob.size / (1024 * 1024)).toFixed(
          1
        )}MB) を Gemini File API へアップロード中...`
      );
      uploadedFileObj = await uploadBlobToGeminiFileApi(
        apiKey,
        chunk.blob,
        `chunk_${String(chunk.index).padStart(3, '0')}`
      );
      parts.push({
        fileData: {
          mimeType: uploadedFileObj.mimeType || chunk.mimeType || 'audio/wav',
          fileUri: uploadedFileObj.uri,
        },
      });
    }

    // 3. 用語辞書と前チャンク文脈の組み立て
    const speakerNamesStr =
      validSpeakers.length > 0
        ? validSpeakers.map((s) => `「${s.name}」`).join('、')
        : '（声紋サンプルなし）';

    const profileOnlyNamesStr =
      profileOnlySpeakers.length > 0
        ? profileOnlySpeakers.map((s) => `「${s.name}」(${s.role || '役職なし'})`).join('、')
        : '';

    const dictLines =
      Array.isArray(terminologyDict) && terminologyDict.length > 0
        ? '\n【専門用語・固有名詞の誤変換補正辞書】\n' +
          terminologyDict
            .map((d) => `- 「${d.wrong}」と聞こえた場合は「${d.correct}」（${d.note || ''}）に補正`)
            .join('\n')
        : '';

    const contextSection = previousContextTail
      ? `\n【直前チャンク末尾の文脈・登場済み話者情報（話者IDの一貫性維持用）】\n` +
        `以下は直前チャンクの末尾数行です。既に登場している氏名や『未知の話者A』『未知の話者B』等の声質・役割を引き継ぎ、同一人物には必ず同じ話者名を割り当ててください:\n---\n${previousContextTail}\n---\n`
      : '';

    parts.push({
      text: `上記の会議音声（Part ${chunk.index + 1}/${totalChunks}）を、最初から最後まで一言一句漏らさず高精度に日本語で全文文字起こししてください。

【厳守ルール】
1. フォーマット:
   各発言は以下の形式で1行ずつ出力してください（タイムスタンプはこのチャンク音声内の経過時間 [00:00:00] から始まる [HH:MM:SS] または [MM:SS] で記載）:
   [00:01:15] 話者名: 発言内容

2. 話者認識・声紋照合・補足説明による話者推測:
   - 冒頭に添付した声紋サンプル（${speakerNamesStr}）と声質・話し方・文脈を照合し、一致する人物は必ずその登録氏名で出力してください。${
     profileOnlyNamesStr
       ? `\n   - 事前登録された参加者候補（${profileOnlyNamesStr}）については、提供された「役職・所属」や「補足説明・特徴」および会話内の呼びかけ・文脈から誰が話しているかを積極的に推測し、特定できた場合はその氏名で出力してください。`
       : ''
   }
   - 上記のいずれにも該当・特定できない未登録の話者は、未知の話者A、未知の話者B、未知の話者C... のように一貫した仮IDで明確に区別してください。
${contextSection}${dictLines}
3. 省略・要約・推測の完全禁止:
   - 「（以下省略）」などの省略は一切禁止します。音声の最後まで全文を文字起こししてください。
   - 音声に含まれない事実や数値（金額・日付・決定事項等）を推測で補完しないでください。
   - 完全に無音または雑音のみの場合は [00:00:00] （無音・休憩区間） とだけ出力してください。`,
    });

    const rawText = await callGeminiGenerateContentWithRetry({
      apiKey,
      modelId,
      systemInstruction:
        'あなたはプロの会議速記官および音響声紋アナリストです。与えられた声紋サンプルを基準に話者を正確に特定し、推測や省略を一切行わず、タイムスタンプ付きの正確な文字起こしテキストのみを出力してください。',
      parts,
      temperature: 0.1,
      maxRetries: 3,
      onStatus,
    });

    return adjustTimestampsInTranscript(rawText, chunk.startSec, chunkDurationSec);
  } finally {
    if (uploadedFileObj?.name) {
      await deleteGeminiUploadedFile(apiKey, uploadedFileObj.name);
    }
  }
}

/**
 * 全文文字起こしから最終議事録を生成する。
 * 20,000文字を超える長時間会議の場合は、Part別中間要約（interimSummary）を経て最終統合議事録を生成する。
 */
export async function generateHierarchicalMinutesFromTranscript({
  apiKey,
  modelId = 'gemini-4-hydrogen',
  rawTranscript,
  audioFileName,
  speakers = [],
  selectedSpeakers = null,
  terminologyDict = [],
  minutesTemplate = '',
  onStatus = () => {},
}) {
  const dictText =
    Array.isArray(terminologyDict) && terminologyDict.length > 0
      ? terminologyDict.map((d) => `| ${d.wrong} | ${d.correct} | ${d.note || ''} |`).join('\n')
      : '';

  const speakerMemoryMd = generateSpeakerMemoryMarkdown(speakers);
  const activeParticipants = Array.isArray(selectedSpeakers) && selectedSpeakers.length > 0
    ? selectedSpeakers
    : speakers;
  const participantsPromptBlock = activeParticipants.length > 0
    ? '\n【今回の会議の登録済み参加者リスト（氏名・役職・補足説明）】\n' +
      activeParticipants
        .map(
          (s) =>
            `- ${s.name}${s.role ? `（${s.role}）` : ''}: ${s.notes || '補足なし'} [${
              s.audioBase64 ? '声紋登録済' : '声紋未登録・補足情報から推測対象'
            }]`
        )
        .join('\n')
    : '';

  const systemInstruction = `あなたは優秀なエグゼクティブ議事録作成AIです。
以下の『文体ルール・推測禁止ガードレール・用語補正辞書』および『登録済み話者メモリ』を厳守し、文字起こしに存在する事実・数値・固有名詞・決定事項・ToDo・発言者の意図を一切漏らさず構造化してください。

【文体・推測禁止ガードレール】
1. 原則として「だ・である」調または簡潔な体言止め・箇条書きを使用し、結論ファーストで記述する。
2. フィラー（「あー」「えーっと」等）はすべて除去する。
3. 文字起こしに存在しない金額、日付、パーセンテージ、決定事項、担当者、期限を推測で捏造してはならない。未定の場合は「未定（要確認）」と明記する。
4. 重要な発言、決定事項、ToDoには必ず通しタイムスタンプ [HH:MM:SS] と発言者名を付記する。
5. 文字起こし内に「未知の話者A」等が残っている場合は、上記「登録済み参加者リスト」の役職や補足説明・会話文脈と照合し、該当する可能性が高い人物を推定して表記（またはセクション6に候補提示）してください。

【用語補正辞書】
| 誤変換例 | 正しい表記 | 備考 |
|---|---|---|
${dictText}

【登録済み話者メモリ】
${speakerMemoryMd}
${participantsPromptBlock}`;

  let interimSummary = '';
  let sourceForFinal = rawTranscript;
  let sourceLabel = '全文文字起こしデータ';

  if (rawTranscript.length > HIERARCHICAL_CHAR_THRESHOLD) {
    onStatus(
      `文字起こしが ${rawTranscript.length.toLocaleString()} 文字（2万文字超）のため、Part別中間要約（階層型要約）を開始します...`
    );

    const parts = rawTranscript
      .split(/(?=^--- Part \d+ .*?---$)/m)
      .map((p) => p.trim())
      .filter((p) => p.startsWith('--- Part'));

    const interimSections = [
      `# 中間要約ログ: ${audioFileName}`,
      `- 生成日時: ${new Date().toLocaleString('ja-JP')}`,
      `- 元文字起こし文字数: ${rawTranscript.length.toLocaleString()} 文字 (${parts.length} パート)`,
      '',
      '---',
      '',
    ];

    for (let i = 0; i < parts.length; i++) {
      const partText = parts[i];
      const headerLine = partText.split(/\r?\n/)[0] || `Part ${i + 1}`;
      onStatus(`階層型要約：中間要約を作成中 [${i + 1}/${parts.length}] (${headerLine})...`);

      const partPrompt = `以下は長時間会議の ${headerLine} の全文文字起こしです。
後続の最終議事録統合で一切の情報欠落が起きないよう、以下の項目を詳細に抽出してMarkdownで出力してください。

1. **このパートで議論されたトピック一覧とタイムスタンプ範囲 [HH:MM:SS - HH:MM:SS]**
2. **重要な発言・提示された全数値・固有名詞・条件・懸念点（必ず発言者名と [HH:MM:SS] を付記）**
3. **このパート内で合意・決定した事項（[HH:MM:SS] 付き）**
4. **発生したToDo・確認事項（担当者・期限・[HH:MM:SS] 付き）**
5. **保留事項（ペンディング）**
6. **未知の話者（未知の話者A 等）が登場した場合、声紋切り出しに適した代表的なタイムスタンプ [HH:MM:SS] と発言抜粋**

=== 対象パート文字起こし ===
${partText}`;

      const partSummary = await callGeminiGenerateContentWithRetry({
        apiKey,
        modelId,
        systemInstruction,
        parts: [{ text: partPrompt }],
        temperature: 0.1,
        maxRetries: 3,
        onStatus,
      });

      interimSections.push(`## ${headerLine}\n\n${partSummary}\n\n---\n`);
      interimSummary = interimSections.join('\n');
    }

    sourceForFinal = interimSummary;
    sourceLabel = '全パート中間要約（階層型要約データ）';
  } else {
    onStatus(`全文文字起こし（${rawTranscript.length.toLocaleString()} 文字）から最終議事録を生成中...`);
  }

  const finalPrompt = `以下の「${sourceLabel}」をもとに、指定された「議事録出力テンプレート」に沿って最終議事録を作成してください。

【重要事項】
- 会議の決定事項（結論ファースト）、担当者・期限付きのToDo一覧表、トピック別議論詳細、保留事項を漏れなく記載すること。
- 数値・固有名詞・タイムスタンプ [HH:MM:SS] を正確に保持すること。
- 文字起こし内に 未知の話者A、未知の話者B などの未登録話者が存在する場合は、テンプレート末尾の「6. 未知の話者（未登録メンバー）の確認」セクションに代表的なタイムスタンプと発言抜粋を必ず記載すること。

=== 議事録出力テンプレート ===
${minutesTemplate}

=== ${sourceLabel}（元音声: ${audioFileName}） ===
${sourceForFinal}`;

  const finalMinutes = await callGeminiGenerateContentWithRetry({
    apiKey,
    modelId,
    systemInstruction,
    parts: [{ text: finalPrompt }],
    temperature: 0.1,
    maxRetries: 3,
    onStatus,
  });

  return {
    interimSummary,
    finalMinutes,
  };
}
