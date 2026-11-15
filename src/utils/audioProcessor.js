/**
 * src/utils/audioProcessor.js
 * ブラウザ内 Web Audio API を用いた長時間音声処理＆12秒声紋切り出しエンジン
 *
 * 主な機能:
 * 1. HH:MM:SS タイムスタンプ変換・パース
 * 2. 最大6時間音声の20分（1200秒）チャンク分割（モノラル・16kHz軽量WAV変換、または大容量ストリーム時のバイナリスライス対応）
 * 3. 無音チャンク判定（RMS音量＆ファイルサイズ閾値によるAIハルシネーション防止スキップ）
 * 4. 指定時刻（HH:MM:SS）から12秒間の声紋サンプルをモノラル・16kHz WAVとして切り出し（Base64 & Blob生成）
 */

export function formatHms(totalSeconds) {
  const sec = Math.max(0, Math.floor(Number(totalSeconds) || 0));
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

export function parseTimestampToSeconds(tsStr) {
  if (typeof tsStr === 'number') return Math.max(0, tsStr);
  const cleaned = String(tsStr || '')
    .trim()
    .replace(/^[\[(]+|[\])]+$/g, '');
  if (!cleaned) return 0;

  // HH:MM:SS
  const hmsMatch = cleaned.match(/^(\d{1,2}):(\d{1,2}):(\d{1,2}(?:\.\d+)?)$/);
  if (hmsMatch) {
    return Number(hmsMatch[1]) * 3600 + Number(hmsMatch[2]) * 60 + Number(hmsMatch[3]);
  }
  // MM:SS
  const msMatch = cleaned.match(/^(\d{1,3}):(\d{1,2}(?:\.\d+)?)$/);
  if (msMatch) {
    return Number(msMatch[1]) * 60 + Number(msMatch[2]);
  }
  // 秒数のみ
  const secMatch = cleaned.match(/^(\d+(?:\.\d+)?)$/);
  if (secMatch) {
    return Number(secMatch[1]);
  }
  throw new Error(`時刻の形式が正しくありません: "${tsStr}"（例: 00:12:34 または 12:34）`);
}

/**
 * HTML5 Audio 要素を使って音声ファイルの総再生時間（秒）を取得する
 */
export function getAudioDurationFromBlob(blob) {
  return new Promise((resolve) => {
    const url = URL.createObjectURL(blob);
    const audio = new Audio();
    audio.preload = 'metadata';
    const cleanup = () => URL.revokeObjectURL(url);

    audio.onloadedmetadata = () => {
      const d = audio.duration;
      cleanup();
      resolve(Number.isFinite(d) && d > 0 ? d : 0);
    };
    audio.onerror = () => {
      cleanup();
      resolve(0);
    };
    audio.src = url;
  });
}

/**
 * Float32Array (PCM) を 16-bit モノラル WAV Blob にエンコードする
 */
export function encodeMonoPcmToWavBlob(samples, sampleRate = 16000) {
  const numSamples = samples.length;
  const buffer = new ArrayBuffer(44 + numSamples * 2);
  const view = new DataView(buffer);

  const writeString = (offset, str) => {
    for (let i = 0; i < str.length; i++) {
      view.setUint8(offset + i, str.charCodeAt(i));
    }
  };

  writeString(0, 'RIFF');
  view.setUint32(4, 36 + numSamples * 2, true);
  writeString(8, 'WAVE');
  writeString(12, 'fmt ');
  view.setUint32(16, 16, true); // PCM chunk size
  view.setUint16(20, 1, true); // PCM format = 1
  view.setUint16(22, 1, true); // Mono = 1 channel
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true); // byte rate (sampleRate * 1ch * 2bytes)
  view.setUint16(32, 2, true); // block align
  view.setUint16(34, 16, true); // bits per sample = 16
  writeString(36, 'data');
  view.setUint32(40, numSamples * 2, true);

  let offset = 44;
  for (let i = 0; i < numSamples; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(offset, s < 0 ? s * 0x8000 : s * 0x7fff, true);
    offset += 2;
  }

  return new Blob([buffer], { type: 'audio/wav' });
}

