import assert from 'node:assert/strict';
import test, { afterEach } from 'node:test';
import {
  DRIVE_PROJECT_MIME,
  DriveError,
  buildDriveMultipartBytes,
  downloadDriveProjectFile,
  driveErrorFromResponse,
  driveFileViewUrl,
  escapeDriveQueryValue,
  findOrCreateStickMotionFolder,
  formatDriveTimeAgo,
  isDriveProjectFileName,
  isStickMotionDriveFile,
  listDriveProjectFiles,
  parseDriveFile,
  uploadProjectToDrive
} from '../src/google-drive.js';

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

function jsonResponse(status, payload, headers = {}) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers }
  });
}

function stubFetchSequence(responses) {
  const calls = [];
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), init });
    const next = responses.shift();
    if (!next) throw new Error('Unexpected extra fetch call');
    if (next instanceof Error) throw next;
    return next;
  };
  return calls;
}

test('driveFileViewUrl and escapeDriveQueryValue format Drive strings safely', () => {
  assert.equal(driveFileViewUrl('abc/123'), 'https://drive.google.com/file/d/abc%2F123/view');
  assert.equal(escapeDriveQueryValue("Maia's\\anim"), "Maia\\'s\\\\anim");
});

test('isDriveProjectFileName and isStickMotionDriveFile isolate StickMotion files', () => {
  assert.equal(isDriveProjectFileName('walk.stm'), true);
  assert.equal(isDriveProjectFileName('walk.json'), true);
  assert.equal(isDriveProjectFileName('walk.skm'), false);
  assert.equal(isDriveProjectFileName('walk.skf'), false);
  assert.equal(isDriveProjectFileName('notes.txt'), false);

  assert.equal(isStickMotionDriveFile({ id: '1', name: 'walk.stm', appProperties: { stickmotionProject: 'true' } }), true);
  assert.equal(isStickMotionDriveFile({ id: '2', name: 'old.json' }), true);
  assert.equal(isStickMotionDriveFile({ id: '3', name: 'other.json', appProperties: { sketchforgeProject: 'true' } }), false);
  assert.equal(isStickMotionDriveFile({ id: '4', name: 'other.json', appProperties: { sketchmotionProject: 'true' } }), false);
  assert.equal(isStickMotionDriveFile({ id: '5', name: 'other.json', appProperties: { atmosphirLevel: 'true' } }), false);
  assert.equal(isStickMotionDriveFile({ id: '6', name: 'draw.skm' }), false);
  assert.equal(isStickMotionDriveFile({ id: '', name: 'walk.stm' }), false);
});

test('parseDriveFile and formatDriveTimeAgo validate and format metadata', () => {
  assert.equal(parseDriveFile(null), null);
  assert.equal(parseDriveFile({ fileId: 'f1' }), null);
  assert.deepEqual(parseDriveFile({ fileId: 'f1', fileName: 'walk.stm', savedAt: '1000' }), {
    fileId: 'f1',
    fileName: 'walk.stm',
    savedAt: 1000
  });
  assert.equal(formatDriveTimeAgo(100_000, 110_000), 'just now');
  assert.equal(formatDriveTimeAgo(100_000, 220_000), '2m ago');
  assert.equal(formatDriveTimeAgo(0, 220_000), '');
});

test('buildDriveMultipartBytes produces valid multipart/related payload with binary bytes intact', () => {
  const bytes = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x00, 0xff]);
  const body = buildDriveMultipartBytes({ name: 'walk.stm' }, bytes, 'b1', DRIVE_PROJECT_MIME);
  const head = [
    '--b1',
    'Content-Type: application/json; charset=UTF-8',
    '',
    '{"name":"walk.stm"}',
    '--b1',
    'Content-Type: application/octet-stream',
    '',
    ''
  ].join('\r\n');
  const headBytes = new TextEncoder().encode(head);
  assert.deepEqual(Array.from(body.subarray(0, headBytes.length)), Array.from(headBytes));
  assert.deepEqual(Array.from(body.subarray(headBytes.length, headBytes.length + bytes.length)), Array.from(bytes));
  assert.equal(new TextDecoder().decode(body.subarray(headBytes.length + bytes.length)), '\r\n--b1--\r\n');
});

