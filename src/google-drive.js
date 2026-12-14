export const DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive.file';
export const DRIVE_FOLDER_NAME = 'StickMotion';
export const DRIVE_FOLDER_MIME = 'application/vnd.google-apps.folder';
export const DRIVE_PROJECT_MIME = 'application/octet-stream';
export const DRIVE_JSON_MIME = 'application/json';
export const DRIVE_GIS_SRC = 'https://accounts.google.com/gsi/client';
export const DRIVE_FILES_URL = 'https://www.googleapis.com/drive/v3/files';
export const DRIVE_UPLOAD_URL = 'https://www.googleapis.com/upload/drive/v3/files';
export const DRIVE_MULTIPART_LIMIT_BYTES = 4 * 1024 * 1024;

export class DriveError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'DriveError';
    this.code = code;
  }
}

export function escapeDriveQueryValue(value) {
  return String(value).replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}

export function driveFileViewUrl(fileId) {
  return `https://drive.google.com/file/d/${encodeURIComponent(fileId)}/view`;
}

export function isDriveProjectFileName(fileName) {
  return /\.(stm|json)$/i.test(String(fileName || '').trim());
}

export function isStickMotionDriveFile(file) {
  if (!file || typeof file.id !== 'string' || !file.id || typeof file.name !== 'string' || !file.name) {
    return false;
  }
  if (!isDriveProjectFileName(file.name)) return false;
  const props = file.appProperties;
  if (props?.sketchforgeProject || props?.sketchmotionProject || props?.atmosphirLevel) {
    return false;
  }
  return true;
}