/**
 * Blob を Base64 文字列に変換する
 */
export function blobToBase64(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onloadend = () => {
      const dataUrl = String(reader.result || '');
      const commaIdx = dataUrl.indexOf(',');
      resolve(commaIdx >= 0 ? dataUrl.slice(commaIdx + 1) : dataUrl);
    };
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}

/**
 * AudioBuffer の指定区間 [startSec, endSec] を 16kHz（または targetSampleRate）モノラルにリサンプリングし、
 * WAV Blob と RMS（平均音量エネルギー）を返す
 */
export async function renderAudioBufferSliceToMonoWav(
  audioBuffer,
  startSec,
  endSec,
  targetSampleRate = 16000
) {
  const safeStart = Math.max(0, Math.min(startSec, audioBuffer.duration));
  const safeEnd = Math.max(safeStart + 0.1, Math.min(endSec, audioBuffer.duration));
  const sliceDuration = safeEnd - safeStart;
  const frameCount = Math.max(1, Math.ceil(sliceDuration * targetSampleRate));

  const offlineCtx = new OfflineAudioContext(1, frameCount, targetSampleRate);
  const source = offlineCtx.createBufferSource();
  source.buffer = audioBuffer;
  source.connect(offlineCtx.destination);
  source.start(0, safeStart, sliceDuration);

  const renderedBuffer = await offlineCtx.startRendering();
  const channelData = renderedBuffer.getChannelData(0);

  // 無音判定用のRMS計算
  let sumSq = 0;
  const step = Math.max(1, Math.floor(channelData.length / 50000));
  let count = 0;
  for (let i = 0; i < channelData.length; i += step) {
    sumSq += channelData[i] * channelData[i];
    count++;
  }
  const rms = count > 0 ? Math.sqrt(sumSq / count) : 0;

  const wavBlob = encodeMonoPcmToWavBlob(channelData, targetSampleRate);
  return { wavBlob, rms, durationSec: sliceDuration };
}

/**
 * 音声ファイルを20分（chunkDurationSec）ごとのチャンクに分割する。
 * - 通常サイズ（約180MB以下）の音声は Web Audio API でデコードし、16kHzモノラルWAV（または8kHzモノラルWAV）に変換＆無音RMS判定を行う。
 * - 超巨大ファイルでブラウザのAudioBufferデコード上限を超える場合は、バイトストリーム分割へ自動フォールバックし、6時間音声でもメモリクラッシュせず処理可能にする。
 */
