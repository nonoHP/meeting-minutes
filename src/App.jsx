import React, { useState, useEffect, useRef, useMemo } from 'react';
import {
  Mic,
  Upload,
  FileAudio,
  Sparkles,
  Users,
  UserPlus,
  History,
  Download,
  Copy,
  Check,
  Trash2,
  RefreshCw,
  Cloud,
  CloudUpload,
  Search,
  AlertCircle,
  CheckCircle2,
  FileText,
  Volume2,
  Scissors,
  ExternalLink,
  Plus,
  Edit3,
  ListPlus,
} from 'lucide-react';

import {
  AVAILABLE_MODELS,
  loadSettings,
  saveSettings,
  getAllSpeakers,
  saveSpeakerProfile,
  deleteSpeakerProfile,
  generateSpeakerMemoryMarkdown,
  getResumeChunkText,
  saveResumeChunkText,
  clearResumeChunksForFile,
  getAllHistoryItems,
  saveHistoryItem,
  deleteHistoryItem,
  replaceUnknownSpeakerInHistory,
} from './utils/storage.js';

import {
  formatHms,
  parseTimestampToSeconds,
  splitAudioFileIntoChunks,
  extractVoiceSample12Sec,
  getAudioDurationFromBlob,
  splitAudioIntoTwoFiles,
} from './utils/audioProcessor.js';

import {
  ensureValidDriveAccessToken,
  resolveAndDownloadDriveAudio,
  searchDriveFilesByName,
  uploadMinutesToGoogleDrive,
} from './utils/gdriveClient.js';

import {
  transcribeAudioChunk,
  generateHierarchicalMinutesFromTranscript,
  extractUnknownSpeakersFromTranscript,
} from './utils/geminiClient.js';

