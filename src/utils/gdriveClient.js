/**
 * src/utils/gdriveClient.js
 * ブラウザから直接 Google Drive API v3 を操作するクライアントモジュール
 *
 * 主な機能:
 * 1. token.json (refresh_token + client_secret) によるポップアップ不要のバックグラウンド自動トークン更新（サイレントリフレッシュ）
 * 2. Webアプリケーション用クライアントID設定時の Google Identity Services (GIS) ポップアップ認証フォールバック
 * 3. ドライブURL / ファイルID / ファイル名（部分一致＋フォルダID絞り込み）からの自動判定＆音声ダウンロード
 * 4. 完成した議事録 (.md) の Googleドライブへの自動保存（既存同名ファイルの上書き更新対応）
 */

const GDRIVE_SCOPE = 'https://www.googleapis.com/auth/drive';
const GOOGLE_TOKEN_ENDPOINT = 'https://oauth2.googleapis.com/token';

/**
 * リフレッシュトークンを使ってポップアップなしで新しいアクセストークンを取得する
 */
export async function refreshDriveAccessToken({
  clientId,
  clientSecret,
  refreshToken,
}) {
  if (!clientId || !clientSecret || !refreshToken) {
    throw new Error('リフレッシュトークンまたはクライアントシークレットが未設定です。');
  }

  const body = new URLSearchParams({
    client_id: clientId.trim(),
    client_secret: clientSecret.trim(),
    refresh_token: refreshToken.trim(),
    grant_type: 'refresh_token',
  });

  const resp = await fetch(GOOGLE_TOKEN_ENDPOINT, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: body.toString(),
  });

  if (!resp.ok) {
    const errText = await resp.text();
    throw new Error(`トークン自動更新エラー (${resp.status}): ${errText}`);
  }

  const data = await resp.json();
  const expiresInSec = Number(data.expires_in) || 3500;
  return {
    accessToken: data.access_token,
    expiryTimestamp: Date.now() + (expiresInSec - 60) * 1000,
  };
}

/**
 * 設定情報から有効な Google Drive アクセストークンを取得する。
 * 1. 有効期限内のキャッシュトークンがあればそれを使用
 * 2. refresh_token が設定されていればバックグラウンドで自動更新（ポップアップなし）
 * 3. それ以外は GIS ポップアップ認証を試行
 */
export async function ensureValidDriveAccessToken(
  settings,
  onTokenUpdated = () => {},
  forceRefresh = false
) {
  // 1. 有効期限内のアクセストークンがあり、強制更新でなければそのまま返す
  if (
    !forceRefresh &&
    settings.gdriveAccessToken &&
    settings.gdriveTokenExpiry &&
    Date.now() < settings.gdriveTokenExpiry
  ) {
    return settings.gdriveAccessToken;
  }

  // 2. リフレッシュトークンがあればサイレント更新（デスクトップアプリ用OAuthでもCORSで完全動作）
  if (
    settings.gdriveRefreshToken &&
    settings.gdriveClientId &&
    settings.gdriveClientSecret
  ) {
    const { accessToken, expiryTimestamp } = await refreshDriveAccessToken({
      clientId: settings.gdriveClientId,
      clientSecret: settings.gdriveClientSecret,
      refreshToken: settings.gdriveRefreshToken,
    });
    onTokenUpdated({
      gdriveAccessToken: accessToken,
      gdriveTokenExpiry: expiryTimestamp,
    });
    return accessToken;
  }

  // 3. 既に手動のアクセストークンが入っている場合
  if (!forceRefresh && settings.gdriveAccessToken) {
    return settings.gdriveAccessToken;
  }

  throw new Error(
    'NEED_QUICK_SETUP: Googleドライブの認証情報（token.json またはワンクリック初期設定コード）が未登録です。「ルール・用語辞書 & 設定」タブの「ワンクリック初期設定」欄にコードを貼り付けるか、token.json を読み込んでください。'
  );
}

/**
 * Google Identity Services (GIS) を用いてポップアップで Google Drive アクセストークンを取得する（Web用クライアントID向け）
 */
export function authenticateGoogleDrivePopup(clientId) {
  return new Promise((resolve, reject) => {
    if (!clientId || !clientId.trim()) {
      reject(new Error('Google OAuth クライアントID が設定されていません。'));
      return;
    }
    if (!window.google || !window.google.accounts || !window.google.accounts.oauth2) {
      reject(
        new Error(
          'Google Identity Services スクリプトがまだ読み込まれていません。ページを再読み込みしてお試しください。'
        )
      );
      return;
    }

    const tokenClient = window.google.accounts.oauth2.initTokenClient({
      client_id: clientId.trim(),
      scope: GDRIVE_SCOPE,
      callback: (response) => {
        if (response.error) {
          reject(new Error(`Google認証エラー: ${response.error_description || response.error}`));
          return;
        }
        resolve({
          accessToken: response.access_token,
          expiryTimestamp: Date.now() + 3400 * 1000,
        });
      },
    });

    tokenClient.requestAccessToken({ prompt: 'consent' });
  });
}