export async function splitAudioFileIntoChunks(
  audioBlob,
  chunkDurationSec = 1200,
  silenceThresholdKb = 50,
  onProgress = () => {}
) {
  onProgress('音声ファイルのメタデータと長さを解析中...');
  const metadataDuration = await getAudioDurationFromBlob(audioBlob);

  // Web Audio API でデコードを試みる（上限目安: 200MB未満）
  if (audioBlob.size < 200 * 1024 * 1024) {
    try {
      onProgress('Web Audio API で音声波形をデコード＆軽量モノラル化しています...');
      const arrayBuffer = await audioBlob.arrayBuffer();
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      const targetRate = chunkDurationSec >= 1200 || metadataDuration > 3600 ? 12000 : 16000;
      const audioCtx = new AudioCtx({ sampleRate: targetRate });
      const decodedBuffer = await audioCtx.decodeAudioData(arrayBuffer);
      await audioCtx.close().catch(() => {});

      const totalDuration = decodedBuffer.duration;
      const totalChunks = Math.max(1, Math.ceil(totalDuration / chunkDurationSec));
      const chunks = [];

      for (let idx = 0; idx < totalChunks; idx++) {
        const startSec = idx * chunkDurationSec;
        const endSec = Math.min(totalDuration, (idx + 1) * chunkDurationSec);
        onProgress(
          `音声チャンクを生成中 [${idx + 1}/${totalChunks}] (${formatHms(startSec)} 〜 ${formatHms(endSec)})...`
        );

        const { wavBlob, rms } = await renderAudioBufferSliceToMonoWav(
          decodedBuffer,
          startSec,
          endSec,
          targetRate
        );

        // 無音スキップ判定: ファイルサイズが閾値未満、またはRMS音量が極小（< 0.0012）の場合
        const isSilent = wavBlob.size < silenceThresholdKb * 1024 || rms < 0.0012;

        chunks.push({
          index: idx,
          startSec,
          endSec,
          blob: wavBlob,
          mimeType: 'audio/wav',
          sizeKb: wavBlob.size / 1024,
          rms,
          isSilent,
        });
      }

      return { totalDuration, chunks };
    } catch (decodeErr) {
      console.warn('Web Audio 一括デコードからストリーム分割モードへ切り替えます:', decodeErr);
    }
  }

  // フォールバック: 超長時間・大容量音声向けのバイナリストリーム分割モード
  const estimatedDuration =
    metadataDuration > 0 ? metadataDuration : Math.max(60, Math.round(audioBlob.size / 16000));
  const totalChunks = Math.max(1, Math.ceil(estimatedDuration / chunkDurationSec));
  const bytesPerChunk = Math.ceil(audioBlob.size / totalChunks);
  const chunks = [];

  for (let idx = 0; idx < totalChunks; idx++) {
    const startSec = idx * chunkDurationSec;
    const endSec = Math.min(estimatedDuration, (idx + 1) * chunkDurationSec);
    const startByte = idx * bytesPerChunk;
    const endByte = Math.min(audioBlob.size, (idx + 1) * bytesPerChunk);
    const sliceBlob = audioBlob.slice(startByte, endByte, audioBlob.type || 'audio/mp3');
    const isSilent = sliceBlob.size < silenceThresholdKb * 1024;

    chunks.push({
      index: idx,
      startSec,
      endSec,
      blob: sliceBlob,
      mimeType: audioBlob.type || 'audio/mp3',
      sizeKb: sliceBlob.size / 1024,
      rms: isSilent ? 0 : 0.05,
      isSilent,
    });
  }

  return { totalDuration: estimatedDuration, chunks };
}

/**
 * 指定された開始時刻（HH:MM:SS または秒数）から 12秒間（durationSec）の声紋サンプルを
 * モノラル・16kHz WAV として切り出し、Base64文字列とBlobを返す。
 */
export async function extractVoiceSample12Sec(
  audioBlob,
  startTimestampOrSec,
  durationSec = 12
) {
  const startSec = parseTimestampToSeconds(startTimestampOrSec);
  const totalDuration = await getAudioDurationFromBlob(audioBlob);

  if (totalDuration > 0 && startSec >= totalDuration) {
    throw new Error(
      `指定された開始時刻 (${formatHms(startSec)}) が音声の長さ (${formatHms(totalDuration)}) を超えています。`
    );
  }

  // 大容量ファイルでも指定時刻周辺だけをスライスして高速デコードできるよう工夫
  let targetBlob = audioBlob;
  let relativeStartSec = startSec;

  if (audioBlob.size > 80 * 1024 * 1024 && totalDuration > 0) {
    const bytesPerSec = audioBlob.size / totalDuration;
    const marginSec = 30;
    const sliceStartSec = Math.max(0, startSec - marginSec);
    const sliceEndSec = Math.min(totalDuration, startSec + durationSec + marginSec);
    const startByte = Math.floor(sliceStartSec * bytesPerSec);
    const endByte = Math.min(audioBlob.size, Math.ceil(sliceEndSec * bytesPerSec));
    targetBlob = audioBlob.slice(startByte, endByte, audioBlob.type || 'audio/mp3');
    relativeStartSec = startSec - sliceStartSec;
  }

  const arrayBuffer = await targetBlob.arrayBuffer();
  const AudioCtx = window.AudioContext || window.webkitAudioContext;
  const audioCtx = new AudioCtx({ sampleRate: 16000 });
  const decodedBuffer = await audioCtx.decodeAudioData(arrayBuffer);
  await audioCtx.close().catch(() => {});

  const { wavBlob } = await renderAudioBufferSliceToMonoWav(
    decodedBuffer,
    relativeStartSec,
    relativeStartSec + durationSec,
    16000
  );

  const audioBase64 = await blobToBase64(wavBlob);
  return {
    wavBlob,
    audioBase64,
    mimeType: 'audio/wav',
    startHms: formatHms(startSec),
    durationSec,
    sizeKb: wavBlob.size / 1024,
  };
}