export default function App() {
  // ============================================================================
  // ステート管理（設定UIなし・開いた瞬間から自動認証）
  // ============================================================================
  const [activeTab, setActiveTab] = useState('pipeline'); // 'pipeline' | 'speakers' | 'history'
  const [settings, setSettings] = useState(() => loadSettings());
  const [speakers, setSpeakers] = useState([]);
  const [selectedMemberNames, setSelectedMemberNames] = useState([]);
  const [historyItems, setHistoryItems] = useState([]);

  // 音声ファイル・Googleドライブ入力状態
  const [inputMode, setInputMode] = useState('local'); // 'local' | 'gdrive'
  const [audioFile, setAudioFile] = useState(null);
  const [audioUrl, setAudioUrl] = useState('');
  const [audioDuration, setAudioDuration] = useState(0);
  const [currentPlayTime, setCurrentPlayTime] = useState(0);
  const audioRef = useRef(null);

  const [gdriveQuery, setGdriveQuery] = useState('');
  const [gdriveSearchResults, setGdriveSearchResults] = useState([]);
  const [isGdriveLoading, setIsGdriveLoading] = useState(false);

  // 音声2分割ダウンロード機能用ステート
  const [splitMode, setSplitMode] = useState('half'); // 'half' | 'current'
  const [isSplittingAudio, setIsSplittingAudio] = useState(false);
  const [splitProgressMsg, setSplitProgressMsg] = useState('');
  const [splitResult, setSplitResult] = useState(null);

  // パイプライン Step 2：音声登録時のインライン参加者追加・編集用ステート
  const [showInlineAddForm, setShowInlineAddForm] = useState(false);
  const [inlineBulkMode, setInlineBulkMode] = useState(false);
  const [inlineName, setInlineName] = useState('');
  const [inlineRole, setInlineRole] = useState('');
  const [inlineNotes, setInlineNotes] = useState('');
  const [inlineBulkText, setInlineBulkText] = useState('');
  const [editingSpeakerName, setEditingSpeakerName] = useState(null);

  // パイプライン実行・チャンク状態
  const [isProcessing, setIsProcessing] = useState(false);
  const [statusMessage, setStatusMessage] = useState('');
  const [errorMessage, setErrorMessage] = useState('');
  const [successNotice, setSuccessNotice] = useState('');
  const [chunkStatuses, setChunkStatuses] = useState([]);
  const [forceRetranscribe, setForceRetranscribe] = useState(false);

  // 出力結果状態
  const [currentHistoryId, setCurrentHistoryId] = useState(null);
  const [meetingTitle, setMeetingTitle] = useState('');
  const [rawTranscript, setRawTranscript] = useState('');
  const [interimSummary, setInterimSummary] = useState('');
  const [finalMinutes, setFinalMinutes] = useState('');
  const [outputViewTab, setOutputViewTab] = useState('final'); // 'final' | 'interim' | 'raw'
  const [copiedKey, setCopiedKey] = useState('');
  const [driveUploadedInfo, setDriveUploadedInfo] = useState(null);

  // 話者登録・声紋管理タブ（事前登録＆12秒声紋登録の両対応）
  const [regAttachVoice, setRegAttachVoice] = useState(false);
  const [regStartTime, setRegStartTime] = useState('00:00:00');
  const [regName, setRegName] = useState('');
  const [regRole, setRegRole] = useState('');
  const [regNotes, setRegNotes] = useState('');
  const [regReplaceId, setRegReplaceId] = useState('');
  const [regPreviewSample, setRegPreviewSample] = useState(null);
  const [isRegisteringSpeaker, setIsRegisteringSpeaker] = useState(false);

  // 未知の話者クイック登録用フォーム状態
  const [quickRegInputs, setQuickRegInputs] = useState({});

  // ============================================================================
  // 初期ロード
  // ============================================================================
  useEffect(() => {
    refreshSpeakersAndHistory(true);
  }, []);

  useEffect(() => {
    saveSettings(settings);
  }, [settings]);

  useEffect(() => {
    if (inputMode === 'gdrive' && gdriveSearchResults.length === 0 && !isGdriveLoading) {
      handleSearchDriveFiles();
    }
  }, [inputMode]);

  async function refreshSpeakersAndHistory(selectAll = false) {
    try {
      const [spList, histList] = await Promise.all([getAllSpeakers(), getAllHistoryItems()]);
      setSpeakers(spList);
      if (selectAll) {
        setSelectedMemberNames(spList.map((s) => s.name));
      }
      setHistoryItems(histList);
    } catch (e) {
      console.error('データ初期化エラー:', e);
    }
  }

  function showToast(msg) {
    setSuccessNotice(msg);
    setTimeout(() => {
      setSuccessNotice((prev) => (prev === msg ? '' : prev));
    }, 4500);
  }

  // 音声ファイル変更時にObjectURLとメタデータを更新
  useEffect(() => {
    if (!audioFile) {
      setAudioUrl('');
      setAudioDuration(0);
      return;
    }
    const url = URL.createObjectURL(audioFile);
    setAudioUrl(url);
    const stem = audioFile.name.replace(/\.[^/.]+$/, '');
    if (!meetingTitle) {
      setMeetingTitle(stem);
    }
    getAudioDurationFromBlob(audioFile).then((d) => setAudioDuration(d));
    return () => URL.revokeObjectURL(url);
  }, [audioFile]);

  const detectedUnknownSpeakers = useMemo(
    () => extractUnknownSpeakersFromTranscript(rawTranscript),
    [rawTranscript]
  );

  // ============================================================================
  // オーディオプレイヤー操作
  // ============================================================================
  function seekAudioToTimestamp(tsStrOrSec) {
    try {
      const sec = parseTimestampToSeconds(tsStrOrSec);
      if (audioRef.current) {
        audioRef.current.currentTime = sec;
        audioRef.current.play().catch(() => {});
      }
    } catch (e) {
      console.warn(e);
    }
  }

  function captureCurrentTimeForSpeakerReg() {
    const sec = audioRef.current ? audioRef.current.currentTime : currentPlayTime;
    setRegStartTime(formatHms(sec));
    setRegAttachVoice(true);
    showToast(`現在の再生時刻 [${formatHms(sec)}] を開始時刻にセットしました`);
  }

  // ============================================================================
  // 参加者登録（音声なし事前登録 / 一括登録 / 編集 / 12秒声紋追加紐付け）
  // ============================================================================
  async function handleInlineAddSingleParticipant(e) {
    e.preventDefault();
    setErrorMessage('');
    const cleanName = inlineName.trim();
    if (!cleanName) {
      setErrorMessage('参加者の氏名を入力してください。');
      return;
    }

    try {
      await saveSpeakerProfile({
        name: cleanName,
        role: inlineRole.trim(),
        notes: inlineNotes.trim(),
      });
      await refreshSpeakersAndHistory(false);
      // 今回の会議の参加者として自動チェック
      setSelectedMemberNames((prev) =>
        prev.includes(cleanName) ? prev : [...prev, cleanName]
      );
      showToast(
        editingSpeakerName
          ? `参加者「${cleanName}」の補足情報を更新しました`
          : `参加者「${cleanName}」を登録し、今回の参加者として選択しました`
      );
      setInlineName('');
      setInlineRole('');
      setInlineNotes('');
      setEditingSpeakerName(null);
      setShowInlineAddForm(false);
    } catch (err) {
      setErrorMessage(err.message);
    }
  }

  async function handleInlineBulkAddParticipants(e) {
    e.preventDefault();
    setErrorMessage('');
    const lines = inlineBulkText
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);

    if (lines.length === 0) {
      setErrorMessage('登録する参加者行を入力してください。');
      return;
    }

    try {
      const addedNames = [];
      for (const line of lines) {
        // 区切り文字: スラッシュ(/) / タブ / 読点(、) / カンマ(,) に対応
        const cols = line.split(/\s*[/／\t,、]\s*/);
        const name = (cols[0] || '').trim();
        if (!name) continue;
        const role = (cols[1] || '').trim();
        const notes = cols.slice(2).join('、').trim();

        await saveSpeakerProfile({ name, role, notes });
        addedNames.push(name);
      }

      await refreshSpeakersAndHistory(false);
      setSelectedMemberNames((prev) => {
        const set = new Set(prev);
        addedNames.forEach((n) => set.add(n));
        return Array.from(set);
      });
      showToast(`${addedNames.length}名の参加者を登録し、今回の会議メンバーに追加しました！`);
      setInlineBulkText('');
      setInlineBulkMode(false);
      setShowInlineAddForm(false);
    } catch (err) {
      setErrorMessage(err.message);
    }
  }

  function startInlineEditParticipant(sp) {
    setInlineBulkMode(false);
    setShowInlineAddForm(true);
    setEditingSpeakerName(sp.name);
    setInlineName(sp.name);
    setInlineRole(sp.role || '');
    setInlineNotes(sp.notes || '');
  }

  // ============================================================================
  // Googleドライブ操作（内蔵トークンで完全自動認証）
  // ============================================================================
  async function getActiveDriveToken() {
    return await ensureValidDriveAccessToken(settings, (updatedFields) => {
      setSettings((prev) => ({ ...prev, ...updatedFields }));
    });
  }

  async function handleSearchDriveFiles() {
    setErrorMessage('');
    setIsGdriveLoading(true);
    try {
      const token = await getActiveDriveToken();
      const files = await searchDriveFilesByName(
        gdriveQuery,
        token,
        settings.gdriveInputFolderId
      );
      setGdriveSearchResults(files);
    } catch (err) {
      setErrorMessage(err.message);
    } finally {
      setIsGdriveLoading(false);
    }
  }

  async function handleFetchAudioFromDrive(sourceOrFileId) {
    setErrorMessage('');
    setIsGdriveLoading(true);
    try {
      const token = await getActiveDriveToken();
      const { file } = await resolveAndDownloadDriveAudio(
        sourceOrFileId || gdriveQuery,
        token,
        settings.gdriveInputFolderId,
        (msg) => setStatusMessage(msg)
      );
      setAudioFile(file);
      setSplitResult(null);
      setSplitProgressMsg('');
      setMeetingTitle(file.name.replace(/\.[^/.]+$/, ''));
      setStatusMessage('');
      showToast(`Googleドライブから "${file.name}" を読み込みました！`);
    } catch (err) {
      setErrorMessage(err.message);
    } finally {
      setIsGdriveLoading(false);
    }
  }

  async function handleUploadMinutesToDrive(customMarkdown = null, customTitle = null) {
    setErrorMessage('');
    const mdToUpload = customMarkdown ?? finalMinutes;
    if (!mdToUpload) {
      setErrorMessage('アップロードする議事録 (.md) がありません。');
      return;
    }

    try {
      const token = await getActiveDriveToken();
      const todayStr = new Date().toISOString().slice(0, 10).replace(/-/g, '');
      const baseTitle = (customTitle || meetingTitle || '会議議事録').replace(/[\\/:*?"<>|]+/g, '_');
      const fileName = `${todayStr}_${baseTitle}.md`;

      setStatusMessage(`Googleドライブへ "${fileName}" をアップロード中...`);
      const uploaded = await uploadMinutesToGoogleDrive(
        fileName,
        mdToUpload,
        token,
        settings.gdriveOutputFolderId
      );
      setDriveUploadedInfo(uploaded);
      setStatusMessage('');
      showToast(`Googleドライブへ "${uploaded.name}" を保存しました！`);
    } catch (err) {
      setStatusMessage('');
      setErrorMessage(err.message);
    }
  }

  // ============================================================================
  // メインパイプライン：20分分割 -> 声紋＆補足情報照合文字起こし -> 階層型要約
  // ============================================================================
  async function handleRunFullPipeline() {
    setErrorMessage('');
    setDriveUploadedInfo(null);

    if (!audioFile) {
      setErrorMessage('音声ファイルを選択するか、Googleドライブから読み込んでください。');
      return;
    }

    setIsProcessing(true);
    try {
      const fileKey = `${audioFile.name}_${audioFile.size}`;
      if (forceRetranscribe) {
        await clearResumeChunksForFile(fileKey);
      }

      // 1. 音声の20分（chunkDurationSec）分割＆無音判定
      const { totalDuration, chunks } = await splitAudioFileIntoChunks(
        audioFile,
        Number(settings.chunkDurationSec) || 1200,
        Number(settings.silenceThresholdKb) || 50,
        (msg) => setStatusMessage(msg)
      );

      setAudioDuration(totalDuration);
      setChunkStatuses(
        chunks.map((c) => ({
          index: c.index,
          startSec: c.startSec,
          endSec: c.endSec,
          sizeKb: c.sizeKb,
          status: c.isSilent ? 'silent' : 'pending',
        }))
      );

      // 2. 選択された参加メンバー（声紋あり＋事前登録の補足情報あり両方）を抽出
      const activeSpeakers = speakers.filter((s) => selectedMemberNames.includes(s.name));

      // 3. 各チャンクの文字起こしループ（レジューム＆無音スキップ付き）
      const allPartsTexts = [];
      let previousContextTail = '';

      for (let idx = 0; idx < chunks.length; idx++) {
        const chunk = chunks[idx];
        const partHeader = `--- Part ${idx + 1} (${formatHms(chunk.startSec)} - ${formatHms(
          chunk.endSec
        )}) ---`;

        const cachedText = !forceRetranscribe
          ? await getResumeChunkText(fileKey, idx)
          : null;

        let chunkTranscript = '';
        if (cachedText && cachedText.trim()) {
          setChunkStatuses((prev) =>
            prev.map((item, i) => (i === idx ? { ...item, status: 'resumed' } : item))
          );
          setStatusMessage(
            `チャンク [${idx + 1}/${chunks.length}] は途中保存データから復元しました（レジューム）`
          );
          chunkTranscript = cachedText.trim();
        } else if (chunk.isSilent) {
          chunkTranscript = `[${formatHms(chunk.startSec)}] （無音・休憩区間）`;
          await saveResumeChunkText(fileKey, idx, chunkTranscript);
          setChunkStatuses((prev) =>
            prev.map((item, i) => (i === idx ? { ...item, status: 'silent' } : item))
          );
        } else {
          setChunkStatuses((prev) =>
            prev.map((item, i) => (i === idx ? { ...item, status: 'processing' } : item))
          );
          setStatusMessage(
            `チャンク [${idx + 1}/${chunks.length}] (${formatHms(chunk.startSec)} 〜 ${formatHms(
              chunk.endSec
            )}) を ${settings.transcribeModel} で話者認識・文字起こし中...`
          );

          chunkTranscript = await transcribeAudioChunk({
            apiKey: settings.apiKey.trim(),
            modelId: settings.transcribeModel,
            chunk,
            totalChunks: chunks.length,
            chunkDurationSec: Number(settings.chunkDurationSec) || 1200,
            selectedSpeakers: activeSpeakers,
            previousContextTail,
            terminologyDict: settings.terminologyDict,
            onStatus: (msg) => setStatusMessage(msg),
          });

          await saveResumeChunkText(fileKey, idx, chunkTranscript);
          setChunkStatuses((prev) =>
            prev.map((item, i) => (i === idx ? { ...item, status: 'done' } : item))
          );
        }

        allPartsTexts.push(`${partHeader}\n${chunkTranscript}\n`);

        const currentCombined = [
          `# 全文文字起こしログ: ${audioFile.name}`,
          `# 生成日時: ${new Date().toLocaleString('ja-JP')}`,
          `# 使用モデル: ${settings.transcribeModel}`,
          `# 参加予定・照合話者 (${activeSpeakers.length}名): ${
            activeSpeakers
              .map((s) => `${s.name}${s.role ? `(${s.role})` : ''}`)
              .join(', ') || 'なし'
          }`,
          '',
          ...allPartsTexts,
        ].join('\n');
        setRawTranscript(currentCombined);

        const validLines = chunkTranscript
          .split(/\r?\n/)
          .filter((l) => l.trim() && !l.includes('（無音・休憩区間）'));
        if (validLines.length > 0) {
          previousContextTail = validLines.slice(-10).join('\n');
        }
      }

      const finalRawText = [
        `# 全文文字起こしログ: ${audioFile.name}`,
        `# 生成日時: ${new Date().toLocaleString('ja-JP')}`,
        `# 使用モデル: ${settings.transcribeModel}`,
        `# 参加予定・照合話者 (${activeSpeakers.length}名): ${
          activeSpeakers
            .map((s) => `${s.name}${s.role ? `(${s.role})` : ''}`)
            .join(', ') || 'なし'
        }`,
        '',
        ...allPartsTexts,
      ].join('\n');
      setRawTranscript(finalRawText);

      // 4. 階層型要約（2万文字超時は中間要約 interim -> 最終統合議事録）
      setStatusMessage(
        `${settings.summaryModel} で議事録を構造化・要約中（${finalRawText.length.toLocaleString()}文字）...`
      );
      const { interimSummary: generatedInterim, finalMinutes: generatedFinal } =
        await generateHierarchicalMinutesFromTranscript({
          apiKey: settings.apiKey.trim(),
          modelId: settings.summaryModel,
          rawTranscript: finalRawText,
          audioFileName: audioFile.name,
          speakers,
          selectedSpeakers: activeSpeakers,
          terminologyDict: settings.terminologyDict,
          minutesTemplate: settings.minutesTemplate,
          onStatus: (msg) => setStatusMessage(msg),
        });

      setInterimSummary(generatedInterim);
      setFinalMinutes(generatedFinal);
      setOutputViewTab('final');

      // 5. 履歴へ保存
      const savedRecord = await saveHistoryItem({
        id: currentHistoryId || `min_${Date.now()}`,
        title: meetingTitle || audioFile.name.replace(/\.[^/.]+$/, ''),
        audioFileName: audioFile.name,
        durationSec: totalDuration,
        rawTranscript: finalRawText,
        interimSummary: generatedInterim,
        finalMinutes: generatedFinal,
        modelUsed: settings.transcribeModel,
      });
      setCurrentHistoryId(savedRecord.id);
      await refreshSpeakersAndHistory(false);

      setStatusMessage('');
      showToast('全文文字起こしと議事録の生成が完了しました！');
    } catch (err) {
      console.error(err);
      setErrorMessage(err.message || '処理中にエラーが発生しました。');
    } finally {
      setIsProcessing(false);
    }
  }

  async function handleRegenerateMinutesOnly() {
    if (!rawTranscript.trim()) {
      setErrorMessage('文字起こしテキストが空です。');
      return;
    }
    setErrorMessage('');
    setIsProcessing(true);
    try {
      const activeSpeakers = speakers.filter((s) => selectedMemberNames.includes(s.name));
      const { interimSummary: genInterim, finalMinutes: genFinal } =
        await generateHierarchicalMinutesFromTranscript({
          apiKey: settings.apiKey.trim(),
          modelId: settings.summaryModel,
          rawTranscript,
          audioFileName: audioFile?.name || `${meetingTitle || '会議'}.mp3`,
          speakers,
          selectedSpeakers: activeSpeakers,
          terminologyDict: settings.terminologyDict,
          minutesTemplate: settings.minutesTemplate,
          onStatus: (msg) => setStatusMessage(msg),
        });

      setInterimSummary(genInterim);
      setFinalMinutes(genFinal);
      setOutputViewTab('final');

      const saved = await saveHistoryItem({
        id: currentHistoryId || `min_${Date.now()}`,
        title: meetingTitle || '会議議事録',
        audioFileName: audioFile?.name || 'audio.mp3',
        durationSec: audioDuration,
        rawTranscript,
        interimSummary: genInterim,
        finalMinutes: genFinal,
        modelUsed: settings.summaryModel,
      });
      setCurrentHistoryId(saved.id);
      await refreshSpeakersAndHistory(false);
      setStatusMessage('');
      showToast('議事録の再生成が完了しました！');
    } catch (err) {
      setErrorMessage(err.message);
    } finally {
      setIsProcessing(false);
    }
  }

  // ============================================================================
  // モードB：話者登録（事前登録＆12秒声紋切り出し＆未知の話者一括置換）
  // ============================================================================
  async function handlePreviewVoiceSample() {
    setErrorMessage('');
    if (!audioFile) {
      setErrorMessage('声紋を切り出す元音声ファイルを先に選択してください。');
      return;
    }
    try {
      const sample = await extractVoiceSample12Sec(audioFile, regStartTime, 12);
      const previewUrl = URL.createObjectURL(sample.wavBlob);
      setRegPreviewSample({ ...sample, previewUrl });
      showToast(`${sample.startHms} から12秒間の声紋サンプルを切り出しました（試聴可能）`);
    } catch (err) {
      setErrorMessage(err.message);
    }
  }

  async function executeSpeakerRegistration({
    attachVoice = true,
    startTimeStr,
    nameStr,
    roleStr,
    notesStr,
    replaceUnknownId,
  }) {
    if (!nameStr || !nameStr.trim()) {
      throw new Error('登録する話者の氏名を入力してください。');
    }
    const cleanName = nameStr.trim();

    let sample = null;
    if (attachVoice) {
      if (!audioFile) {
        throw new Error(
          '声紋を切り出すための元音声ファイルが読み込まれていません。声紋なしで事前登録する場合は「声紋（12秒）を切り出して紐付ける」のチェックを外してください。'
        );
      }
      sample = await extractVoiceSample12Sec(audioFile, startTimeStr, 12);
    }

    await saveSpeakerProfile({
      name: cleanName,
      role: roleStr || '',
      notes: notesStr || '',
      audioBase64: sample ? sample.audioBase64 : undefined,
      mimeType: sample ? sample.mimeType : undefined,
      source_audio: sample ? audioFile.name : undefined,
      source_timestamp: sample ? sample.startHms : undefined,
    });

    if (replaceUnknownId && replaceUnknownId.trim()) {
      const targetId = replaceUnknownId.trim();
      setRawTranscript((prev) => (prev ? prev.split(targetId).join(cleanName) : prev));
      setInterimSummary((prev) => (prev ? prev.split(targetId).join(cleanName) : prev));
      setFinalMinutes((prev) => (prev ? prev.split(targetId).join(cleanName) : prev));
      await replaceUnknownSpeakerInHistory(currentHistoryId, targetId, cleanName);
    }

    await refreshSpeakersAndHistory(false);
    setSelectedMemberNames((prev) =>
      prev.includes(cleanName) ? prev : [...prev, cleanName]
    );
    return sample;
  }

  async function handleRegisterSpeakerFormSubmit(e) {
    e.preventDefault();
    setErrorMessage('');
    setIsRegisteringSpeaker(true);
    try {
      await executeSpeakerRegistration({
        attachVoice: regAttachVoice,
        startTimeStr: regStartTime,
        nameStr: regName,
        roleStr: regRole,
        notesStr: regNotes,
        replaceUnknownId: regReplaceId,
      });
      showToast(
        regAttachVoice
          ? `話者「${regName.trim()}」を12秒声紋付きで記憶しました！`
          : `話者「${regName.trim()}」を事前参加者として登録しました（補足説明から話者推測可能）！`
      );
      setRegName('');
      setRegRole('');
      setRegNotes('');
      setRegReplaceId('');
    } catch (err) {
      setErrorMessage(err.message);
    } finally {
      setIsRegisteringSpeaker(false);
    }
  }

  async function handleQuickRegisterUnknownSpeaker(unknownItem) {
    const info = quickRegInputs[unknownItem.speakerId] || {};
    if (!info.name || !info.name.trim()) {
      setErrorMessage(`${unknownItem.speakerId} の氏名を入力してください。`);
      return;
    }
    setErrorMessage('');
    setIsRegisteringSpeaker(true);
    try {
      await executeSpeakerRegistration({
        attachVoice: Boolean(audioFile),
        startTimeStr: info.timestamp || unknownItem.timestamp,
        nameStr: info.name,
        roleStr: info.role || '',
        notesStr: info.notes || '',
        replaceUnknownId: unknownItem.speakerId,
      });
      showToast(
        `${unknownItem.speakerId} を「${info.name.trim()}」として登録し、議事録・文字起こし内を一括置換しました！`
      );
    } catch (err) {
      setErrorMessage(err.message);
    } finally {
      setIsRegisteringSpeaker(false);
    }
  }

  // ============================================================================
  // ダウンロード・コピー・エクスポート補助
  // ============================================================================
  function handleCopyText(text, keyName) {
    if (!text) return;
    navigator.clipboard.writeText(text);
    setCopiedKey(keyName);
    setTimeout(() => setCopiedKey(''), 2000);
  }

  function handleDownloadBlob(blob, fileName) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = fileName;
    a.style.display = 'none';
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
  }

  function handleDownloadFile(content, fileName, mimeType = 'text/plain;charset=utf-8') {
    const blob = new Blob([content], { type: mimeType });
    handleDownloadBlob(blob, fileName);
  }

  async function handleSplitAudioInTwo() {
    if (!audioFile || isSplittingAudio) return;
    setErrorMessage('');
    setIsSplittingAudio(true);
    setSplitProgressMsg('2分割の準備をしています...');

    try {
      let splitAtSec = null;
      if (splitMode === 'current') {
        const playPos = audioRef.current ? audioRef.current.currentTime : currentPlayTime;
        if (!playPos || playPos < 1) {
          throw new Error('現在位置で分割するには、音声を1秒以上進めた再生位置にしてください。');
        }
        if (audioDuration > 0 && playPos >= audioDuration - 1) {
          throw new Error('再生位置が末尾に近すぎます。少し手前の位置を指定してください。');
        }
        splitAtSec = playPos;
      }

      const result = await splitAudioIntoTwoFiles(audioFile, {
        splitAtSec,
        onProgress: (msg) => setSplitProgressMsg(msg),
      });

      setSplitResult(result);
      setSplitProgressMsg('');

      // ブラウザの複数同時ダウンロードブロック対策で少し間隔を空けて自動ダウンロード開始
      handleDownloadBlob(result.part1.blob, result.part1.fileName);
      setTimeout(() => {
        handleDownloadBlob(result.part2.blob, result.part2.fileName);
      }, 400);

      showToast(
        `音声を2分割しました（前半: ${result.part1.fileName} / 後半: ${result.part2.fileName}）`
      );
    } catch (err) {
      setSplitProgressMsg('');
      setErrorMessage(`音声の2分割に失敗しました: ${err.message}`);
    } finally {
      setIsSplittingAudio(false);
    }
  }

  function handleExportSpeakersJson() {
    const jsonStr = JSON.stringify(speakers, null, 2);
    handleDownloadFile(jsonStr, 'speaker_profiles.json', 'application/json;charset=utf-8');
  }

  function handleImportSpeakersJson(e) {
    const file = e.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = async () => {
      try {
        const list = JSON.parse(String(reader.result || '[]'));
        if (!Array.isArray(list)) throw new Error('JSON配列形式ではありません');
        for (const item of list) {
          if (item && item.name) {
            await saveSpeakerProfile(item);
          }
        }
        await refreshSpeakersAndHistory(true);
        showToast(`${list.length}名の話者プロフィールをインポートしました！`);
      } catch (err) {
        setErrorMessage(`インポート失敗: ${err.message}`);
      }
    };
    reader.readAsText(file, 'utf-8');
  }

  // ============================================================================
  // UI レンダリング
  // ============================================================================
  return (
    <div className="min-h-screen bg-slate-950 text-slate-100 flex flex-col">
      {/* トップヘッダー */}
      <header className="border-b border-slate-800 bg-slate-900/80 backdrop-blur sticky top-0 z-30">
        <div className="max-w-7xl mx-auto px-4 py-3 flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-xl bg-gradient-to-br from-indigo-500 to-purple-600 flex items-center justify-center shadow-lg shadow-indigo-500/20">
              <Mic className="w-5 h-5 text-white" />
            </div>
            <div>
              <div className="flex items-center gap-2">
                <h1 className="text-lg font-bold tracking-tight text-white">
                  AI音声議事録スタジオ
                </h1>
                <span className="text-xs px-2 py-0.5 rounded-full bg-indigo-500/20 text-indigo-300 border border-indigo-500/30 font-medium">
                  最大6時間・声紋＆文脈推測対応
                </span>
              </div>
              <p className="text-xs text-slate-400">
                Speaker Memory × 20分自動分割・無音スキップ・階層型要約システム
              </p>
            </div>
          </div>

          {/* モデル切替＆ステータス表示 */}
          <div className="flex flex-wrap items-center gap-2.5 text-xs">
            <div className="flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-slate-800 border border-slate-700">
              <Sparkles className="w-3.5 h-3.5 text-amber-400" />
              <span className="text-slate-400">AIモデル:</span>
              <select
                value={settings.transcribeModel}
                onChange={(e) => {
                  const m = e.target.value;
                  setSettings((prev) => ({
                    ...prev,
                    transcribeModel: m,
                    summaryModel: m,
                  }));
                }}
                className="bg-transparent text-white font-semibold focus:outline-none cursor-pointer"
              >
                {AVAILABLE_MODELS.map((m) => (
                  <option key={m.id} value={m.id} className="bg-slate-900 text-white">
                    {m.label}
                  </option>
                ))}
              </select>
            </div>

            <span className="px-2.5 py-1.5 rounded-lg bg-slate-800 border border-slate-700 text-slate-300 flex items-center gap-1.5">
              <Users className="w-3.5 h-3.5 text-emerald-400" />
              登録話者: <strong className="text-white">{speakers.length}名</strong>
            </span>
          </div>
        </div>

        {/* ナビゲーションタブ */}
        <div className="max-w-7xl mx-auto px-4 flex gap-1 overflow-x-auto">
          {[
            { id: 'pipeline', label: '議事録生成パイプライン', icon: Sparkles },
            { id: 'speakers', label: `参加者・話者記憶管理 (${speakers.length})`, icon: Users },
            { id: 'history', label: `生成履歴 (${historyItems.length})`, icon: History },
          ].map((tab) => {
            const Icon = tab.icon;
            const active = activeTab === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                onClick={() => setActiveTab(tab.id)}
                className={`px-4 py-2.5 text-sm font-medium border-b-2 flex items-center gap-2 whitespace-nowrap transition cursor-pointer ${
                  active
                    ? 'border-indigo-500 text-indigo-400 bg-indigo-500/10'
                    : 'border-transparent text-slate-400 hover:text-slate-200 hover:bg-slate-800/50'
                }`}
              >
                <Icon className="w-4 h-4" />
                {tab.label}
              </button>
            );
          })}
        </div>
      </header>

      {/* 通知トースト＆エラーバナー */}
      <div className="max-w-7xl w-full mx-auto px-4 pt-3">
        {errorMessage && (
          <div className="mb-3 p-3.5 rounded-xl bg-rose-500/15 border border-rose-500/40 text-rose-200 text-sm flex items-start justify-between gap-3">
            <div className="flex items-start gap-2.5">
              <AlertCircle className="w-5 h-5 text-rose-400 shrink-0 mt-0.5" />
              <div className="whitespace-pre-wrap">{errorMessage}</div>
            </div>
            <button
              type="button"
              onClick={() => setErrorMessage('')}
              className="text-xs text-rose-300 hover:text-white px-2 py-0.5 rounded bg-rose-500/20"
            >
              閉じる
            </button>
          </div>
        )}

        {successNotice && (
          <div className="mb-3 p-3 rounded-xl bg-emerald-500/15 border border-emerald-500/40 text-emerald-200 text-sm flex items-center gap-2.5">
            <CheckCircle2 className="w-5 h-5 text-emerald-400 shrink-0" />
            <span>{successNotice}</span>
          </div>
        )}
      </div>

      {/* メインコンテンツ領域 */}
      <main className="max-w-7xl w-full mx-auto px-4 py-4 flex-1">
        {/* ==================================================================
            タブ1: 議事録生成パイプライン
           ================================================================== */}
        {activeTab === 'pipeline' && (
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
            {/* 左カラム：音声入力・参加者一覧登録＆選択・実行コントロール */}
            <div className="lg:col-span-5 space-y-5">
              {/* Step 1: 音声ソース選択カード */}
              <section className="p-5 rounded-2xl bg-slate-900 border border-slate-800 space-y-4">
                <div className="flex items-center justify-between">
                  <h2 className="text-sm font-semibold text-white flex items-center gap-2">
                    <FileAudio className="w-4 h-4 text-indigo-400" />
                    1. 音声ソースの選択（最大6時間対応）
                  </h2>
                  <div className="flex rounded-lg bg-slate-800 p-0.5 text-xs">
                    <button
                      type="button"
                      onClick={() => setInputMode('local')}
                      className={`px-2.5 py-1 rounded-md transition cursor-pointer ${
                        inputMode === 'local'
                          ? 'bg-indigo-600 text-white font-medium'
                          : 'text-slate-400 hover:text-white'
                      }`}
                    >
                      ローカル音声
                    </button>
                    <button
                      type="button"
                      onClick={() => setInputMode('gdrive')}
                      className={`px-2.5 py-1 rounded-md transition cursor-pointer ${
                        inputMode === 'gdrive'
                          ? 'bg-indigo-600 text-white font-medium'
                          : 'text-slate-400 hover:text-white'
                      }`}
                    >
                      Googleドライブ
                    </button>
                  </div>
                </div>

                {inputMode === 'local' ? (
                  <label className="block border-2 border-dashed border-slate-700 hover:border-indigo-500/60 rounded-xl p-5 text-center cursor-pointer transition bg-slate-950/50">
                    <input
                      type="file"
                      accept="audio/*,video/mp4,video/webm,.mp3,.wav,.m4a,.aac,.ogg,.flac"
                      className="hidden"
                      onChange={(e) => {
                        const f = e.target.files?.[0];
                        if (f) {
                          setAudioFile(f);
                          setSplitResult(null);
                          setSplitProgressMsg('');
                          setMeetingTitle(f.name.replace(/\.[^/.]+$/, ''));
                        }
                      }}
                    />
                    <Upload className="w-8 h-8 text-indigo-400 mx-auto mb-2" />
                    <p className="text-sm font-medium text-slate-200">
                      クリックまたはドラッグ＆ドロップで音声を選択
                    </p>
                    <p className="text-xs text-slate-400 mt-1">
                      MP3, M4A, WAV, AAC, OGG, MP4 対応（自動で20分ごとに軽量分割されます）
                    </p>
                  </label>
                ) : (
                  <div className="space-y-3">
                    <div className="flex gap-2">
                      <input
                        type="text"
                        value={gdriveQuery}
                        onChange={(e) => setGdriveQuery(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') handleSearchDriveFiles();
                        }}
                        placeholder="ドライブ共有URL / ファイルID / ファイル名"
                        className="flex-1 px-3 py-2 rounded-xl bg-slate-950 border border-slate-700 text-sm text-white focus:outline-none focus:border-indigo-500"
                      />
                      <button
                        type="button"
                        disabled={isGdriveLoading || !gdriveQuery.trim()}
                        onClick={() => handleFetchAudioFromDrive()}
                        className="px-3.5 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 text-xs font-semibold text-white flex items-center gap-1.5 cursor-pointer shrink-0"
                      >
                        <Cloud className="w-4 h-4" />
                        取得
                      </button>
                      <button
                        type="button"
                        disabled={isGdriveLoading}
                        onClick={handleSearchDriveFiles}
                        className="px-3 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-xs font-medium text-slate-200 flex items-center gap-1 cursor-pointer shrink-0"
                      >
                        <Search className="w-4 h-4" />
                        検索
                      </button>
                    </div>

                    {isGdriveLoading && (
                      <div className="text-xs text-indigo-300 flex items-center gap-2 py-1">
                        <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                        Googleドライブと通信中...
                      </div>
                    )}

                    {gdriveSearchResults.length > 0 && (
                      <div className="max-h-48 overflow-y-auto rounded-xl border border-slate-800 bg-slate-950 divide-y divide-slate-800/80 text-xs">
                        {gdriveSearchResults.map((f) => (
                          <div
                            key={f.id}
                            className="p-2.5 flex items-center justify-between gap-2 hover:bg-slate-900"
                          >
                            <div className="truncate">
                              <div className="font-medium text-slate-200 truncate">{f.name}</div>
                              <div className="text-slate-500">
                                {f.size ? `${(Number(f.size) / (1024 * 1024)).toFixed(1)} MB · ` : ''}
                                {f.modifiedTime ? new Date(f.modifiedTime).toLocaleDateString('ja-JP') : ''}
                              </div>
                            </div>
                            <button
                              type="button"
                              onClick={() => handleFetchAudioFromDrive(f.id)}
                              className="px-2.5 py-1 rounded-lg bg-indigo-600/20 text-indigo-300 hover:bg-indigo-600 hover:text-white font-medium shrink-0 cursor-pointer"
                            >
                              読み込む
                            </button>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                )}

                {audioFile && (
                  <div className="p-3.5 rounded-xl bg-slate-950 border border-slate-800 space-y-2.5">
                    <div className="flex items-center justify-between gap-2 text-xs">
                      <span className="font-semibold text-indigo-300 truncate">
                        🎵 {audioFile.name} ({(audioFile.size / (1024 * 1024)).toFixed(2)} MB)
                      </span>
                      {audioDuration > 0 && (
                        <span className="text-slate-400 shrink-0">
                          収録時間: {formatHms(audioDuration)}
                        </span>
                      )}
                    </div>
                    <audio
                      ref={audioRef}
                      src={audioUrl}
                      controls
                      onTimeUpdate={(e) => setCurrentPlayTime(e.currentTarget.currentTime)}
                      className="w-full h-9"
                    />
                    <div className="flex items-center justify-between text-xs text-slate-400">
                      <span>再生位置: [{formatHms(currentPlayTime)}]</span>
                      <button
                        type="button"
                        onClick={() => {
                          captureCurrentTimeForSpeakerReg();
                          setActiveTab('speakers');
                        }}
                        className="text-indigo-400 hover:text-indigo-300 flex items-center gap-1 cursor-pointer"
                      >
                        <Scissors className="w-3.5 h-3.5" />
                        この時刻から12秒声紋を追加
                      </button>
                    </div>

                    {/* 音声ファイル2分割＆ダウンロード機能 */}
                    <div className="pt-2.5 border-t border-slate-800/80 space-y-2">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="text-xs font-medium text-slate-200 flex items-center gap-1.5">
                          <Scissors className="w-3.5 h-3.5 text-emerald-400" />
                          音声を2分割してダウンロード
                        </span>
                        <div className="flex rounded-lg bg-slate-900 border border-slate-800 p-0.5 text-[11px]">
                          <button
                            type="button"
                            disabled={isSplittingAudio}
                            onClick={() => setSplitMode('half')}
                            className={`px-2 py-0.5 rounded transition cursor-pointer ${
                              splitMode === 'half'
                                ? 'bg-emerald-600 text-white font-medium'
                                : 'text-slate-400 hover:text-slate-200'
                            }`}
                          >
                            ちょうど半分 (50%)
                          </button>
                          <button
                            type="button"
                            disabled={isSplittingAudio}
                            onClick={() => setSplitMode('current')}
                            className={`px-2 py-0.5 rounded transition cursor-pointer ${
                              splitMode === 'current'
                                ? 'bg-emerald-600 text-white font-medium'
                                : 'text-slate-400 hover:text-slate-200'
                            }`}
                          >
                            再生位置 [{formatHms(currentPlayTime)}]
                          </button>
                        </div>
                      </div>

                      <button
                        type="button"
                        disabled={isSplittingAudio || isProcessing}
                        onClick={handleSplitAudioInTwo}
                        className="w-full py-2 px-3 rounded-xl bg-emerald-600/20 hover:bg-emerald-600/30 border border-emerald-500/40 disabled:opacity-50 text-xs font-semibold text-emerald-300 flex items-center justify-center gap-1.5 transition cursor-pointer"
                      >
                        {isSplittingAudio ? (
                          <>
                            <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                            2分割処理を実行中...
                          </>
                        ) : (
                          <>
                            <Download className="w-3.5 h-3.5" />
                            前半・後半の2ファイルに分割してダウンロード
                          </>
                        )}
                      </button>

                      {splitProgressMsg && (
                        <div className="text-[11px] text-emerald-300/90 flex items-center gap-1.5 px-1">
                          <RefreshCw className="w-3 h-3 animate-spin shrink-0" />
                          <span className="truncate">{splitProgressMsg}</span>
                        </div>
                      )}

                      {splitResult && (
                        <div className="p-2.5 rounded-xl bg-slate-900/90 border border-emerald-500/30 space-y-2">
                          <div className="flex items-center justify-between text-[11px] text-emerald-300">
                            <span className="font-semibold flex items-center gap-1">
                              <CheckCircle2 className="w-3.5 h-3.5" />
                              2分割完了（分割点: {formatHms(splitResult.splitSec)}）
                            </span>
                            <span className="px-1.5 py-0.5 rounded bg-emerald-500/15 text-emerald-300 text-[10px]">
                              {splitResult.method === 'ffmpeg-copy'
                                ? '無劣化分割'
                                : splitResult.method === 'binary-mp3'
                                  ? 'MP3高速分割'
                                  : 'WAV変換分割'}
                            </span>
                          </div>

                          <div className="space-y-1.5">
                            {[
                              { label: '前半', item: splitResult.part1, stemSuffix: '_前半' },
                              { label: '後半', item: splitResult.part2, stemSuffix: '_後半' },
                            ].map(({ label, item, stemSuffix }) => (
                              <div
                                key={item.fileName}
                                className="flex items-center justify-between gap-2 p-2 rounded-lg bg-slate-950 border border-slate-800 text-xs"
                              >
                                <div className="min-w-0 flex-1">
                                  <div className="font-medium text-slate-200 truncate">
                                    <span className="text-emerald-400 mr-1.5">[{label}]</span>
                                    {item.fileName}
                                  </div>
                                  <div className="text-[11px] text-slate-500">
                                    {item.durationSec > 0 ? `${formatHms(item.durationSec)} · ` : ''}
                                    {(item.sizeBytes / (1024 * 1024)).toFixed(2)} MB
                                  </div>
                                </div>
                                <div className="flex items-center gap-1.5 shrink-0">
                                  <button
                                    type="button"
                                    onClick={() => handleDownloadBlob(item.blob, item.fileName)}
                                    className="px-2.5 py-1 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-[11px] font-medium flex items-center gap-1 cursor-pointer"
                                  >
                                    <Download className="w-3 h-3" />
                                    保存
                                  </button>
                                  <button
                                    type="button"
                                    title="この分割ファイルを現在の音声ソースにセットして議事録作成に使う"
                                    onClick={() => {
                                      const f = new File([item.blob], item.fileName, {
                                        type: item.blob.type || 'audio/mpeg',
                                      });
                                      setAudioFile(f);
                                      setMeetingTitle(
                                        item.fileName.replace(/\.[^/.]+$/, '') ||
                                          `${meetingTitle}${stemSuffix}`
                                      );
                                      showToast(`${label}ファイル「${item.fileName}」を解析用にセットしました`);
                                    }}
                                    className="px-2 py-1 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-300 text-[11px] cursor-pointer"
                                  >
                                    セット
                                  </button>
                                </div>
                              </div>
                            ))}
                          </div>
                        </div>
                      )}
                    </div>
                  </div>
                )}

                <div>
                  <label className="block text-xs text-slate-400 mb-1">
                    会議名（議事録タイトル＆保存ファイル名）
                  </label>
                  <input
                    type="text"
                    value={meetingTitle}
                    onChange={(e) => setMeetingTitle(e.target.value)}
                    placeholder="例: 20261115_開発定例ミーティング"
                    className="w-full px-3 py-2 rounded-xl bg-slate-950 border border-slate-700 text-sm text-white focus:outline-none focus:border-indigo-500"
                  />
                </div>
              </section>

              {/* Step 2: 会議参加者の選択＆インライン登録（過去登録から選択 + 新規追加・補足説明） */}
              <section className="p-5 rounded-2xl bg-slate-900 border border-slate-800 space-y-3.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <h2 className="text-sm font-semibold text-white flex items-center gap-2">
                      <Users className="w-4 h-4 text-emerald-400" />
                      2. 今回の会議の参加者（選択＆新規登録）
                    </h2>
                    <p className="text-[11px] text-slate-400 mt-0.5">
                      登録した参加者の「補足説明」と「声紋」の両方を使ってAIが話者を推測・識別します
                    </p>
                  </div>

                  <div className="flex items-center gap-2 text-xs">
                    <button
                      type="button"
                      onClick={() => {
                        setEditingSpeakerName(null);
                        setInlineName('');
                        setInlineRole('');
                        setInlineNotes('');
                        setShowInlineAddForm((v) => !v);
                      }}
                      className="px-2.5 py-1.5 rounded-lg bg-emerald-600/20 hover:bg-emerald-600/35 text-emerald-300 border border-emerald-500/40 font-semibold flex items-center gap-1 cursor-pointer"
                    >
                      <Plus className="w-3.5 h-3.5" />
                      参加者を登録
                    </button>
                  </div>
                </div>

                {/* インライン参加者登録フォーム（1名登録 / 複数名一括登録） */}
                {showInlineAddForm && (
                  <div className="p-3.5 rounded-xl bg-slate-950 border border-emerald-500/40 space-y-3">
                    <div className="flex items-center justify-between text-xs">
                      <span className="font-bold text-emerald-300">
                        {editingSpeakerName
                          ? `「${editingSpeakerName}」の補足情報を編集`
                          : '新しい参加者を登録（声紋なしでもOK）'}
                      </span>
                      {!editingSpeakerName && (
                        <button
                          type="button"
                          onClick={() => setInlineBulkMode((v) => !v)}
                          className="text-indigo-400 hover:underline flex items-center gap-1 cursor-pointer"
                        >
                          <ListPlus className="w-3.5 h-3.5" />
                          {inlineBulkMode ? '1名ずつ登録へ' : '複数人まとめて登録'}
                        </button>
                      )}
                    </div>

                    {inlineBulkMode ? (
                      <form onSubmit={handleInlineBulkAddParticipants} className="space-y-2.5">
                        <p className="text-[11px] text-slate-400">
                          1行につき1名、「氏名 / 役職・所属 / 補足説明（AIが話者を推測するための特徴）」を入力してください：
                        </p>
                        <textarea
                          rows={4}
                          value={inlineBulkText}
                          onChange={(e) => setInlineBulkText(e.target.value)}
                          placeholder={
                            '田中太郎 / 開発部長 / 進行役、男性で低めの声、サーバーや予算の決定権者\n佐藤花子 / 営業担当 / 女性、クライアントの要望や納期についてよく話す'
                          }
                          className="w-full p-2.5 rounded-lg bg-slate-900 border border-slate-700 text-xs text-white focus:outline-none focus:border-emerald-500"
                        />
                        <div className="flex justify-end gap-2">
                          <button
                            type="button"
                            onClick={() => setShowInlineAddForm(false)}
                            className="px-3 py-1.5 rounded-lg bg-slate-800 text-xs text-slate-300 cursor-pointer"
                          >
                            キャンセル
                          </button>
                          <button
                            type="submit"
                            className="px-3.5 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-xs font-bold text-white cursor-pointer"
                          >
                            まとめて一覧に追加
                          </button>
                        </div>
                      </form>
                    ) : (
                      <form onSubmit={handleInlineAddSingleParticipant} className="space-y-2">
                        <div className="grid grid-cols-2 gap-2">
                          <input
                            type="text"
                            required
                            disabled={Boolean(editingSpeakerName)}
                            value={inlineName}
                            onChange={(e) => setInlineName(e.target.value)}
                            placeholder="氏名 *（例: 田中太郎）"
                            className="px-2.5 py-1.5 rounded-lg bg-slate-900 border border-slate-700 text-xs text-white disabled:opacity-60"
                          />
                          <input
                            type="text"
                            value={inlineRole}
                            onChange={(e) => setInlineRole(e.target.value)}
                            placeholder="役職・所属（例: 開発部長）"
                            className="px-2.5 py-1.5 rounded-lg bg-slate-900 border border-slate-700 text-xs text-white"
                          />
                        </div>
                        <textarea
                          rows={2}
                          value={inlineNotes}
                          onChange={(e) => setInlineNotes(e.target.value)}
                          placeholder="補足説明・AI推測ヒント（例: 進行役・低めの男性ボイス、インフラ費用や開発スケジュールについて指示を出す立場）"
                          className="w-full px-2.5 py-1.5 rounded-lg bg-slate-900 border border-slate-700 text-xs text-white focus:outline-none focus:border-emerald-500"
                        />
                        <div className="flex justify-end gap-2">
                          <button
                            type="button"
                            onClick={() => {
                              setShowInlineAddForm(false);
                              setEditingSpeakerName(null);
                            }}
                            className="px-3 py-1.5 rounded-lg bg-slate-800 text-xs text-slate-300 cursor-pointer"
                          >
                            閉じる
                          </button>
                          <button
                            type="submit"
                            className="px-3.5 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-xs font-bold text-white cursor-pointer"
                          >
                            {editingSpeakerName ? '更新する' : '登録して参加者に追加'}
                          </button>
                        </div>
                      </form>
                    )}
                  </div>
                )}

                {/* 過去登録済み参加者の一覧・選択 */}
                {speakers.length > 0 && (
                  <div className="flex items-center justify-between text-xs text-slate-400">
                    <span>
                      選択中: <strong className="text-emerald-300">{selectedMemberNames.length}</strong> / {speakers.length}名
                    </span>
                    <div className="flex gap-2">
                      <button
                        type="button"
                        onClick={() => setSelectedMemberNames(speakers.map((s) => s.name))}
                        className="text-indigo-400 hover:underline cursor-pointer"
                      >
                        全員選択
                      </button>
                      <span className="text-slate-600">|</span>
                      <button
                        type="button"
                        onClick={() => setSelectedMemberNames([])}
                        className="text-slate-400 hover:underline cursor-pointer"
                      >
                        クリア
                      </button>
                    </div>
                  </div>
                )}

                {speakers.length === 0 ? (
                  <div className="p-3.5 rounded-xl bg-slate-950 border border-slate-800/80 text-xs text-slate-400 space-y-1.5">
                    <p>まだ参加者が登録されていません。</p>
                    <p>
                      右上の <strong className="text-emerald-300">「＋ 参加者を登録」</strong> から事前に氏名・役職・補足説明を登録しておくと、AIがその情報をもとに話者を推測しながら高精度に書き出します（未登録のまま実行して後から登録することも可能です）。
                    </p>
                  </div>
                ) : (
                  <div className="space-y-2 max-h-60 overflow-y-auto pr-1">
                    {speakers.map((sp) => {
                      const checked = selectedMemberNames.includes(sp.name);
                      const hasVoice = Boolean(sp.audioBase64);
                      return (
                        <div
                          key={sp.name}
                          className={`p-2.5 rounded-xl border text-xs flex items-start justify-between gap-2 transition ${
                            checked
                              ? 'bg-emerald-500/10 border-emerald-500/40 text-white'
                              : 'bg-slate-950 border-slate-800 text-slate-400'
                          }`}
                        >
                          <label className="flex items-start gap-2.5 cursor-pointer flex-1 min-w-0">
                            <input
                              type="checkbox"
                              checked={checked}
                              onChange={(e) => {
                                if (e.target.checked) {
                                  setSelectedMemberNames((prev) => [...prev, sp.name]);
                                } else {
                                  setSelectedMemberNames((prev) =>
                                    prev.filter((n) => n !== sp.name)
                                  );
                                }
                              }}
                              className="mt-0.5 accent-emerald-500 shrink-0"
                            />
                            <div className="min-w-0 space-y-0.5">
                              <div className="flex flex-wrap items-center gap-1.5">
                                <span className="font-semibold text-white">{sp.name}</span>
                                {sp.role && (
                                  <span className="px-1.5 py-0.5 rounded bg-slate-800 text-[10px] text-slate-300">
                                    {sp.role}
                                  </span>
                                )}
                                <span
                                  className={`px-1.5 py-0.5 rounded text-[10px] font-medium ${
                                    hasVoice
                                      ? 'bg-indigo-500/20 text-indigo-300'
                                      : 'bg-amber-500/15 text-amber-300'
                                  }`}
                                >
                                  {hasVoice ? '🎤 声紋登録済' : '📝 補足から推測'}
                                </span>
                              </div>
                              {sp.notes && (
                                <p className="text-[11px] text-slate-400 line-clamp-2">
                                  {sp.notes}
                                </p>
                              )}
                            </div>
                          </label>

                          <button
                            type="button"
                            onClick={() => startInlineEditParticipant(sp)}
                            className="p-1 rounded hover:bg-slate-800 text-slate-400 hover:text-white shrink-0 cursor-pointer"
                            title="補足説明を編集"
                          >
                            <Edit3 className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      );
                    })}
                  </div>
                )}
              </section>

              {/* Step 3: 実行ボタン＆チャンク進捗モニター */}
              <section className="p-5 rounded-2xl bg-slate-900 border border-slate-800 space-y-4">
                <div className="flex items-center justify-between">
                  <h2 className="text-sm font-semibold text-white flex items-center gap-2">
                    <Sparkles className="w-4 h-4 text-amber-400" />
                    3. パイプライン実行
                  </h2>
                  <label className="flex items-center gap-1.5 text-xs text-slate-400 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={forceRetranscribe}
                      onChange={(e) => setForceRetranscribe(e.target.checked)}
                      className="accent-indigo-500"
                    />
                    最初から再実行
                  </label>
                </div>

                <button
                  type="button"
                  disabled={isProcessing || !audioFile}
                  onClick={handleRunFullPipeline}
                  className="w-full py-3.5 px-4 rounded-xl bg-gradient-to-r from-indigo-600 to-purple-600 hover:from-indigo-500 hover:to-purple-500 disabled:opacity-50 text-white font-semibold text-sm shadow-lg shadow-indigo-600/25 flex items-center justify-center gap-2 transition cursor-pointer"
                >
                  {isProcessing ? (
                    <>
                      <RefreshCw className="w-4 h-4 animate-spin" />
                      パイプライン処理実行中...
                    </>
                  ) : (
                    <>
                      <Sparkles className="w-4 h-4" />
                      話者認識文字起こし＆議事録生成を開始 ({settings.transcribeModel})
                    </>
                  )}
                </button>

                {rawTranscript && !isProcessing && (
                  <button
                    type="button"
                    onClick={handleRegenerateMinutesOnly}
                    className="w-full py-2 px-3 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs font-medium flex items-center justify-center gap-1.5 transition cursor-pointer"
                  >
                    <RefreshCw className="w-3.5 h-3.5" />
                    現在の文字起こしから議事録 (.md) だけを再生成する
                  </button>
                )}

                {statusMessage && (
                  <div className="p-3 rounded-xl bg-indigo-500/10 border border-indigo-500/30 text-indigo-200 text-xs flex items-center gap-2">
                    <RefreshCw className="w-4 h-4 animate-spin text-indigo-400 shrink-0" />
                    <span>{statusMessage}</span>
                  </div>
                )}

                {chunkStatuses.length > 0 && (
                  <div className="space-y-2">
                    <div className="flex items-center justify-between text-xs text-slate-400">
                      <span>20分分割チャンク処理状況 ({chunkStatuses.length} パート)</span>
                      <span>
                        完了:{' '}
                        {
                          chunkStatuses.filter((c) =>
                            ['done', 'resumed', 'silent'].includes(c.status)
                          ).length
                        }{' '}
                        / {chunkStatuses.length}
                      </span>
                    </div>
                    <div className="max-h-44 overflow-y-auto space-y-1.5 pr-1">
                      {chunkStatuses.map((c) => {
                        const badgeMap = {
                          pending: { text: '待機中', cls: 'bg-slate-800 text-slate-400' },
                          processing: {
                            text: 'AI文字起こし中...',
                            cls: 'bg-indigo-500/20 text-indigo-300 border border-indigo-500/40 animate-pulse',
                          },
                          done: { text: '完了', cls: 'bg-emerald-500/20 text-emerald-300' },
                          resumed: { text: 'レジューム復元', cls: 'bg-cyan-500/20 text-cyan-300' },
                          silent: { text: '無音スキップ', cls: 'bg-amber-500/20 text-amber-300' },
                        };
                        const b = badgeMap[c.status] || badgeMap.pending;
                        return (
                          <div
                            key={c.index}
                            className="px-3 py-1.5 rounded-lg bg-slate-950 border border-slate-800/80 flex items-center justify-between text-xs"
                          >
                            <span className="text-slate-300 font-mono">
                              Part {c.index + 1}: [{formatHms(c.startSec)} - {formatHms(c.endSec)}]
                            </span>
                            <span className={`px-2 py-0.5 rounded text-[11px] font-medium ${b.cls}`}>
                              {b.text}
                            </span>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                )}
              </section>
            </div>

            {/* 右カラム：未知の話者ワンクリック登録バナー ＆ 議事録・中間要約・全文文字起こしビュー */}
            <div className="lg:col-span-7 space-y-5">
              {detectedUnknownSpeakers.length > 0 && (
                <section className="p-5 rounded-2xl bg-amber-500/10 border border-amber-500/30 space-y-3">
                  <div>
                    <h3 className="text-sm font-bold text-amber-300 flex items-center gap-2">
                      <UserPlus className="w-4 h-4" />
                      未登録の話者（{detectedUnknownSpeakers.length}名）が検出されました
                    </h3>
                    <p className="text-xs text-amber-200/80 mt-0.5">
                      お名前・役職・補足説明を入力して「記憶＆実名に一括置換」を押すと、該当箇所から12秒の声紋も切り出して記憶し、議事録内の仮IDを実名へ一括更新します。
                    </p>
                  </div>

                  <div className="space-y-2.5">
                    {detectedUnknownSpeakers.map((uk) => {
                      const formVal = quickRegInputs[uk.speakerId] || {
                        timestamp: uk.timestamp,
                        name: '',
                        role: '',
                        notes: '',
                      };
                      return (
                        <div
                          key={uk.speakerId}
                          className="p-3.5 rounded-xl bg-slate-950/90 border border-amber-500/30 space-y-2.5"
                        >
                          <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                            <div className="flex items-center gap-2">
                              <span className="px-2 py-0.5 rounded bg-amber-500/20 text-amber-300 font-bold">
                                {uk.speakerId}
                              </span>
                              <span className="text-slate-400">（発言 {uk.count} 回）</span>
                            </div>
                            {audioFile && (
                              <button
                                type="button"
                                onClick={() => seekAudioToTimestamp(uk.timestamp)}
                                className="px-2.5 py-1 rounded-lg bg-indigo-500/20 hover:bg-indigo-500/30 text-indigo-300 flex items-center gap-1 cursor-pointer"
                              >
                                <Volume2 className="w-3.5 h-3.5" />
                                代表箇所 [{uk.timestamp}] を再生して声を確認
                              </button>
                            )}
                          </div>

                          <p className="text-xs text-slate-300 italic bg-slate-900 px-3 py-1.5 rounded-lg border border-slate-800">
                            「{uk.utterance}」
                          </p>

                          <div className="grid grid-cols-1 sm:grid-cols-12 gap-2">
                            <input
                              type="text"
                              value={formVal.timestamp}
                              onChange={(e) =>
                                setQuickRegInputs((prev) => ({
                                  ...prev,
                                  [uk.speakerId]: { ...formVal, timestamp: e.target.value },
                                }))
                              }
                              placeholder="開始時刻"
                              className="sm:col-span-2 px-2.5 py-1.5 rounded-lg bg-slate-900 border border-slate-700 text-xs font-mono text-white"
                            />
                            <input
                              type="text"
                              value={formVal.name}
                              onChange={(e) =>
                                setQuickRegInputs((prev) => ({
                                  ...prev,
                                  [uk.speakerId]: { ...formVal, name: e.target.value },
                                }))
                              }
                              placeholder="氏名（例: 佐藤健一）"
                              className="sm:col-span-3 px-2.5 py-1.5 rounded-lg bg-slate-900 border border-slate-700 text-xs text-white"
                            />
                            <input
                              type="text"
                              value={formVal.role}
                              onChange={(e) =>
                                setQuickRegInputs((prev) => ({
                                  ...prev,
                                  [uk.speakerId]: { ...formVal, role: e.target.value },
                                }))
                              }
                              placeholder="役職・補足（例: 営業部長）"
                              className="sm:col-span-3 px-2.5 py-1.5 rounded-lg bg-slate-900 border border-slate-700 text-xs text-white"
                            />
                            <button
                              type="button"
                              disabled={isRegisteringSpeaker}
                              onClick={() => handleQuickRegisterUnknownSpeaker(uk)}
                              className="sm:col-span-4 px-3 py-1.5 rounded-lg bg-amber-500 hover:bg-amber-400 text-slate-950 font-bold text-xs flex items-center justify-center gap-1 cursor-pointer"
                            >
                              <Scissors className="w-3.5 h-3.5" />
                              記憶＆実名に一括置換
                            </button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </section>
              )}

              {/* 議事録・中間要約・全文文字起こし出力カード */}
              <section className="p-5 rounded-2xl bg-slate-900 border border-slate-800 flex flex-col min-h-[560px]">
                <div className="flex flex-wrap items-center justify-between gap-2 pb-3 border-b border-slate-800">
                  <div className="flex rounded-xl bg-slate-950 p-1 text-xs border border-slate-800">
                    <button
                      type="button"
                      onClick={() => setOutputViewTab('final')}
                      className={`px-3 py-1.5 rounded-lg font-medium transition cursor-pointer ${
                        outputViewTab === 'final'
                          ? 'bg-indigo-600 text-white'
                          : 'text-slate-400 hover:text-white'
                      }`}
                    >
                      📄 完成議事録 (.md)
                    </button>
                    <button
                      type="button"
                      onClick={() => setOutputViewTab('interim')}
                      className={`px-3 py-1.5 rounded-lg font-medium transition cursor-pointer ${
                        outputViewTab === 'interim'
                          ? 'bg-indigo-600 text-white'
                          : 'text-slate-400 hover:text-white'
                      }`}
                    >
                      📑 階層中間要約 {interimSummary ? '✓' : ''}
                    </button>
                    <button
                      type="button"
                      onClick={() => setOutputViewTab('raw')}
                      className={`px-3 py-1.5 rounded-lg font-medium transition cursor-pointer ${
                        outputViewTab === 'raw'
                          ? 'bg-indigo-600 text-white'
                          : 'text-slate-400 hover:text-white'
                      }`}
                    >
                      💬 全文文字起こし ({rawTranscript.length.toLocaleString()}文字)
                    </button>
                  </div>

                  <div className="flex flex-wrap items-center gap-2 text-xs">
                    <button
                      type="button"
                      onClick={() => {
                        const targetText =
                          outputViewTab === 'final'
                            ? finalMinutes
                            : outputViewTab === 'interim'
                            ? interimSummary
                            : rawTranscript;
                        handleCopyText(targetText, outputViewTab);
                      }}
                      className="px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 flex items-center gap-1.5 cursor-pointer"
                    >
                      {copiedKey === outputViewTab ? (
                        <>
                          <Check className="w-3.5 h-3.5 text-emerald-400" />
                          コピー完了
                        </>
                      ) : (
                        <>
                          <Copy className="w-3.5 h-3.5" />
                          コピー
                        </>
                      )}
                    </button>

                    <button
                      type="button"
                      onClick={() => {
                        const today = new Date().toISOString().slice(0, 10).replace(/-/g, '');
                        const cleanTitle = (meetingTitle || '会議').replace(/[\\/:*?"<>|]+/g, '_');
                        if (outputViewTab === 'final') {
                          handleDownloadFile(
                            finalMinutes,
                            `${today}_${cleanTitle}.md`,
                            'text/markdown;charset=utf-8'
                          );
                        } else if (outputViewTab === 'interim') {
                          handleDownloadFile(
                            interimSummary,
                            `interim_${cleanTitle}.md`,
                            'text/markdown;charset=utf-8'
                          );
                        } else {
                          handleDownloadFile(
                            rawTranscript,
                            `raw_${cleanTitle}.txt`,
                            'text/plain;charset=utf-8'
                          );
                        }
                      }}
                      className="px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 flex items-center gap-1.5 cursor-pointer"
                    >
                      <Download className="w-3.5 h-3.5" />
                      ダウンロード
                    </button>

                    <button
                      type="button"
                      disabled={!finalMinutes}
                      onClick={() => handleUploadMinutesToDrive()}
                      className="px-3 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 disabled:opacity-40 text-white font-semibold flex items-center gap-1.5 cursor-pointer"
                    >
                      <CloudUpload className="w-3.5 h-3.5" />
                      Googleドライブへ保存
                    </button>
                  </div>
                </div>

                {driveUploadedInfo && (
                  <div className="mt-3 px-3.5 py-2 rounded-xl bg-emerald-500/15 border border-emerald-500/30 text-xs text-emerald-200 flex items-center justify-between">
                    <span>Googleドライブ保存済: {driveUploadedInfo.name}</span>
                    {driveUploadedInfo.webViewLink && (
                      <a
                        href={driveUploadedInfo.webViewLink}
                        target="_blank"
                        rel="noreferrer"
                        className="text-emerald-300 underline flex items-center gap-1 font-medium"
                      >
                        ドライブで開く <ExternalLink className="w-3 h-3" />
                      </a>
                    )}
                  </div>
                )}

                <div className="flex-1 mt-3 flex flex-col">
                  {outputViewTab === 'final' && (
                    <textarea
                      value={finalMinutes}
                      onChange={(e) => setFinalMinutes(e.target.value)}
                      placeholder="ここに完成した議事録（Markdown形式：結論ファーストの決定事項・担当者/期限付きToDo表・トピック別詳細・保留事項）が出力されます。直接編集も可能です。"
                      className="w-full flex-1 min-h-[460px] p-4 rounded-xl bg-slate-950 border border-slate-800 text-sm text-slate-100 font-mono leading-relaxed focus:outline-none focus:border-indigo-500 resize-y"
                    />
                  )}

                  {outputViewTab === 'interim' && (
                    <textarea
                      value={interimSummary}
                      onChange={(e) => setInterimSummary(e.target.value)}
                      placeholder="全文文字起こしが20,000文字を超える長時間会議の場合、ここにパート別の中間要約（interim_*.md 相当）が自動生成・保存されます。"
                      className="w-full flex-1 min-h-[460px] p-4 rounded-xl bg-slate-950 border border-slate-800 text-sm text-slate-100 font-mono leading-relaxed focus:outline-none focus:border-indigo-500 resize-y"
                    />
                  )}

                  {outputViewTab === 'raw' && (
                    <textarea
                      value={rawTranscript}
                      onChange={(e) => setRawTranscript(e.target.value)}
                      placeholder="ここに通しタイムスタンプ [HH:MM:SS] と話者名付きの全文文字起こし（raw_*.txt 相当）が出力されます。"
                      className="w-full flex-1 min-h-[460px] p-4 rounded-xl bg-slate-950 border border-slate-800 text-sm text-slate-100 font-mono leading-relaxed focus:outline-none focus:border-indigo-500 resize-y"
                    />
                  )}
                </div>
              </section>
            </div>
          </div>
        )}

        {/* ==================================================================
            タブ2: 参加者事前登録 & 話者記憶・声紋管理
           ================================================================== */}
        {activeTab === 'speakers' && (
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
            <div className="lg:col-span-5">
              <form
                onSubmit={handleRegisterSpeakerFormSubmit}
                className="p-5 rounded-2xl bg-slate-900 border border-slate-800 space-y-4"
              >
                <div>
                  <h2 className="text-base font-bold text-white flex items-center gap-2">
                    <UserPlus className="w-4 h-4 text-indigo-400" />
                    参加者・話者の新規登録 / 更新
                  </h2>
                  <p className="text-xs text-slate-400 mt-1">
                    音声がなくても「氏名・役職・補足説明」だけで事前登録でき、AIがその補足情報をもとに文字起こし時の話者を推測します。音声があれば12秒声紋も紐付けられます。
                  </p>
                </div>

                <div>
                  <label className="block text-xs text-slate-400 mb-1">氏名（必須） *</label>
                  <input
                    type="text"
                    required
                    value={regName}
                    onChange={(e) => setRegName(e.target.value)}
                    placeholder="例: 田中太郎"
                    className="w-full px-3 py-2 rounded-xl bg-slate-950 border border-slate-700 text-sm text-white"
                  />
                </div>

                <div>
                  <label className="block text-xs text-slate-400 mb-1">役職・所属（任意）</label>
                  <input
                    type="text"
                    value={regRole}
                    onChange={(e) => setRegRole(e.target.value)}
                    placeholder="例: プロダクト開発部長"
                    className="w-full px-3 py-2 rounded-xl bg-slate-950 border border-slate-700 text-sm text-white"
                  />
                </div>

                <div>
                  <label className="block text-xs text-slate-400 mb-1">
                    補足説明・AIが話者を推測するためのヒント（任意）
                  </label>
                  <textarea
                    rows={3}
                    value={regNotes}
                    onChange={(e) => setRegNotes(e.target.value)}
                    placeholder="例: 進行役・ファシリテーター。低めの男性ボイス。主にシステム開発の予算やリリース日程について意思決定する立場。「要するに」が口癖。"
                    className="w-full px-3 py-2 rounded-xl bg-slate-950 border border-slate-700 text-xs text-white focus:outline-none focus:border-indigo-500"
                  />
                </div>

                {/* 声紋（12秒）切り出しを紐付けるオプション */}
                <div className="p-3.5 rounded-xl bg-slate-950 border border-slate-800 space-y-3">
                  <label className="flex items-center gap-2 text-xs font-semibold text-indigo-300 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={regAttachVoice}
                      onChange={(e) => setRegAttachVoice(e.target.checked)}
                      className="accent-indigo-500"
                    />
                    音声から12秒間の声紋サンプルを切り出して紐付ける（任意）
                  </label>

                  {regAttachVoice && (
                    <div className="space-y-3 pt-1 border-t border-slate-800/80">
                      <div className="flex items-center justify-between text-xs">
                        <span className="text-slate-300 font-medium truncate">
                          対象音声: {audioFile ? audioFile.name : '未選択'}
                        </span>
                        <label className="text-indigo-400 hover:underline cursor-pointer shrink-0">
                          別の音声を選択
                          <input
                            type="file"
                            accept="audio/*,video/mp4,video/webm,.mp3,.wav,.m4a"
                            className="hidden"
                            onChange={(e) => {
                              const f = e.target.files?.[0];
                              if (f) setAudioFile(f);
                            }}
                          />
                        </label>
                      </div>

                      {audioFile && (
                        <>
                          <audio
                            src={audioUrl}
                            controls
                            onTimeUpdate={(e) => setCurrentPlayTime(e.currentTarget.currentTime)}
                            className="w-full h-9"
                          />
                          <button
                            type="button"
                            onClick={() => setRegStartTime(formatHms(currentPlayTime))}
                            className="w-full py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-xs text-indigo-300 font-medium cursor-pointer"
                          >
                            現在の再生位置 [{formatHms(currentPlayTime)}] を開始時刻にセット
                          </button>
                        </>
                      )}

                      <div className="grid grid-cols-2 gap-3">
                        <div>
                          <label className="block text-xs text-slate-400 mb-1">
                            開始時刻 (HH:MM:SS)
                          </label>
                          <input
                            type="text"
                            value={regStartTime}
                            onChange={(e) => setRegStartTime(e.target.value)}
                            placeholder="00:12:34"
                            className="w-full px-3 py-1.5 rounded-xl bg-slate-900 border border-slate-700 text-xs font-mono text-white"
                          />
                        </div>
                        <div className="flex items-end">
                          <button
                            type="button"
                            onClick={handlePreviewVoiceSample}
                            className="w-full py-1.5 px-3 rounded-xl bg-slate-800 hover:bg-slate-700 text-xs font-medium text-slate-200 flex items-center justify-center gap-1.5 cursor-pointer"
                          >
                            <Volume2 className="w-3.5 h-3.5 text-indigo-400" />
                            12秒切り出し試聴
                          </button>
                        </div>
                      </div>

                      {regPreviewSample && (
                        <div className="p-2.5 rounded-xl bg-indigo-500/10 border border-indigo-500/30 space-y-1.5">
                          <div className="text-[11px] text-indigo-200 flex justify-between">
                            <span>切り出しプレビュー ({regPreviewSample.startHms}〜 12秒間)</span>
                            <span>{regPreviewSample.sizeKb.toFixed(1)} KB</span>
                          </div>
                          <audio src={regPreviewSample.previewUrl} controls className="w-full h-8" />
                        </div>
                      )}
                    </div>
                  )}
                </div>

                <div>
                  <label className="block text-xs text-slate-400 mb-1">
                    議事録内でこの氏名に一括置換する仮ID（任意）
                  </label>
                  <input
                    type="text"
                    value={regReplaceId}
                    onChange={(e) => setRegReplaceId(e.target.value)}
                    placeholder="例: 未知の話者A"
                    className="w-full px-3 py-2 rounded-xl bg-slate-950 border border-slate-700 text-sm text-white"
                  />
                </div>

                <button
                  type="submit"
                  disabled={isRegisteringSpeaker}
                  className="w-full py-3 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-white font-semibold text-sm flex items-center justify-center gap-2 cursor-pointer"
                >
                  <UserPlus className="w-4 h-4" />
                  {regAttachVoice
                    ? '12秒声紋を切り出して話者メモリに登録'
                    : '参加者情報（補足説明）を登録'}
                </button>
              </form>
            </div>

            <div className="lg:col-span-7 space-y-4">
              <section className="p-5 rounded-2xl bg-slate-900 border border-slate-800 space-y-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <h2 className="text-base font-bold text-white flex items-center gap-2">
                      <Users className="w-4 h-4 text-emerald-400" />
                      登録済み参加者・話者メモリ一覧 ({speakers.length}名)
                    </h2>
                    <p className="text-xs text-slate-400">
                      登録済みメンバーは次回の文字起こし時にワンクリックで呼び出して、声紋と補足説明から話者を自動識別できます。
                    </p>
                  </div>

                  <div className="flex flex-wrap gap-2 text-xs">
                    <button
                      type="button"
                      onClick={handleExportSpeakersJson}
                      className="px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 flex items-center gap-1.5 cursor-pointer"
                    >
                      <Download className="w-3.5 h-3.5" />
                      JSON書き出し
                    </button>
                    <label className="px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 flex items-center gap-1.5 cursor-pointer">
                      <Upload className="w-3.5 h-3.5" />
                      JSON読み込み
                      <input
                        type="file"
                        accept=".json"
                        className="hidden"
                        onChange={handleImportSpeakersJson}
                      />
                    </label>
                    <button
                      type="button"
                      onClick={() => {
                        const md = generateSpeakerMemoryMarkdown(speakers);
                        handleDownloadFile(md, 'speaker-memory.md', 'text/markdown;charset=utf-8');
                      }}
                      className="px-3 py-1.5 rounded-lg bg-indigo-600/20 text-indigo-300 hover:bg-indigo-600/30 flex items-center gap-1.5 cursor-pointer"
                    >
                      <FileText className="w-3.5 h-3.5" />
                      speaker-memory.md 出力
                    </button>
                  </div>
                </div>

                {speakers.length === 0 ? (
                  <div className="p-8 text-center rounded-xl bg-slate-950 border border-slate-800 text-slate-400 text-sm">
                    まだ登録済みの参加者がいません。左のフォームから氏名・役職・補足説明を事前登録してください。
                  </div>
                ) : (
                  <div className="space-y-3">
                    {speakers.map((sp) => (
                      <div
                        key={sp.name}
                        className="p-4 rounded-xl bg-slate-950 border border-slate-800 flex flex-col sm:flex-row sm:items-center justify-between gap-3"
                      >
                        <div className="space-y-1 flex-1 min-w-0">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="font-bold text-white text-sm">{sp.name}</span>
                            {sp.role && (
                              <span className="text-xs px-2 py-0.5 rounded bg-slate-800 text-slate-300">
                                {sp.role}
                              </span>
                            )}
                            <span
                              className={`text-[11px] px-2 py-0.5 rounded font-medium ${
                                sp.audioBase64
                                  ? 'bg-indigo-500/20 text-indigo-300'
                                  : 'bg-amber-500/15 text-amber-300'
                              }`}
                            >
                              {sp.audioBase64 ? '🎤 声紋登録済' : '📝 補足情報のみ（文脈推測）'}
                            </span>
                          </div>
                          {sp.notes && <p className="text-xs text-slate-300">{sp.notes}</p>}
                          <p className="text-[11px] text-slate-500">
                            {sp.audioBase64
                              ? `切り出し元: ${sp.source_audio || '-'} [${sp.source_timestamp || '-'}] · `
                              : ''}
                            更新: {sp.updated_at ? new Date(sp.updated_at).toLocaleString('ja-JP') : '-'}
                          </p>
                        </div>

                        <div className="flex items-center gap-2 shrink-0">
                          {sp.audioBase64 && (
                            <audio
                              src={`data:${sp.mimeType || 'audio/wav'};base64,${sp.audioBase64}`}
                              controls
                              className="h-8 w-44"
                            />
                          )}
                          <button
                            type="button"
                            onClick={() => {
                              setRegName(sp.name);
                              setRegRole(sp.role || '');
                              setRegNotes(sp.notes || '');
                              setRegAttachVoice(Boolean(audioFile));
                            }}
                            className="px-2.5 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-xs text-slate-200 flex items-center gap-1 cursor-pointer"
                            title="編集または声紋を追加"
                          >
                            <Edit3 className="w-3.5 h-3.5" />
                            編集/声紋追加
                          </button>
                          <button
                            type="button"
                            onClick={async () => {
                              await deleteSpeakerProfile(sp.name);
                              await refreshSpeakersAndHistory(false);
                              setSelectedMemberNames((prev) =>
                                prev.filter((n) => n !== sp.name)
                              );
                              showToast(`話者「${sp.name}」を削除しました`);
                            }}
                            className="p-2 rounded-lg bg-rose-500/10 hover:bg-rose-500/25 text-rose-400 cursor-pointer"
                            title="削除"
                          >
                            <Trash2 className="w-4 h-4" />
                          </button>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </section>
            </div>
          </div>
        )}

        {/* ==================================================================
            タブ3: 生成履歴
           ================================================================== */}
        {activeTab === 'history' && (
          <section className="p-5 rounded-2xl bg-slate-900 border border-slate-800 space-y-4">
            <h2 className="text-base font-bold text-white flex items-center gap-2">
              <History className="w-4 h-4 text-indigo-400" />
              作成した議事録・文字起こし履歴 ({historyItems.length}件)
            </h2>

            {historyItems.length === 0 ? (
              <div className="p-8 text-center rounded-xl bg-slate-950 border border-slate-800 text-slate-400 text-sm">
                まだ履歴がありません。
              </div>
            ) : (
              <div className="space-y-3">
                {historyItems.map((item) => (
                  <div
                    key={item.id}
                    className="p-4 rounded-xl bg-slate-950 border border-slate-800 flex flex-wrap items-center justify-between gap-3"
                  >
                    <div className="space-y-1">
                      <div className="font-bold text-white text-sm">{item.title}</div>
                      <div className="text-xs text-slate-400">
                        元音声: {item.audioFileName} · 文字数:{' '}
                        {(item.rawTranscript?.length || 0).toLocaleString()}文字 · モデル:{' '}
                        {item.modelUsed} · 作成:{' '}
                        {item.createdAt ? new Date(item.createdAt).toLocaleString('ja-JP') : '-'}
                      </div>
                    </div>

                    <div className="flex items-center gap-2 text-xs">
                      <button
                        type="button"
                        onClick={() => {
                          setCurrentHistoryId(item.id);
                          setMeetingTitle(item.title);
                          setRawTranscript(item.rawTranscript || '');
                          setInterimSummary(item.interimSummary || '');
                          setFinalMinutes(item.finalMinutes || '');
                          setOutputViewTab('final');
                          setActiveTab('pipeline');
                          showToast(`履歴「${item.title}」をエディタに読み込みました`);
                        }}
                        className="px-3 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white font-medium cursor-pointer"
                      >
                        開いて編集・確認
                      </button>
                      <button
                        type="button"
                        onClick={() =>
                          handleDownloadFile(
                            item.finalMinutes || '',
                            `${item.title}.md`,
                            'text/markdown;charset=utf-8'
                          )
                        }
                        className="px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 cursor-pointer"
                      >
                        .md 保存
                      </button>
                      <button
                        type="button"
                        onClick={async () => {
                          await deleteHistoryItem(item.id);
                          await refreshSpeakersAndHistory(false);
                        }}
                        className="p-1.5 rounded-lg bg-rose-500/10 hover:bg-rose-500/25 text-rose-400 cursor-pointer"
                      >
                        <Trash2 className="w-4 h-4" />
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </section>
        )}
      </main>
    </div>
  );
}