export function formatDriveTimeAgo(timestamp, now = Date.now()) {
  const ts = Number(timestamp);
  if (!Number.isFinite(ts) || ts <= 0) return '';
  const diffSec = Math.max(0, Math.round((now - ts) / 1000));
  if (diffSec < 60) return 'just now';
  const diffMin = Math.round(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.round(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  const diffDay = Math.round(diffHr / 24);
  if (diffDay < 14) return `${diffDay}d ago`;
  return new Date(ts).toLocaleDateString();
}

export function parseDriveFile(value) {
  if (!value || typeof value !== 'object') return null;
  if (typeof value.fileId !== 'string' || !value.fileId || typeof value.fileName !== 'string' || !value.fileName) {
    return null;
  }
  return {
    fileId: value.fileId,
    fileName: value.fileName,
    savedAt: Number.isFinite(Number(value.savedAt)) ? Number(value.savedAt) : 0
  };
}

export function buildDriveMultipartBytes(metadata, contentBytes, boundary, mimeType = DRIVE_PROJECT_MIME) {
  const enc = new TextEncoder();
  const payload = contentBytes instanceof Uint8Array
    ? contentBytes
    : typeof contentBytes === 'string'
      ? enc.encode(contentBytes)
      : new Uint8Array(contentBytes);
  const head = enc.encode([
    `--${boundary}`,
    'Content-Type: application/json; charset=UTF-8',
    '',
    JSON.stringify(metadata),
    `--${boundary}`,
    `Content-Type: ${mimeType}`,
    '',
    ''
  ].join('\r\n'));
  const tail = enc.encode(`\r\n--${boundary}--\r\n`);
  const out = new Uint8Array(head.length + payload.byteLength + tail.length);
  out.set(head, 0);
  out.set(payload, head.length);
  out.set(tail, head.length + payload.byteLength);
  return out;
}

export function driveErrorFromResponse(status, bodyText) {
  let reason = '';
  let message = '';
  try {
    const parsed = JSON.parse(bodyText || '{}');
    message = parsed.error?.message || '';
    reason = parsed.error?.errors?.[0]?.reason || '';
  } catch {
    // Non-JSON error body; fall through to status-based mapping.
  }
  if (status === 401) {
    return new DriveError('auth', 'Google Drive access expired — try again');
  }
  if (status === 403 && (reason === 'storageQuotaExceeded' || /quota/i.test(message))) {
    return new DriveError('quota', 'Google Drive is full — free up space or use Save project file');
  }
  if (status === 403) {
    return new DriveError('permission', 'Google Drive blocked the save — use Save project file instead');
  }
  if (status === 404) {
    return new DriveError('not-found', 'The saved Google Drive file could not be found');
  }
  return new DriveError('unknown', message || 'Google Drive error — try again or use Save project file');
}

let gisLoadPromise = null;

export function preloadGoogleIdentity() {
  if (typeof document === 'undefined') return Promise.resolve();
  if (window.google?.accounts?.oauth2) return Promise.resolve();
  if (!gisLoadPromise) {
    gisLoadPromise = new Promise((resolve, reject) => {
      const existing = document.querySelector(`script[src="${DRIVE_GIS_SRC}"]`);
      if (existing && window.google?.accounts?.oauth2) {
        resolve();
        return;
      }
      const script = existing instanceof HTMLScriptElement ? existing : document.createElement('script');
      script.addEventListener('load', () => resolve(), { once: true });
      script.addEventListener('error', () => {
        gisLoadPromise = null;
        reject(new DriveError('offline', 'Could not load Google sign-in — check the connection'));
      }, { once: true });
      if (!(existing instanceof HTMLScriptElement)) {
        script.src = DRIVE_GIS_SRC;
        script.async = true;
        document.head.appendChild(script);
      }
    });
  }
  return gisLoadPromise;
}

export async function requestGoogleAccessToken(clientId) {
  const id = String(clientId || '').trim();
  if (!id) {
    throw new DriveError('not-configured', 'Google Drive saving isn’t set up for this build yet.');
  }
  await preloadGoogleIdentity();
  const oauth2 = window.google?.accounts?.oauth2;
  if (!oauth2) {
    throw new DriveError('unknown', 'Google sign-in could not start — reload and try again');
  }
  return new Promise((resolve, reject) => {
    const client = oauth2.initTokenClient({
      client_id: id,
      scope: DRIVE_SCOPE,
      callback: (response) => {
        if (!response?.access_token) {
          reject(
            response?.error === 'access_denied'
              ? new DriveError('cancelled', 'Google Drive access was cancelled — nothing saved')
              : new DriveError('unknown', response?.error_description || 'Google sign-in failed. Try again.')
          );
          return;
        }
        const expiresInSeconds = Number(response.expires_in) || 3600;
        resolve({ token: response.access_token, expiresAt: Date.now() + expiresInSeconds * 1000 });
      },
      error_callback: (error) => {
        if (error?.type === 'popup_failed_to_open') {
          reject(new DriveError('cancelled', 'Sign-in pop-up blocked — allow pop-ups for this site'));
          return;
        }
        reject(new DriveError('cancelled', 'Google Drive access was cancelled — nothing saved'));
      }
    });
    client.requestAccessToken();
  });
}

export async function driveFetch(token, url, init = {}, { onUnauthorized } = {}) {
  let response;
  try {
    response = await fetch(url, {
      ...init,
      headers: { ...(init.headers || {}), Authorization: `Bearer ${token}` }
    });
  } catch {
    throw new DriveError('offline', 'Could not reach Google Drive — check the connection');
  }
  if (response.status === 401) {
    onUnauthorized?.();
  }
  return response;
}

export async function findOrCreateStickMotionFolder(token, options = {}) {
  const query = `name = '${escapeDriveQueryValue(DRIVE_FOLDER_NAME)}' and mimeType = '${DRIVE_FOLDER_MIME}' and 'root' in parents and trashed = false`;
  const searchUrl = `${DRIVE_FILES_URL}?q=${encodeURIComponent(query)}&fields=${encodeURIComponent('files(id)')}&spaces=drive`;
  const searchResponse = await driveFetch(token, searchUrl, { method: 'GET' }, options);
  if (!searchResponse.ok) {
    throw driveErrorFromResponse(searchResponse.status, await searchResponse.text());
  }
  const searchPayload = await searchResponse.json().catch(() => null);
  const existingId = searchPayload?.files?.[0]?.id;
  if (existingId) return existingId;

  const createResponse = await driveFetch(token, `${DRIVE_FILES_URL}?fields=id`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: DRIVE_FOLDER_NAME, mimeType: DRIVE_FOLDER_MIME })
  }, options);
  if (!createResponse.ok) {
    throw driveErrorFromResponse(createResponse.status, await createResponse.text());
  }
  const created = await createResponse.json().catch(() => null);
  if (!created?.id) {
    throw new DriveError('unknown', 'Google Drive did not return the StickMotion folder.');
  }
  return created.id;
}