// FFmpeg シングルトンインスタンス（初回2分割時にオンデマンドロード）
let cachedFfmpegInstance = null;
let cachedFfmpegLoadPromise = null;

async function getLoadedFfmpeg(onProgress = () => {}) {
  if (cachedFfmpegInstance && cachedFfmpegInstance.loaded) {
    return cachedFfmpegInstance;
  }
  if (cachedFfmpegLoadPromise) {
    return cachedFfmpegLoadPromise;
  }

  cachedFfmpegLoadPromise = (async () => {
    const [{ FFmpeg }, { toBlobURL }] = await Promise.all([
      import('@ffmpeg/ffmpeg'),
      import('@ffmpeg/util'),
    ]);

    const ffmpeg = new FFmpeg();
    const cdnBases = [
      'https://cdn.jsdelivr.net/npm/@ffmpeg/core@0.12.10/dist/esm',
      'https://unpkg.com/@ffmpeg/core@0.12.10/dist/esm',
    ];

    let lastErr = null;
    for (const baseURL of cdnBases) {
      try {
        onProgress('音声分割エンジン (FFmpeg WASM) を読み込み中...');
        const [coreURL, wasmURL] = await Promise.all([
          toBlobURL(`${baseURL}/ffmpeg-core.js`, 'text/javascript'),
          toBlobURL(`${baseURL}/ffmpeg-core.wasm`, 'application/wasm'),
        ]);
        await ffmpeg.load({ coreURL, wasmURL });
        cachedFfmpegInstance = ffmpeg;
        return ffmpeg;
      } catch (err) {
        lastErr = err;
        console.warn(`FFmpeg CDN (${baseURL}) からのロードに失敗:`, err);
      }
    }

    throw lastErr || new Error('FFmpeg WASM の読み込みに失敗しました。');
  })();

  try {
    return await cachedFfmpegLoadPromise;
  } catch (err) {
    cachedFfmpegLoadPromise = null;
    throw err;
  }
}

function parseAudioNameParts(fileName, mimeType) {
  const raw = String(fileName || 'audio.m4a');
  const dotIdx = raw.lastIndexOf('.');
  let baseName = dotIdx > 0 ? raw.slice(0, dotIdx) : raw;
  let ext = dotIdx > 0 ? raw.slice(dotIdx).toLowerCase() : '';

  const supportedExts = ['.m4a', '.mp3', '.wav', '.aac', '.ogg', '.opus', '.flac', '.webm', '.mp4'];
  if (!supportedExts.includes(ext)) {
    const mime = String(mimeType || '').toLowerCase();
    if (mime.includes('mpeg') || mime.includes('mp3')) ext = '.mp3';
    else if (mime.includes('wav')) ext = '.wav';
    else if (mime.includes('ogg')) ext = '.ogg';
    else if (mime.includes('webm')) ext = '.webm';
    else if (mime.includes('aac')) ext = '.aac';
    else ext = '.m4a';
  }

  const mimeMap = {
    '.m4a': 'audio/mp4',
    '.mp4': 'audio/mp4',
    '.mp3': 'audio/mpeg',
    '.wav': 'audio/wav',
    '.aac': 'audio/aac',
    '.ogg': 'audio/ogg',
    '.opus': 'audio/opus',
    '.flac': 'audio/flac',
    '.webm': 'audio/webm',
  };

  return {
    baseName,
    ext,
    outMime: mimeType || mimeMap[ext] || 'application/octet-stream',
  };
}