/**
 * GoogleドライブURLからファイルIDを抽出する
 */
export function extractFileIdFromDriveUrl(inputStr) {
  const s = String(inputStr || '').trim();
  if (!s.includes('drive.google.com') && !s.includes('docs.google.com')) {
    return null;
  }
  const m1 = s.match(/\/(?:file\/)?d\/([a-zA-Z0-9_-]{15,})/);
  if (m1) return m1[1];

  const m2 = s.match(/[?&]id=([a-zA-Z0-9_-]{15,})/);
  if (m2) return m2[1];

  return null;
}

/**
 * 文字列がGoogleドライブのファイルID形式か判定する
 */
export function looksLikeDriveFileId(candidate) {
  const s = String(candidate || '').trim();
  const audioExts = ['.mp3', '.wav', '.m4a', '.aac', '.ogg', '.flac', '.mp4', '.webm', '.wma'];
  if (audioExts.some((ext) => s.toLowerCase().endsWith(ext))) {
    return false;
  }
  return /^[a-zA-Z0-9_-]{20,}$/.test(s);
}

/**
 * ファイルIDを指定してメタデータと音声バイナリをダウンロードする
 */
async function downloadDriveFileById(fileId, accessToken, onProgress = () => {}) {
  const headers = { Authorization: `Bearer ${accessToken}` };

  // 1. メタデータ取得
  onProgress(`Googleドライブ上のファイル情報を確認中 (ID: ${fileId})...`);
  const metaUrl = `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(
    fileId
  )}?fields=id,name,size,mimeType,modifiedTime&supportsAllDrives=true`;
  const metaResp = await fetch(metaUrl, { headers });
  if (!metaResp.ok) {
    const errText = await metaResp.text();
    throw new Error(`Googleドライブのファイル情報取得に失敗しました (${metaResp.status}): ${errText}`);
  }
  const meta = await metaResp.json();

  // 2. メディア本体ダウンロード
  const sizeMb = meta.size ? (Number(meta.size) / (1024 * 1024)).toFixed(2) : '?';
  onProgress(`Googleドライブから音声をダウンロード中: "${meta.name}" (${sizeMb} MB)...`);

  const mediaUrl = `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(
    fileId
  )}?alt=media&supportsAllDrives=true`;
  const mediaResp = await fetch(mediaUrl, { headers });
  if (!mediaResp.ok) {
    const errText = await mediaResp.text();
    throw new Error(`Googleドライブからの音声ダウンロードに失敗しました (${mediaResp.status}): ${errText}`);
  }

  const blob = await mediaResp.blob();
  const file = new File([blob], meta.name || `${fileId}.mp3`, {
    type: meta.mimeType || blob.type || 'audio/mp3',
  });
  return { file, meta };
}

/**
 * Googleドライブ内のファイル名（部分一致）で検索して最新の音声ファイルを返す
 */
