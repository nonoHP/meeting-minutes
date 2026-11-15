import React, { useState, useEffect, useRef, useMemo } from 'react';
import {
  Mic,
  Upload,
  FileAudio,
  Sparkles,
  Users,
  UserPlus,
  Settings,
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
  BookOpen,
  Scissors,
  ExternalLink,
  Key,
  FolderOpen,
  Zap,
} from 'lucide-react';

import {
  AVAILABLE_MODELS,
  loadSettings,
  saveSettings,
  parseQuickSetupBundle,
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
  DEFAULT_TERMINOLOGY_DICT,
  DEFAULT_MINUTES_TEMPLATE,
} from './utils/storage.js';

import {
  formatHms,
  parseTimestampToSeconds,
  splitAudioFileIntoChunks,
  extractVoiceSample12Sec,
  getAudioDurationFromBlob,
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
  callGeminiGenerateContentWithRetry,
} from './utils/geminiClient.js';

export default function App() {
  // ============================================================================
  // ステート管理
  // ============================================================================
  const [activeTab, setActiveTab] = useState('pipeline'); // 'pipeline' | 'speakers' | 'history' | 'settings'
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

  // 話者登録（モードB）フォーム状態
  const [regStartTime, setRegStartTime] = useState('00:00:00');
  const [regName, setRegName] = useState('');
  const [regRole, setRegRole] = useState('');
  const [regNotes, setRegNotes] = useState('');
  const [regReplaceId, setRegReplaceId] = useState('');
  const [regPreviewSample, setRegPreviewSample] = useState(null);
  const [isRegisteringSpeaker, setIsRegisteringSpeaker] = useState(false);

  // 未知の話者クイック登録用フォーム状態
  const [quickRegInputs, setQuickRegInputs] = useState({});

  // 設定タブ用一時状態
  const [quickSetupCode, setQuickSetupCode] = useState('');
  const [showApiKey, setShowApiKey] = useState(false);
  const [isTestingApi, setIsTestingApi] = useState(false);
  const [newTermWrong, setNewTermWrong] = useState('');
  const [newTermCorrect, setNewTermCorrect] = useState('');
  const [newTermNote, setNewTermNote] = useState('');

  // ============================================================================
  // 初期ロード & URLハッシュからのワンクリック初期設定自動取り込み
  // ============================================================================
  useEffect(() => {
    refreshSpeakersAndHistory();

    // URLハッシュ (#setup=...) があればブラウザ内で自動インポートし、URLから消去する
    const hash = window.location.hash || '';
    if (hash.startsWith('#setup=')) {
      const encoded = decodeURIComponent(hash.slice('#setup='.length));
      try {
        const merged = parseQuickSetupBundle(encoded, loadSettings());
        setSettings(merged);
        saveSettings(merged);
        window.history.replaceState(null, '', window.location.pathname + window.location.search);
        showToast('⚡ ワンクリック初期設定（APIキー＆Googleドライブ認証情報）を自動登録しました！');
      } catch (err) {
        console.warn('URLハッシュ設定の読み込みに失敗:', err);
      }
    }
  }, []);

  useEffect(() => {
    saveSettings(settings);
  }, [settings]);

  async function refreshSpeakersAndHistory() {
    try {
      const [spList, histList] = await Promise.all([getAllSpeakers(), getAllHistoryItems()]);
      setSpeakers(spList);
      setSelectedMemberNames(spList.map((s) => s.name));
      setHistoryItems(histList);
    } catch (e) {
      console.error('データ初期化エラー:', e);
    }
  }

  function showToast(msg) {
    setSuccessNotice(msg);
    setTimeout(() => {
      setSuccessNotice((prev) => (prev === msg ? '' : prev));
    }, 5000);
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

  const isDriveConfigured = Boolean(
    (settings.gdriveRefreshToken && settings.gdriveClientSecret) || settings.gdriveAccessToken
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
    showToast(`現在の再生時刻 [${formatHms(sec)}] を開始時刻にセットしました`);
  }

  // ============================================================================
  // Googleドライブ接続（ポップアップ不要・バックグラウンド自動トークン更新）
  // ============================================================================
  async function getActiveDriveToken(forceRefresh = false) {
    try {
      const token = await ensureValidDriveAccessToken(
        settings,
        (updatedFields) => {
          setSettings((prev) => ({ ...prev, ...updatedFields }));
        },
        forceRefresh
      );
      return token;
    } catch (err) {
      if (String(err.message).includes('NEED_QUICK_SETUP')) {
        setActiveTab('settings');
      }
      throw err;
    }
  }

  async function handleConnectGoogleDriveButton() {
    setErrorMessage('');
    try {
      const token = await getActiveDriveToken(true);
      if (token) {
        showToast('Googleドライブとの接続（トークン自動更新）を確認しました！');
      }
    } catch (err) {
      setErrorMessage(err.message.replace('NEED_QUICK_SETUP: ', ''));
    }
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
      if (files.length === 0) {
        setErrorMessage(`Googleドライブ内に "${gdriveQuery}" に一致するファイルが見つかりませんでした。`);
      }
    } catch (err) {
      setErrorMessage(err.message.replace('NEED_QUICK_SETUP: ', ''));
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
      setMeetingTitle(file.name.replace(/\.[^/.]+$/, ''));
      setStatusMessage('');
      showToast(`Googleドライブから "${file.name}" を読み込みました！`);
    } catch (err) {
      setErrorMessage(err.message.replace('NEED_QUICK_SETUP: ', ''));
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
      setErrorMessage(err.message.replace('NEED_QUICK_SETUP: ', ''));
    }
  }

  // ============================================================================
  // ワンクリック初期設定コード / token.json 取り込みハンドラ
  // ============================================================================
  async function handleApplyQuickSetupCode(rawStr) {
    setErrorMessage('');
    try {
      const merged = parseQuickSetupBundle(rawStr, settings);
      setSettings(merged);
      saveSettings(merged);
      setQuickSetupCode('');

      // もしリフレッシュトークンが含まれていればその場で最新アクセストークンを取得して検証
      if (merged.gdriveRefreshToken && merged.gdriveClientId && merged.gdriveClientSecret) {
        const token = await ensureValidDriveAccessToken(
          merged,
          (updatedFields) => {
            setSettings((prev) => ({ ...prev, ...updatedFields }));
          },
          true
        );
        if (token) {
          showToast('⚡ APIキーとGoogleドライブ自動認証設定が完了し、ドライブ接続に成功しました！');
          return;
        }
      }
      showToast('⚡ 設定を取り込みました！');
    } catch (err) {
      setErrorMessage(err.message);
    }
  }

  function handleImportTokenJsonFile(e) {
    const file = e.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      handleApplyQuickSetupCode(String(reader.result || ''));
    };
    reader.readAsText(file, 'utf-8');
  }

  // ============================================================================
  // メインパイプライン：20分分割 -> 声紋照合文字起こし -> 階層型要約 -> 自動保存
  // ============================================================================
  async function handleRunFullPipeline() {
    setErrorMessage('');
    setDriveUploadedInfo(null);

    if (!settings.apiKey || !settings.apiKey.trim()) {
      setErrorMessage('Gemini APIキーが未設定です。「ルール・用語辞書 & 設定」タブで設定してください。');
      setActiveTab('settings');
      return;
    }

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

      // 2. 選択された参加メンバーの声紋サンプルを抽出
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

        allPartsTexts.push(`${partHeader}\n{chunkTranscript}\n`.replace('{chunkTranscript}', chunkTranscript));

        const currentCombined = [
          `# 全文文字起こしログ: ${audioFile.name}`,
          `# 生成日時: ${new Date().toLocaleString('ja-JP')}`,
          `# 使用モデル: ${settings.transcribeModel}`,
          `# 照合話者 (${activeSpeakers.length}名): ${
            activeSpeakers.map((s) => s.name).join(', ') || 'なし（未登録）'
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
        `# 照合話者 (${activeSpeakers.length}名): ${
          activeSpeakers.map((s) => s.name).join(', ') || 'なし（未登録）'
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
        modelUsed: `${settings.transcribeModel} / ${settings.summaryModel}`,
      });
      setCurrentHistoryId(savedRecord.id);
      await refreshSpeakersAndHistory();

      // 6. 自動Googleドライブアップロード設定が有効な場合
      if ((settings.autoUploadToDrive || settings.gdriveOutputFolderId) && isDriveConfigured) {
        await handleUploadMinutesToDrive(generatedFinal, savedRecord.title);
      }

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
      const { interimSummary: genInterim, finalMinutes: genFinal } =
        await generateHierarchicalMinutesFromTranscript({
          apiKey: settings.apiKey.trim(),
          modelId: settings.summaryModel,
          rawTranscript,
          audioFileName: audioFile?.name || `${meetingTitle || '会議'}.mp3`,
          speakers,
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
      await refreshSpeakersAndHistory();
      setStatusMessage('');
      showToast('議事録の再生成が完了しました！');
    } catch (err) {
      setErrorMessage(err.message);
    } finally {
      setIsProcessing(false);
    }
  }

  // ============================================================================
  // モードB：声紋切り出し（12秒）＆話者記憶登録＆未知の話者一括置換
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
    startTimeStr,
    nameStr,
    roleStr,
    notesStr,
    replaceUnknownId,
  }) {
    if (!audioFile) {
      throw new Error('声紋を切り出すための元音声ファイルが読み込まれていません。');
    }
    if (!nameStr || !nameStr.trim()) {
      throw new Error('登録する話者の氏名を入力してください。');
    }

    const sample = await extractVoiceSample12Sec(audioFile, startTimeStr, 12);
    const cleanName = nameStr.trim();

    await saveSpeakerProfile({
      name: cleanName,
      role: roleStr || '',
      notes: notesStr || '',
      audioBase64: sample.audioBase64,
      mimeType: sample.mimeType,
      source_audio: audioFile.name,
      source_timestamp: sample.startHms,
    });

    if (replaceUnknownId && replaceUnknownId.trim()) {
      const targetId = replaceUnknownId.trim();
      setRawTranscript((prev) => (prev ? prev.split(targetId).join(cleanName) : prev));
      setInterimSummary((prev) => (prev ? prev.split(targetId).join(cleanName) : prev));
      setFinalMinutes((prev) => (prev ? prev.split(targetId).join(cleanName) : prev));
      await replaceUnknownSpeakerInHistory(currentHistoryId, targetId, cleanName);
    }

    await refreshSpeakersAndHistory();
    return sample;
  }

  async function handleRegisterSpeakerFormSubmit(e) {
    e.preventDefault();
    setErrorMessage('');
    setIsRegisteringSpeaker(true);
    try {
      await executeSpeakerRegistration({
        startTimeStr: regStartTime,
        nameStr: regName,
        roleStr: regRole,
        notesStr: regNotes,
        replaceUnknownId: regReplaceId,
      });
      showToast(
        `話者「${regName.trim()}」の12秒声紋を記憶しました！` +
          (regReplaceId ? `（${regReplaceId} を一括置換済み）` : '')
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
        startTimeStr: info.timestamp || unknownItem.timestamp,
        nameStr: info.name,
        roleStr: info.role || '',
        notesStr: info.notes || '',
        replaceUnknownId: unknownItem.speakerId,
      });
      showToast(
        `${unknownItem.speakerId} を「${info.name.trim()}」として12秒声紋登録し、議事録・文字起こし内を一括置換しました！`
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

  function handleDownloadFile(content, fileName, mimeType = 'text/plain;charset=utf-8') {
    const blob = new Blob([content], { type: mimeType });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = fileName;
    a.click();
    URL.revokeObjectURL(url);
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
        await refreshSpeakersAndHistory();
        showToast(`${list.length}名の話者プロフィールをインポートしました！`);
      } catch (err) {
        setErrorMessage(`インポート失敗: ${err.message}`);
      }
    };
    reader.readAsText(file, 'utf-8');
  }

  async function handleTestApiKey() {
    setErrorMessage('');
    setIsTestingApi(true);
    try {
      const res = await callGeminiGenerateContentWithRetry({
        apiKey: settings.apiKey.trim(),
        modelId: settings.transcribeModel,
        parts: [{ text: '接続確認テストです。「OK」とだけ返答してください。' }],
        maxRetries: 1,
      });
      showToast(`API疎通成功 (${settings.transcribeModel}): ${res.slice(0, 30)}`);
    } catch (err) {
      setErrorMessage(`API疎通エラー: ${err.message}`);
    } finally {
      setIsTestingApi(false);
    }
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
                  最大6時間・声紋記憶対応
                </span>
              </div>
              <p className="text-xs text-slate-400">
                Speaker Memory × 20分自動分割・無音スキップ・階層型要約システム
              </p>
            </div>
          </div>

          {/* ステータスバッジ＆Googleドライブ接続 */}
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <span className="px-2.5 py-1 rounded-lg bg-slate-800 border border-slate-700 text-slate-300 flex items-center gap-1.5">
              <Sparkles className="w-3.5 h-3.5 text-amber-400" />
              モデル: <strong className="text-white">{settings.transcribeModel}</strong>
            </span>

            <span className="px-2.5 py-1 rounded-lg bg-slate-800 border border-slate-700 text-slate-300 flex items-center gap-1.5">
              <Users className="w-3.5 h-3.5 text-emerald-400" />
              記憶話者: <strong className="text-white">{speakers.length}名</strong>
            </span>

            <button
              type="button"
              onClick={handleConnectGoogleDriveButton}
              className={`px-3 py-1 rounded-lg border flex items-center gap-1.5 font-medium transition cursor-pointer ${
                isDriveConfigured
                  ? 'bg-emerald-500/15 border-emerald-500/40 text-emerald-300 hover:bg-emerald-500/25'
                  : 'bg-slate-800 border-slate-700 text-slate-300 hover:bg-slate-700'
              }`}
            >
              <Cloud className="w-3.5 h-3.5" />
              {isDriveConfigured ? 'Googleドライブ自動認証済' : 'Googleドライブ設定'}
            </button>
          </div>
        </div>

        {/* ナビゲーションタブ */}
        <div className="max-w-7xl mx-auto px-4 flex gap-1 overflow-x-auto">
          {[
            { id: 'pipeline', label: '議事録生成パイプライン', icon: Sparkles },
            { id: 'speakers', label: `話者記憶・声紋管理 (${speakers.length})`, icon: Users },
            { id: 'history', label: `生成履歴 (${historyItems.length})`, icon: History },
            { id: 'settings', label: 'ルール・用語辞書 & 設定', icon: Settings },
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
            {/* 左カラム：音声入力・参加者フィルタ・実行コントロール */}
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
                        placeholder="ドライブ共有URL / ファイルID / ファイル名（空欄で検索すると最新一覧）"
                        className="flex-1 px-3 py-2 rounded-xl bg-slate-950 border border-slate-700 text-sm text-white focus:outline-none focus:border-indigo-500"
                      />
                      <button
                        type="button"
                        disabled={isGdriveLoading || !gdriveQuery.trim()}
                        onClick={() => handleFetchAudioFromDrive()}
                        className="px-3.5 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 text-xs font-semibold text-white flex items-center gap-1.5 cursor-pointer shrink-0"
                      >
                        <Cloud className="w-4 h-4" />
                        直接取得
                      </button>
                      <button
                        type="button"
                        disabled={isGdriveLoading}
                        onClick={handleSearchDriveFiles}
                        className="px-3 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-xs font-medium text-slate-200 flex items-center gap-1 cursor-pointer shrink-0"
                        title="ドライブ内を検索して一覧表示"
                      >
                        <Search className="w-4 h-4" />
                        一覧検索
                      </button>
                    </div>

                    {gdriveSearchResults.length > 0 && (
                      <div className="max-h-44 overflow-y-auto rounded-xl border border-slate-800 bg-slate-950 divide-y divide-slate-800/80 text-xs">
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

                {/* 選択済み音声プレビュー & 内蔵プレイヤー */}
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
                        この時刻から12秒声紋を登録する
                      </button>
                    </div>
                  </div>
                )}

                {/* 会議タイトル入力 */}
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

              {/* Step 2: 参加メンバー声紋フィルタ (--members) */}
              <section className="p-5 rounded-2xl bg-slate-900 border border-slate-800 space-y-3">
                <div className="flex items-center justify-between">
                  <h2 className="text-sm font-semibold text-white flex items-center gap-2">
                    <Users className="w-4 h-4 text-emerald-400" />
                    2. 参加メンバー声紋フィルタ（話者記憶照合）
                  </h2>
                  {speakers.length > 0 && (
                    <div className="flex gap-2 text-xs">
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
                  )}
                </div>

                {speakers.length === 0 ? (
                  <div className="p-3 rounded-xl bg-slate-950 border border-slate-800/80 text-xs text-slate-400">
                    現在登録されている声紋はありません。初回はこのまま実行すると、未登録メンバーが{' '}
                    <code className="text-amber-300">未知の話者A</code>,{' '}
                    <code className="text-amber-300">未知の話者B</code>{' '}
                    として自動識別され、文字起こし完了後にワンクリックで声紋記憶できます。
                  </div>
                ) : (
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 max-h-44 overflow-y-auto pr-1">
                    {speakers.map((sp) => {
                      const checked = selectedMemberNames.includes(sp.name);
                      return (
                        <label
                          key={sp.name}
                          className={`p-2.5 rounded-xl border text-xs flex items-start gap-2.5 cursor-pointer transition ${
                            checked
                              ? 'bg-emerald-500/10 border-emerald-500/40 text-white'
                              : 'bg-slate-950 border-slate-800 text-slate-400'
                          }`}
                        >
                          <input
                            type="checkbox"
                            checked={checked}
                            onChange={(e) => {
                              if (e.target.checked) {
                                setSelectedMemberNames((prev) => [...prev, sp.name]);
                              } else {
                                setSelectedMemberNames((prev) => prev.filter((n) => n !== sp.name));
                              }
                            }}
                            className="mt-0.5 accent-emerald-500"
                          />
                          <div className="truncate">
                            <div className="font-semibold truncate">{sp.name}</div>
                            {sp.role && <div className="text-slate-400 truncate">{sp.role}</div>}
                          </div>
                        </label>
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
                    途中再開キャッシュを無視して最初から実行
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

                {/* チャンク別レジューム＆無音スキップ進捗リスト */}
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
              {/* 未知の話者が検出された場合の声紋記憶＆一括置換カード */}
              {detectedUnknownSpeakers.length > 0 && (
                <section className="p-5 rounded-2xl bg-amber-500/10 border border-amber-500/30 space-y-3">
                  <div className="flex items-start justify-between gap-2">
                    <div>
                      <h3 className="text-sm font-bold text-amber-300 flex items-center gap-2">
                        <UserPlus className="w-4 h-4" />
                        未登録の話者（{detectedUnknownSpeakers.length}名）が検出されました
                      </h3>
                      <p className="text-xs text-amber-200/80 mt-0.5">
                        お名前と役職を入力して「12秒声紋記憶＆実名に一括置換」を押すと、該当時刻から12秒の声紋を切り出して記憶し、議事録内の仮IDを実名へ一括更新します。
                      </p>
                    </div>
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
                            <button
                              type="button"
                              onClick={() => seekAudioToTimestamp(uk.timestamp)}
                              className="px-2.5 py-1 rounded-lg bg-indigo-500/20 hover:bg-indigo-500/30 text-indigo-300 flex items-center gap-1 cursor-pointer"
                            >
                              <Volume2 className="w-3.5 h-3.5" />
                              代表箇所 [{uk.timestamp}] を再生して声を確認
                            </button>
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
                              placeholder="役職・所属（例: 営業部長）"
                              className="sm:col-span-3 px-2.5 py-1.5 rounded-lg bg-slate-900 border border-slate-700 text-xs text-white"
                            />
                            <button
                              type="button"
                              disabled={isRegisteringSpeaker}
                              onClick={() => handleQuickRegisterUnknownSpeaker(uk)}
                              className="sm:col-span-4 px-3 py-1.5 rounded-lg bg-amber-500 hover:bg-amber-400 text-slate-950 font-bold text-xs flex items-center justify-center gap-1 cursor-pointer"
                            >
                              <Scissors className="w-3.5 h-3.5" />
                              12秒声紋記憶＆実名に一括置換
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
            タブ2: 話者記憶 (Speaker Memory) & 声紋登録
           ================================================================== */}
        {activeTab === 'speakers' && (
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
            <div className="lg:col-span-5">
              <form
                onSubmit={handleRegisterSpeakerFormSubmit}
                className="p-5 rounded-2xl bg-slate-900 border border-slate-800 space-y-4"
              >
                <h2 className="text-base font-bold text-white flex items-center gap-2">
                  <Scissors className="w-4 h-4 text-indigo-400" />
                  12秒声紋サンプル切り出し＆話者記憶登録
                </h2>
                <p className="text-xs text-slate-400">
                  指定した開始時刻から12秒間の声紋サンプル（モノラル・16kHz）を切り出し、話者メモリに登録します。
                </p>

                <div className="p-3.5 rounded-xl bg-slate-950 border border-slate-800 space-y-2.5">
                  <div className="flex items-center justify-between text-xs">
                    <span className="text-slate-300 font-medium">
                      対象音声: {audioFile ? audioFile.name : '未選択'}
                    </span>
                    <label className="text-indigo-400 hover:underline cursor-pointer">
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
                </div>

                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className="block text-xs text-slate-400 mb-1">
                      開始時刻 (HH:MM:SS) *
                    </label>
                    <input
                      type="text"
                      required
                      value={regStartTime}
                      onChange={(e) => setRegStartTime(e.target.value)}
                      placeholder="00:12:34"
                      className="w-full px-3 py-2 rounded-xl bg-slate-950 border border-slate-700 text-sm font-mono text-white"
                    />
                  </div>
                  <div className="flex items-end">
                    <button
                      type="button"
                      onClick={handlePreviewVoiceSample}
                      className="w-full py-2 px-3 rounded-xl bg-slate-800 hover:bg-slate-700 text-xs font-medium text-slate-200 flex items-center justify-center gap-1.5 cursor-pointer"
                    >
                      <Volume2 className="w-4 h-4 text-indigo-400" />
                      12秒切り出し試聴
                    </button>
                  </div>
                </div>

                {regPreviewSample && (
                  <div className="p-3 rounded-xl bg-indigo-500/10 border border-indigo-500/30 space-y-1.5">
                    <div className="text-xs text-indigo-200 flex justify-between">
                      <span>切り出しプレビュー ({regPreviewSample.startHms}〜 12秒間)</span>
                      <span>{regPreviewSample.sizeKb.toFixed(1)} KB</span>
                    </div>
                    <audio src={regPreviewSample.previewUrl} controls className="w-full h-8" />
                  </div>
                )}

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
                    声質・担当領域などの特徴メモ（任意）
                  </label>
                  <input
                    type="text"
                    value={regNotes}
                    onChange={(e) => setRegNotes(e.target.value)}
                    placeholder="例: 落ち着いた低音、技術判断・アーキテクチャ担当"
                    className="w-full px-3 py-2 rounded-xl bg-slate-950 border border-slate-700 text-sm text-white"
                  />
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
                  声紋（12秒）を切り出して話者メモリに登録
                </button>
              </form>
            </div>

            <div className="lg:col-span-7 space-y-4">
              <section className="p-5 rounded-2xl bg-slate-900 border border-slate-800 space-y-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <h2 className="text-base font-bold text-white flex items-center gap-2">
                      <Users className="w-4 h-4 text-emerald-400" />
                      登録済み話者メモリ一覧 ({speakers.length}名)
                    </h2>
                    <p className="text-xs text-slate-400">
                      登録された声紋データはブラウザ内 (IndexedDB) に永続保存され、次回以降の文字起こし時に自動照合されます。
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
                    まだ登録済みの話者がいません。左のフォームまたは議事録生成後の「未知の話者」カードから登録してください。
                  </div>
                ) : (
                  <div className="space-y-3">
                    {speakers.map((sp) => (
                      <div
                        key={sp.name}
                        className="p-4 rounded-xl bg-slate-950 border border-slate-800 flex flex-col sm:flex-row sm:items-center justify-between gap-3"
                      >
                        <div className="space-y-1">
                          <div className="flex items-center gap-2">
                            <span className="font-bold text-white text-sm">{sp.name}</span>
                            {sp.role && (
                              <span className="text-xs px-2 py-0.5 rounded bg-slate-800 text-slate-300">
                                {sp.role}
                              </span>
                            )}
                          </div>
                          {sp.notes && <p className="text-xs text-slate-400">{sp.notes}</p>}
                          <p className="text-[11px] text-slate-500">
                            切り出し元: {sp.source_audio || '-'} [{sp.source_timestamp || '-'}] · 更新:{' '}
                            {sp.updated_at ? new Date(sp.updated_at).toLocaleString('ja-JP') : '-'}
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
                            onClick={async () => {
                              await deleteSpeakerProfile(sp.name);
                              await refreshSpeakersAndHistory();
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
                          await refreshSpeakersAndHistory();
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

        {/* ==================================================================
            タブ4: ルール・用語辞書 & 設定
           ================================================================== */}
        {activeTab === 'settings' && (
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
            {/* 左カラム: ワンクリック初期設定 & Gemini API / Googleドライブ設定 */}
            <div className="lg:col-span-6 space-y-5">
              {/* ⚡ ワンクリック初期設定カード */}
              <section className="p-5 rounded-2xl bg-gradient-to-br from-indigo-950/70 to-slate-900 border border-indigo-500/40 space-y-3">
                <div className="flex items-center justify-between">
                  <h2 className="text-base font-bold text-indigo-300 flex items-center gap-2">
                    <Zap className="w-4 h-4 text-amber-400" />
                    ワンクリック初期設定（APIキー＋Googleドライブ一括登録）
                  </h2>
                  <label className="px-3 py-1 rounded-lg bg-indigo-600/30 hover:bg-indigo-600/50 text-indigo-200 text-xs font-medium cursor-pointer border border-indigo-500/40">
                    token.json ファイルを選択
                    <input
                      type="file"
                      accept=".json"
                      className="hidden"
                      onChange={handleImportTokenJsonFile}
                    />
                  </label>
                </div>
                <p className="text-xs text-slate-300">
                  初期設定コード（またはプロジェクト内の <code className="text-amber-300">token.json</code> の中身）を貼り付けて「一括適用」を押すと、ポップアップ画面なしでGoogleドライブとGemini APIへ自動接続されます。
                </p>
                <div className="flex gap-2">
                  <input
                    type="text"
                    value={quickSetupCode}
                    onChange={(e) => setQuickSetupCode(e.target.value)}
                    placeholder="初期設定コード または token.json の内容を貼り付け"
                    className="flex-1 px-3 py-2 rounded-xl bg-slate-950 border border-indigo-500/40 text-xs font-mono text-white"
                  />
                  <button
                    type="button"
                    disabled={!quickSetupCode.trim()}
                    onClick={() => handleApplyQuickSetupCode(quickSetupCode)}
                    className="px-4 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-500 disabled:opacity-40 text-xs font-bold text-white cursor-pointer shrink-0"
                  >
                    一括適用
                  </button>
                </div>
              </section>

              {/* Gemini API & モデル設定 */}
              <section className="p-5 rounded-2xl bg-slate-900 border border-slate-800 space-y-4">
                <h2 className="text-base font-bold text-white flex items-center gap-2">
                  <Key className="w-4 h-4 text-amber-400" />
                  Gemini API キー & Gemini 4 モデル設定
                </h2>

                <div>
                  <label className="block text-xs text-slate-400 mb-1">
                    Gemini API Key（ブラウザの localStorage に安全に保存されます）
                  </label>
                  <div className="flex gap-2">
                    <input
                      type={showApiKey ? 'text' : 'password'}
                      value={settings.apiKey}
                      onChange={(e) => setSettings((p) => ({ ...p, apiKey: e.target.value }))}
                      placeholder="AIza... または AQ...."
                      className="flex-1 px-3 py-2 rounded-xl bg-slate-950 border border-slate-700 text-sm font-mono text-white"
                    />
                    <button
                      type="button"
                      onClick={() => setShowApiKey((v) => !v)}
                      className="px-3 py-2 rounded-xl bg-slate-800 text-xs text-slate-300 cursor-pointer"
                    >
                      {showApiKey ? '隠す' : '表示'}
                    </button>
                    <button
                      type="button"
                      disabled={isTestingApi || !settings.apiKey}
                      onClick={handleTestApiKey}
                      className="px-3 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-xs font-semibold text-white cursor-pointer"
                    >
                      疎通テスト
                    </button>
                  </div>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <label className="block text-xs text-slate-400 mb-1">
                      音声文字起こし・話者分離モデル
                    </label>
                    <select
                      value={settings.transcribeModel}
                      onChange={(e) =>
                        setSettings((p) => ({ ...p, transcribeModel: e.target.value }))
                      }
                      className="w-full px-3 py-2 rounded-xl bg-slate-950 border border-slate-700 text-sm text-white"
                    >
                      {AVAILABLE_MODELS.map((m) => (
                        <option key={m.id} value={m.id}>
                          {m.label}
                        </option>
                      ))}
                    </select>
                  </div>

                  <div>
                    <label className="block text-xs text-slate-400 mb-1">
                      階層型要約・議事録構造化モデル
                    </label>
                    <select
                      value={settings.summaryModel}
                      onChange={(e) =>
                        setSettings((p) => ({ ...p, summaryModel: e.target.value }))
                      }
                      className="w-full px-3 py-2 rounded-xl bg-slate-950 border border-slate-700 text-sm text-white"
                    >
                      {AVAILABLE_MODELS.map((m) => (
                        <option key={m.id} value={m.id}>
                          {m.label}
                        </option>
                      ))}
                    </select>
                  </div>
                </div>

                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className="block text-xs text-slate-400 mb-1">
                      分割チャンク秒数（デフォルト: 1200秒 = 20分）
                    </label>
                    <input
                      type="number"
                      min={60}
                      max={3600}
                      value={settings.chunkDurationSec}
                      onChange={(e) =>
                        setSettings((p) => ({ ...p, chunkDurationSec: Number(e.target.value) }))
                      }
                      className="w-full px-3 py-2 rounded-xl bg-slate-950 border border-slate-700 text-sm text-white"
                    />
                  </div>
                  <div>
                    <label className="block text-xs text-slate-400 mb-1">
                      無音チャンクスキップ閾値 (KB)
                    </label>
                    <input
                      type="number"
                      min={1}
                      max={500}
                      value={settings.silenceThresholdKb}
                      onChange={(e) =>
                        setSettings((p) => ({ ...p, silenceThresholdKb: Number(e.target.value) }))
                      }
                      className="w-full px-3 py-2 rounded-xl bg-slate-950 border border-slate-700 text-sm text-white"
                    />
                  </div>
                </div>
              </section>

              {/* Googleドライブ API 連携設定 */}
              <section className="p-5 rounded-2xl bg-slate-900 border border-slate-800 space-y-4">
                <div className="flex items-center justify-between">
                  <h2 className="text-base font-bold text-white flex items-center gap-2">
                    <FolderOpen className="w-4 h-4 text-emerald-400" />
                    Googleドライブ連携設定
                  </h2>
                  <span
                    className={`text-xs px-2 py-0.5 rounded ${
                      isDriveConfigured
                        ? 'bg-emerald-500/20 text-emerald-300'
                        : 'bg-slate-800 text-slate-400'
                    }`}
                  >
                    {isDriveConfigured ? '自動更新トークン登録済' : '未登録'}
                  </span>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <label className="block text-xs text-slate-400 mb-1">
                      入力検索フォルダID (GDRIVE_INPUT_FOLDER_ID)
                    </label>
                    <input
                      type="text"
                      value={settings.gdriveInputFolderId}
                      onChange={(e) =>
                        setSettings((p) => ({ ...p, gdriveInputFolderId: e.target.value }))
                      }
                      placeholder="空欄時はマイドライブ全体"
                      className="w-full px-3 py-2 rounded-xl bg-slate-950 border border-slate-700 text-xs font-mono text-white"
                    />
                  </div>
                  <div>
                    <label className="block text-xs text-slate-400 mb-1">
                      議事録保存先フォルダID (GDRIVE_OUTPUT_FOLDER_ID)
                    </label>
                    <input
                      type="text"
                      value={settings.gdriveOutputFolderId}
                      onChange={(e) =>
                        setSettings((p) => ({ ...p, gdriveOutputFolderId: e.target.value }))
                      }
                      placeholder="空欄時はマイドライブ直下"
                      className="w-full px-3 py-2 rounded-xl bg-slate-950 border border-slate-700 text-xs font-mono text-white"
                    />
                  </div>
                </div>
              </section>
            </div>

            {/* 右カラム: 用語補正辞書 & 議事録テンプレート編集 */}
            <div className="lg:col-span-6 space-y-5">
              <section className="p-5 rounded-2xl bg-slate-900 border border-slate-800 space-y-4">
                <div className="flex items-center justify-between">
                  <h2 className="text-base font-bold text-white flex items-center gap-2">
                    <BookOpen className="w-4 h-4 text-indigo-400" />
                    専門用語・固有名詞の誤変換補正辞書
                  </h2>
                  <button
                    type="button"
                    onClick={() =>
                      setSettings((p) => ({ ...p, terminologyDict: DEFAULT_TERMINOLOGY_DICT }))
                    }
                    className="text-xs text-slate-400 hover:text-white cursor-pointer"
                  >
                    初期値に戻す
                  </button>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-12 gap-2">
                  <input
                    type="text"
                    value={newTermWrong}
                    onChange={(e) => setNewTermWrong(e.target.value)}
                    placeholder="誤変換例（例: ポック）"
                    className="sm:col-span-4 px-2.5 py-1.5 rounded-lg bg-slate-950 border border-slate-700 text-xs text-white"
                  />
                  <input
                    type="text"
                    value={newTermCorrect}
                    onChange={(e) => setNewTermCorrect(e.target.value)}
                    placeholder="正しい表記（例: PoC）"
                    className="sm:col-span-3 px-2.5 py-1.5 rounded-lg bg-slate-950 border border-slate-700 text-xs text-white"
                  />
                  <input
                    type="text"
                    value={newTermNote}
                    onChange={(e) => setNewTermNote(e.target.value)}
                    placeholder="備考・文脈"
                    className="sm:col-span-3 px-2.5 py-1.5 rounded-lg bg-slate-950 border border-slate-700 text-xs text-white"
                  />
                  <button
                    type="button"
                    onClick={() => {
                      if (!newTermWrong.trim() || !newTermCorrect.trim()) return;
                      setSettings((p) => ({
                        ...p,
                        terminologyDict: [
                          ...p.terminologyDict,
                          {
                            wrong: newTermWrong.trim(),
                            correct: newTermCorrect.trim(),
                            note: newTermNote.trim(),
                          },
                        ],
                      }));
                      setNewTermWrong('');
                      setNewTermCorrect('');
                      setNewTermNote('');
                    }}
                    className="sm:col-span-2 px-3 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-semibold cursor-pointer"
                  >
                    追加
                  </button>
                </div>

                <div className="max-h-52 overflow-y-auto divide-y divide-slate-800 rounded-xl border border-slate-800 bg-slate-950 text-xs">
                  {settings.terminologyDict.map((d, idx) => (
                    <div key={idx} className="p-2.5 flex items-center justify-between gap-2">
                      <div>
                        <span className="text-rose-300">{d.wrong}</span>
                        <span className="mx-2 text-slate-500">→</span>
                        <strong className="text-emerald-300">{d.correct}</strong>
                        {d.note && <span className="ml-2 text-slate-500">({d.note})</span>}
                      </div>
                      <button
                        type="button"
                        onClick={() =>
                          setSettings((p) => ({
                            ...p,
                            terminologyDict: p.terminologyDict.filter((_, i) => i !== idx),
                          }))
                        }
                        className="text-slate-500 hover:text-rose-400 cursor-pointer"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  ))}
                </div>
              </section>

              <section className="p-5 rounded-2xl bg-slate-900 border border-slate-800 space-y-3">
                <div className="flex items-center justify-between">
                  <h2 className="text-base font-bold text-white flex items-center gap-2">
                    <FileText className="w-4 h-4 text-indigo-400" />
                    議事録出力テンプレート (minutes_template.md)
                  </h2>
                  <button
                    type="button"
                    onClick={() =>
                      setSettings((p) => ({ ...p, minutesTemplate: DEFAULT_MINUTES_TEMPLATE }))
                    }
                    className="text-xs text-slate-400 hover:text-white cursor-pointer"
                  >
                    初期テンプレートに戻す
                  </button>
                </div>
                <textarea
                  value={settings.minutesTemplate}
                  onChange={(e) =>
                    setSettings((p) => ({ ...p, minutesTemplate: e.target.value }))
                  }
                  rows={10}
                  className="w-full p-3 rounded-xl bg-slate-950 border border-slate-800 text-xs font-mono text-slate-200 focus:outline-none focus:border-indigo-500"
                />
              </section>
            </div>
          </div>
        )}
      </main>
    </div>
  );
}
