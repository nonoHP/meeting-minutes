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
      onProgress('Web Audio API で音声波形をデコード＆16kHzモノラル化しています...');
      const arrayBuffer = await audioBlob.arrayBuffer();
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      const audioCtx = new AudioCtx({ sampleRate: 16000 });
      const decodedBuffer = await audioCtx.decodeAudioData(arrayBuffer);
      await audioCtx.close().catch(() => {});

      const totalDuration = decodedBuffer.duration;
      const totalChunks = Math.max(1, Math.ceil(totalDuration / chunkDurationSec));
      const chunks = [];

      // 20分チャンク時にファイルサイズを軽量（約19MB〜38MB以下）に抑えるため 12kHz または 16kHz を選択
      const targetRate = chunkDurationSec >= 1200 ? 12000 : 16000;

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