function parseDurationFromFfmpegLogs(logs) {
  for (const line of logs) {
    const m = String(line).match(/Duration:\s*(\d{2}):(\d{2}):(\d{2}(?:\.\d+)?)/);
    if (m) {
      return Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]);
    }
  }
  return 0;
}

/**
 * アップロード済み音声ファイルを前半・後半の2ファイルに分割する。
 * 1. FFmpeg WASM (-c:a copy) により元形式のまま高速・無劣化で2分割（WORKERFSで大容量対応）
 * 2. コピー分割非対応形式時は FFmpeg による WAV 変換分割、または Web Audio API によるモノラル WAV 2分割へフォールバック
 */
export async function splitAudioIntoTwoFiles(
  audioFile,
  { splitAtSec = null, onProgress = () => {} } = {}
) {
  if (!audioFile) {
    throw new Error('音声ファイルが選択されていません。');
  }

  onProgress('音声ファイルの長さを確認しています...');
  let totalDuration = await getAudioDurationFromBlob(audioFile);
  const { baseName, ext, outMime } = parseAudioNameParts(audioFile.name, audioFile.type);

  // 1. FFmpeg WASM による高速・無劣化 2分割を試行
  try {
    const ffmpeg = await getLoadedFfmpeg(onProgress);
    const logs = [];
    const logHandler = ({ message }) => {
      logs.push(message);
    };
    ffmpeg.on('log', logHandler);

    const mountDir = '/split_in';
    const safeInputName = `input${ext}`;
    let inputPath = '';
    let mounted = false;
    let writtenPath = '';

    try {
      // 大容量音声でもメモリコピーなしで読める WORKERFS マウントを優先試行
      try {
        try {
          await ffmpeg.createDir(mountDir);
        } catch {
          // 既にディレクトリが存在する場合は無視
        }
        const mountFile = new File([audioFile], safeInputName, {
          type: audioFile.type || outMime,
        });
        const didMount = await ffmpeg.mount('WORKERFS', { files: [mountFile] }, mountDir);
        if (!didMount) {
          throw new Error('WORKERFS が利用できないため writeFile へ切り替えます');
        }
        mounted = true;
        inputPath = `${mountDir}/${safeInputName}`;
      } catch (mountErr) {
        console.warn('WORKERFS マウントから writeFile へフォールバックします:', mountErr);
        onProgress('音声データを処理領域へ読み込んでいます...');
        const bytes = new Uint8Array(await audioFile.arrayBuffer());
        writtenPath = `/${safeInputName}`;
        await ffmpeg.writeFile(writtenPath, bytes);
        inputPath = writtenPath;
      }

      // メタデータから総時間が取れていない場合は FFmpeg で長さを解析
      if (!totalDuration || totalDuration <= 0) {
        onProgress('FFmpeg で音声の長さを解析しています...');
        logs.length = 0;
        await ffmpeg.exec(['-i', inputPath]);
        totalDuration = parseDurationFromFfmpegLogs(logs);
      }

      if (!totalDuration || totalDuration < 2) {
        throw new Error('音声ファイルの長さが短すぎるか、再生時間を解析できませんでした（2秒以上が必要です）。');
      }

      const rawSplitSec =
        splitAtSec !== null && splitAtSec !== undefined ? Number(splitAtSec) : totalDuration / 2;
      const clampedSplitSec = Math.max(0.5, Math.min(totalDuration - 0.5, rawSplitSec));
      const splitSecStr = clampedSplitSec.toFixed(3);

      const tempOut1 = `/out_part1${ext}`;
      const tempOut2 = `/out_part2${ext}`;

      onProgress(`前半 (00:00:00 〜 ${formatHms(clampedSplitSec)}) を無劣化切り出し中...`);
      const exit1 = await ffmpeg.exec([
        '-i',
        inputPath,
        '-t',
        splitSecStr,
        '-vn',
        '-c:a',
        'copy',
        '-avoid_negative_ts',
        'make_zero',
        tempOut1,
      ]);

      onProgress(
        `後半 (${formatHms(clampedSplitSec)} 〜 ${formatHms(totalDuration)}) を無劣化切り出し中...`
      );
      const exit2 = await ffmpeg.exec([
        '-ss',
        splitSecStr,
        '-i',
        inputPath,
        '-vn',
        '-c:a',
        'copy',
        '-avoid_negative_ts',
        'make_zero',
        tempOut2,
      ]);

      let data1 = exit1 === 0 ? await ffmpeg.readFile(tempOut1).catch(() => null) : null;
      let data2 = exit2 === 0 ? await ffmpeg.readFile(tempOut2).catch(() => null) : null;

      await ffmpeg.deleteFile(tempOut1).catch(() => {});
      await ffmpeg.deleteFile(tempOut2).catch(() => {});

      if (data1 && data1.byteLength > 0 && data2 && data2.byteLength > 0) {
        const blob1 = new Blob([data1], { type: outMime });
        const blob2 = new Blob([data2], { type: outMime });
        const dur1 = (await getAudioDurationFromBlob(blob1)) || clampedSplitSec;
        const dur2 = (await getAudioDurationFromBlob(blob2)) || Math.max(0, totalDuration - clampedSplitSec);

        return {
          part1: {
            blob: blob1,
            fileName: `${baseName}_part1${ext}`,
            durationSec: dur1,
            sizeBytes: blob1.size,
          },
          part2: {
            blob: blob2,
            fileName: `${baseName}_part2${ext}`,
            durationSec: dur2,
            sizeBytes: blob2.size,
          },
          splitSec: clampedSplitSec,
          totalDuration,
          method: 'ffmpeg-copy',
        };
      }

      // ストリームコピー不可形式だった場合は FFmpeg で WAV 出力にフォールバック
      onProgress('無劣化コピー非対応形式のため、WAV 形式での2分割へ切り替えています...');
      const wavOut1 = '/out_part1.wav';
      const wavOut2 = '/out_part2.wav';
      const wExit1 = await ffmpeg.exec([
        '-i',
        inputPath,
        '-t',
        splitSecStr,
        '-vn',
        '-acodec',
        'pcm_s16le',
        '-ac',
        '1',
        '-ar',
        '16000',
        wavOut1,
      ]);
      const wExit2 = await ffmpeg.exec([
        '-ss',
        splitSecStr,
        '-i',
        inputPath,
        '-vn',
        '-acodec',
        'pcm_s16le',
        '-ac',
        '1',
        '-ar',
        '16000',
        wavOut2,
      ]);

      data1 = wExit1 === 0 ? await ffmpeg.readFile(wavOut1).catch(() => null) : null;
      data2 = wExit2 === 0 ? await ffmpeg.readFile(wavOut2).catch(() => null) : null;
      await ffmpeg.deleteFile(wavOut1).catch(() => {});
      await ffmpeg.deleteFile(wavOut2).catch(() => {});

      if (data1 && data1.byteLength > 0 && data2 && data2.byteLength > 0) {
        const blob1 = new Blob([data1], { type: 'audio/wav' });
        const blob2 = new Blob([data2], { type: 'audio/wav' });
        return {
          part1: {
            blob: blob1,
            fileName: `${baseName}_part1.wav`,
            durationSec: clampedSplitSec,
            sizeBytes: blob1.size,
          },
          part2: {
            blob: blob2,
            fileName: `${baseName}_part2.wav`,
            durationSec: Math.max(0, totalDuration - clampedSplitSec),
            sizeBytes: blob2.size,
          },
          splitSec: clampedSplitSec,
          totalDuration,
          method: 'ffmpeg-wav',
        };
      }
    } finally {
      ffmpeg.off('log', logHandler);
      if (mounted) {
        await ffmpeg.unmount(mountDir).catch(() => {});
      }
      if (writtenPath) {
        await ffmpeg.deleteFile(writtenPath).catch(() => {});
      }
    }
  } catch (ffmpegErr) {
    console.warn('FFmpeg による2分割から Web Audio フォールバックへ切り替えます:', ffmpegErr);
  }

  // 2. フォールバック: Web Audio API による WAV 2分割（200MB未満）
  if (audioFile.size < 200 * 1024 * 1024) {
    onProgress('Web Audio API で音声波形を解析し、WAV形式で2分割しています...');
    const arrayBuffer = await audioFile.arrayBuffer();
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    const targetRate = totalDuration > 3600 ? 12000 : 16000;
    const audioCtx = new AudioCtx({ sampleRate: targetRate });
    const decodedBuffer = await audioCtx.decodeAudioData(arrayBuffer);
    await audioCtx.close().catch(() => {});

    const actualDuration = decodedBuffer.duration || totalDuration;
    const rawSplitSec =
      splitAtSec !== null && splitAtSec !== undefined ? Number(splitAtSec) : actualDuration / 2;
    const clampedSplitSec = Math.max(0.5, Math.min(actualDuration - 0.5, rawSplitSec));

    onProgress('前半を WAV 生成中...');
    const slice1 = await renderAudioBufferSliceToMonoWav(
      decodedBuffer,
      0,
      clampedSplitSec,
      targetRate
    );
    onProgress('後半を WAV 生成中...');
    const slice2 = await renderAudioBufferSliceToMonoWav(
      decodedBuffer,
      clampedSplitSec,
      actualDuration,
      targetRate
    );

    return {
      part1: {
        blob: slice1.wavBlob,
        fileName: `${baseName}_part1.wav`,
        durationSec: clampedSplitSec,
        sizeBytes: slice1.wavBlob.size,
      },
      part2: {
        blob: slice2.wavBlob,
        fileName: `${baseName}_part2.wav`,
        durationSec: Math.max(0, actualDuration - clampedSplitSec),
        sizeBytes: slice2.wavBlob.size,
      },
      splitSec: clampedSplitSec,
      totalDuration: actualDuration,
      method: 'webaudio-wav',
    };
  }

  // 3. 最終フォールバック（MP3等の大容量バイナリ分割）
  if (ext === '.mp3') {
    onProgress('大容量 MP3 ファイルをバイナリ分割しています...');
    const ratio =
      splitAtSec !== null && splitAtSec !== undefined && totalDuration > 0
        ? Math.max(0.05, Math.min(0.95, Number(splitAtSec) / totalDuration))
        : 0.5;
    const midByte = Math.floor(audioFile.size * ratio);
    const blob1 = audioFile.slice(0, midByte, outMime);
    const blob2 = audioFile.slice(midByte, audioFile.size, outMime);
    const splitSecEst = totalDuration > 0 ? totalDuration * ratio : 0;
    return {
      part1: {
        blob: blob1,
        fileName: `${baseName}_part1${ext}`,
        durationSec: splitSecEst,
        sizeBytes: blob1.size,
      },
      part2: {
        blob: blob2,
        fileName: `${baseName}_part2${ext}`,
        durationSec: totalDuration > 0 ? Math.max(0, totalDuration - splitSecEst) : 0,
        sizeBytes: blob2.size,
      },
      splitSec: splitSecEst,
      totalDuration,
      method: 'binary-mp3',
    };
  }

  throw new Error('音声ファイルの2分割に失敗しました。別の形式またはネットワーク環境をお試しください。');
}