test('driveErrorFromResponse maps HTTP status codes and Google error reasons', () => {
  assert.equal(driveErrorFromResponse(401, '').code, 'auth');
  assert.equal(
    driveErrorFromResponse(403, JSON.stringify({ error: { message: 'Quota exceeded', errors: [{ reason: 'storageQuotaExceeded' }] } })).code,
    'quota'
  );
  assert.equal(
    driveErrorFromResponse(403, JSON.stringify({ error: { message: 'Forbidden', errors: [{ reason: 'forbidden' }] } })).code,
    'permission'
  );
  assert.equal(driveErrorFromResponse(404, '').code, 'not-found');
  const custom = driveErrorFromResponse(500, JSON.stringify({ error: { message: 'Backend down' } }));
  assert.equal(custom.code, 'unknown');
  assert.equal(custom.message, 'Backend down');
  assert.equal(driveErrorFromResponse(500, '<html>err</html>').code, 'unknown');
});

test('findOrCreateStickMotionFolder reuses an existing folder or creates one', async () => {
  const reuseCalls = stubFetchSequence([jsonResponse(200, { files: [{ id: 'folder-1' }] })]);
  assert.equal(await findOrCreateStickMotionFolder('tok'), 'folder-1');
  assert.equal(reuseCalls.length, 1);
  assert.equal(reuseCalls[0].init.headers.Authorization, 'Bearer tok');

  const createCalls = stubFetchSequence([jsonResponse(200, { files: [] }), jsonResponse(200, { id: 'folder-new' })]);
  assert.equal(await findOrCreateStickMotionFolder('tok'), 'folder-new');
  assert.equal(createCalls.length, 2);
  assert.equal(createCalls[1].init.method, 'POST');
  assert.deepEqual(JSON.parse(createCalls[1].init.body), {
    name: 'StickMotion',
    mimeType: 'application/vnd.google-apps.folder'
  });
});