export async function searchDriveFilesByName(queryStr, accessToken, folderId = '') {
  const escaped = String(queryStr || '')
    .trim()
    .replace(/\\/g, '\\\\')
    .replace(/'/g, "\\'");

  const qParts = [
    'trashed = false',
    "mimeType != 'application/vnd.google-apps.folder'",
  ];
  if (escaped) {
    qParts.unshift(`name contains '${escaped}'`);
  }
  const cleanFolder = String(folderId || '').trim();
  if (cleanFolder) {
    qParts.push(`'${cleanFolder}' in parents`);
  }

  const params = new URLSearchParams({
    q: qParts.join(' and '),
    pageSize: '15',
    fields: 'files(id,name,size,mimeType,modifiedTime)',
    orderBy: 'modifiedTime desc',
    supportsAllDrives: 'true',
    includeItemsFromAllDrives: 'true',
  });

  const resp = await fetch(`https://www.googleapis.com/drive/v3/files?${params.toString()}`, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });

  if (!resp.ok) {
    const errText = await resp.text();
    throw new Error(`Googleドライブ検索エラー (${resp.status}): ${errText}`);
  }

  const data = await resp.json();
  let files = data.files || [];

  // フォルダ指定で見つからなかった場合はマイドライブ全体へフォールバック
  if (files.length === 0 && cleanFolder) {
    const fallbackParams = new URLSearchParams({
      q: qParts.slice(0, -1).join(' and '),
      pageSize: '15',
      fields: 'files(id,name,size,mimeType,modifiedTime)',
      orderBy: 'modifiedTime desc',
      supportsAllDrives: 'true',
      includeItemsFromAllDrives: 'true',
    });
    const fbResp = await fetch(`https://www.googleapis.com/drive/v3/files?${fallbackParams.toString()}`, {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    if (fbResp.ok) {
      const fbData = await fbResp.json();
      files = fbData.files || [];
    }
  }

  return files;
}

/**
 * ドライブURL / ファイルID / ファイル名（部分一致検索）を自動判定して音声Fileを取得する
 */
export async function resolveAndDownloadDriveAudio(
  inputSource,
  accessToken,
  inputFolderId = '',
  onProgress = () => {}
) {
  if (!accessToken) {
    throw new Error('Googleドライブ連携には認証が必要です。');
  }
  const source = String(inputSource || '').trim();
  if (!source) {
    throw new Error('GoogleドライブのURL、ファイルID、またはファイル名を入力してください。');
  }

  // 1. URL判定
  const urlFileId = extractFileIdFromDriveUrl(source);
  if (urlFileId) {
    return downloadDriveFileById(urlFileId, accessToken, onProgress);
  }

  // 2. ファイルID判定
  if (looksLikeDriveFileId(source)) {
    try {
      return await downloadDriveFileById(source, accessToken, onProgress);
    } catch (err) {
      console.warn('ファイルIDとしての直接取得に失敗したため、ファイル名検索に切り替えます:', err);
    }
  }

  // 3. ファイル名（部分一致）検索
  onProgress(`Googleドライブ内で "${source}" を検索中...`);
  const files = await searchDriveFilesByName(source, accessToken, inputFolderId);
  if (!files || files.length === 0) {
    throw new Error(`Googleドライブ上に "${source}" に一致するファイルが見つかりませんでした。`);
  }

  const target = files[0];
  return downloadDriveFileById(target.id, accessToken, onProgress);
}

/**
 * 完成した議事録 (.md) を Googleドライブへ自動アップロードする（同名ファイルが存在する場合は上書き更新）
 */
export async function uploadMinutesToGoogleDrive(
  fileName,
  markdownContent,
  accessToken,
  outputFolderId = ''
) {
  if (!accessToken) {
    throw new Error('Googleドライブへ保存するには認証が必要です。');
  }

  const cleanName = fileName.endsWith('.md') ? fileName : `${fileName}.md`;
  const escapedName = cleanName.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
  const cleanFolder = String(outputFolderId || '').trim();

  // 1. 既存同名ファイルの検索
  const qParts = [`name = '${escapedName}'`, 'trashed = false'];
  if (cleanFolder) {
    qParts.push(`'${cleanFolder}' in parents`);
  }
  const searchParams = new URLSearchParams({
    q: qParts.join(' and '),
    pageSize: '1',
    fields: 'files(id,name,webViewLink)',
    supportsAllDrives: 'true',
    includeItemsFromAllDrives: 'true',
  });

  const searchResp = await fetch(
    `https://www.googleapis.com/drive/v3/files?${searchParams.toString()}`,
    { headers: { Authorization: `Bearer ${accessToken}` } }
  );
  let existingFileId = null;
  if (searchResp.ok) {
    const searchData = await searchResp.json();
    if (searchData.files && searchData.files.length > 0) {
      existingFileId = searchData.files[0].id;
    }
  }

  // 2. マルチパートアップロード構築
  const metadata = {
    name: cleanName,
    mimeType: 'text/markdown',
  };
  if (!existingFileId && cleanFolder) {
    metadata.parents = [cleanFolder];
  }

  const boundary = '-------MeetingMinutesBoundary' + Date.now();
  const delimiter = `\r\n--${boundary}\r\n`;
  const closeDelim = `\r\n--${boundary}--`;

  const multipartBody =
    delimiter +
    'Content-Type: application/json; charset=UTF-8\r\n\r\n' +
    JSON.stringify(metadata) +
    delimiter +
    'Content-Type: text/markdown; charset=UTF-8\r\n\r\n' +
    markdownContent +
    closeDelim;

  const uploadUrl = existingFileId
    ? `https://www.googleapis.com/upload/drive/v3/files/${encodeURIComponent(
        existingFileId
      )}?uploadType=multipart&fields=id,name,webViewLink&supportsAllDrives=true`
    : 'https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,name,webViewLink&supportsAllDrives=true';

  const method = existingFileId ? 'PATCH' : 'POST';

  const uploadResp = await fetch(uploadUrl, {
    method,
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': `multipart/related; boundary=${boundary}`,
    },
    body: multipartBody,
  });

  if (!uploadResp.ok) {
    const errText = await uploadResp.text();
    throw new Error(`Googleドライブへのアップロードに失敗しました (${uploadResp.status}): ${errText}`);
  }

  return await uploadResp.json();
}