export async function uploadDrivePayload(
  token,
  {
    method,
    url,
    metadata,
    bodyBytes,
    mimeType = DRIVE_PROJECT_MIME,
    multipartLimitBytes = DRIVE_MULTIPART_LIMIT_BYTES,
    onUnauthorized
  }
) {
  const payload = bodyBytes instanceof Uint8Array
    ? bodyBytes
    : typeof bodyBytes === 'string'
      ? new TextEncoder().encode(bodyBytes)
      : new Uint8Array(bodyBytes);

  if (payload.byteLength <= multipartLimitBytes) {
    const boundary = `stickmotion-${Math.random().toString(36).slice(2)}`;
    const body = buildDriveMultipartBytes(metadata, payload, boundary, mimeType);
    return driveFetch(
      token,
      `${url}?uploadType=multipart&fields=id`,
      {
        method,
        headers: { 'Content-Type': `multipart/related; boundary=${boundary}` },
        body
      },
      { onUnauthorized }
    );
  }

  const initRes = await driveFetch(
    token,
    `${url}?uploadType=resumable&fields=id`,
    {
      method,
      headers: {
        'Content-Type': 'application/json; charset=UTF-8',
        'X-Upload-Content-Type': mimeType,
        'X-Upload-Content-Length': String(payload.byteLength)
      },
      body: JSON.stringify(metadata)
    },
    { onUnauthorized }
  );
  if (!initRes.ok) return initRes;
  const uploadUrl = initRes.headers.get('Location');
  if (!uploadUrl) {
    throw new DriveError('unknown', 'Google Drive did not provide an upload link.');
  }
  let uploadRes;
  try {
    uploadRes = await fetch(uploadUrl, {
      method: 'PUT',
      headers: { 'Content-Type': mimeType },
      body: payload
    });
  } catch {
    throw new DriveError('offline', 'Could not reach Google Drive — check the connection');
  }
  if (uploadRes.status === 401) {
    onUnauthorized?.();
  }
  return uploadRes;
}

export async function uploadProjectToDrive(
  token,
  {
    fileName,
    bodyBytes,
    mimeType = DRIVE_PROJECT_MIME,
    existingFileId = null,
    multipartLimitBytes = DRIVE_MULTIPART_LIMIT_BYTES,
    onUnauthorized
  }
) {
  if (existingFileId) {
    const response = await uploadDrivePayload(token, {
      method: 'PATCH',
      url: `${DRIVE_UPLOAD_URL}/${encodeURIComponent(existingFileId)}`,
      metadata: { name: fileName, mimeType },
      bodyBytes,
      mimeType,
      multipartLimitBytes,
      onUnauthorized
    });
    if (response.ok) {
      return { fileId: existingFileId, fileName, replacedMissingFile: false };
    }
    if (response.status !== 404) {
      throw driveErrorFromResponse(response.status, await response.text());
    }
  }

  const folderId = await findOrCreateStickMotionFolder(token, { onUnauthorized });
  const response = await uploadDrivePayload(token, {
    method: 'POST',
    url: DRIVE_UPLOAD_URL,
    metadata: {
      name: fileName,
      parents: [folderId],
      mimeType,
      appProperties: { stickmotionProject: 'true' }
    },
    bodyBytes,
    mimeType,
    multipartLimitBytes,
    onUnauthorized
  });
  if (!response.ok) {
    throw driveErrorFromResponse(response.status, await response.text());
  }
  const payload = await response.json().catch(() => null);
  if (!payload?.id) {
    throw new DriveError('unknown', 'Google Drive did not confirm the save.');
  }
  return { fileId: payload.id, fileName, replacedMissingFile: Boolean(existingFileId) };
}

export async function listDriveProjectFiles(token, options = {}) {
  const query = `trashed = false and mimeType != '${DRIVE_FOLDER_MIME}'`;
  const url = `${DRIVE_FILES_URL}?q=${encodeURIComponent(query)}&fields=${encodeURIComponent('files(id,name,modifiedTime,appProperties)')}&orderBy=${encodeURIComponent('modifiedTime desc')}&pageSize=100&spaces=drive`;
  const response = await driveFetch(token, url, { method: 'GET' }, options);
  if (!response.ok) {
    throw driveErrorFromResponse(response.status, await response.text());
  }
  const payload = await response.json().catch(() => null);
  return (payload?.files || [])
    .filter(isStickMotionDriveFile)
    .map((file) => ({
      fileId: file.id,
      fileName: file.name,
      modifiedAt: Date.parse(file.modifiedTime || '') || 0
    }));
}

export async function downloadDriveProjectFile(token, fileId, { maxBytes = Infinity, onUnauthorized } = {}) {
  const response = await driveFetch(token, `${DRIVE_FILES_URL}/${encodeURIComponent(fileId)}?alt=media`, { method: 'GET' }, { onUnauthorized });
  if (!response.ok) {
    throw driveErrorFromResponse(response.status, await response.text());
  }
  const contentLength = Number(response.headers?.get?.('content-length'));
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    throw new DriveError('unknown', 'This project file is too large to open (maximum 25 MB).');
  }
  const buffer = await response.arrayBuffer();
  if (buffer.byteLength > maxBytes) {
    throw new DriveError('unknown', 'This project file is too large to open (maximum 25 MB).');
  }
  return new Uint8Array(buffer);
}