test('uploadProjectToDrive creates, patches, falls back on 404, uses resumable upload, and handles errors', async () => {
  const bytes = new Uint8Array([0x50, 0x4b, 0x03, 0x04]);

  // Create new file in StickMotion folder
  const postCalls = stubFetchSequence([
    jsonResponse(200, { files: [{ id: 'folder-1' }] }),
    jsonResponse(200, { id: 'file-1' })
  ]);
  const created = await uploadProjectToDrive('tok', { fileName: 'walk.stm', bodyBytes: bytes });
  assert.deepEqual(created, { fileId: 'file-1', fileName: 'walk.stm', replacedMissingFile: false });
  assert.equal(postCalls[1].init.method, 'POST');
  assert.ok(new TextDecoder().decode(postCalls[1].init.body).includes('"stickmotionProject":"true"'));

  // PATCH existing file
  const patchCalls = stubFetchSequence([jsonResponse(200, { id: 'file-1' })]);
  const updated = await uploadProjectToDrive('tok', { fileName: 'walk-v2.stm', bodyBytes: bytes, existingFileId: 'file-1' });
  assert.deepEqual(updated, { fileId: 'file-1', fileName: 'walk-v2.stm', replacedMissingFile: false });
  assert.equal(patchCalls[0].init.method, 'PATCH');
  assert.ok(patchCalls[0].url.includes('/files/file-1?uploadType=multipart'));

  // 404 on PATCH creates a new file
  const missingCalls = stubFetchSequence([
    jsonResponse(404, { error: { message: 'Missing' } }),
    jsonResponse(200, { files: [{ id: 'folder-1' }] }),
    jsonResponse(200, { id: 'file-2' })
  ]);
  const replaced = await uploadProjectToDrive('tok', { fileName: 'walk.stm', bodyBytes: bytes, existingFileId: 'gone' });
  assert.deepEqual(replaced, { fileId: 'file-2', fileName: 'walk.stm', replacedMissingFile: true });
  assert.equal(missingCalls.length, 3);

  // Resumable upload above multipartLimitBytes
  const bigBytes = new Uint8Array(256);
  const resumableCalls = stubFetchSequence([
    jsonResponse(200, { files: [{ id: 'folder-1' }] }),
    new Response('', { status: 200, headers: { Location: 'https://www.googleapis.com/upload/drive/v3/files/session/s1' } }),
    jsonResponse(200, { id: 'file-big' })
  ]);
  const bigRes = await uploadProjectToDrive('tok', {
    fileName: 'big.stm',
    bodyBytes: bigBytes,
    multipartLimitBytes: 100
  });
  assert.deepEqual(bigRes, { fileId: 'file-big', fileName: 'big.stm', replacedMissingFile: false });
  assert.ok(resumableCalls[1].url.includes('uploadType=resumable'));
  assert.equal(resumableCalls[2].init.method, 'PUT');
  assert.equal(resumableCalls[2].url, 'https://www.googleapis.com/upload/drive/v3/files/session/s1');

  // Offline error
  stubFetchSequence([new TypeError('Failed to fetch')]);
  await assert.rejects(() => uploadProjectToDrive('tok', { fileName: 'walk.stm', bodyBytes: bytes }), err => err instanceof DriveError && err.code === 'offline');

  // 401 triggers onUnauthorized
  let cleared = 0;
  stubFetchSequence([jsonResponse(401, {})]);
  await assert.rejects(
    () => uploadProjectToDrive('tok', { fileName: 'walk.stm', bodyBytes: bytes, existingFileId: 'file-1', onUnauthorized: () => { cleared += 1; } }),
    err => err instanceof DriveError && err.code === 'auth'
  );
  assert.equal(cleared, 1);

  // Missing id in response fails safely
  stubFetchSequence([jsonResponse(200, { files: [{ id: 'folder-1' }] }), jsonResponse(200, {})]);
  await assert.rejects(() => uploadProjectToDrive('tok', { fileName: 'walk.stm', bodyBytes: bytes }), err => err instanceof DriveError && err.code === 'unknown');
});

test('listDriveProjectFiles and downloadDriveProjectFile filter, download, and enforce size limit', async () => {
  const listCalls = stubFetchSequence([
    jsonResponse(200, {
      files: [
        { id: 'f1', name: 'Rocket.stm', modifiedTime: '2026-12-14T00:00:00.000Z', appProperties: { stickmotionProject: 'true' } },
        { id: 'f2', name: 'Draw.skm', modifiedTime: '2026-12-14T00:00:00.000Z' },
        { id: 'f3', name: 'Old.json', modifiedTime: '2026-12-13T00:00:00.000Z' },
        { id: 'f4', name: 'SketchForge.json', modifiedTime: '2026-12-13T00:00:00.000Z', appProperties: { sketchforgeProject: 'true' } }
      ]
    })
  ]);
  const files = await listDriveProjectFiles('tok');
  assert.deepEqual(files.map(f => f.fileId), ['f1', 'f3']);
  assert.ok(listCalls[0].url.includes('orderBy=modifiedTime%20desc'));

  stubFetchSequence([new Response(new Uint8Array([1, 2, 3]), { status: 200 })]);
  const downloaded = await downloadDriveProjectFile('tok', 'f1', { maxBytes: 100 });
  assert.deepEqual(Array.from(downloaded), [1, 2, 3]);

  stubFetchSequence([new Response(new Uint8Array([1, 2, 3, 4]), { status: 200, headers: { 'Content-Length': '9999' } })]);
  await assert.rejects(() => downloadDriveProjectFile('tok', 'f1', { maxBytes: 100 }), /too large/i);

  stubFetchSequence([new Response(new Uint8Array(200), { status: 200 })]);
  await assert.rejects(() => downloadDriveProjectFile('tok', 'f1', { maxBytes: 100 }), /too large/i);

  stubFetchSequence([jsonResponse(404, { error: { message: 'Missing' } })]);
  await assert.rejects(() => downloadDriveProjectFile('tok', 'gone'), err => err instanceof DriveError && err.code === 'not-found');
});
