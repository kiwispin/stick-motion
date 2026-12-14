import { expect, test } from '@playwright/test';

const TEST_CLIENT_ID = 'test-client.apps.googleusercontent.com';

function parseMultipart(buf, contentType) {
  const match = /boundary=([^\s;]+)/i.exec(contentType || '');
  if (!match || !buf) return null;
  const delim = Buffer.from(`--${match[1]}`);
  const headerEnd = Buffer.from('\r\n\r\n');
  const first = buf.indexOf(delim);
  if (first < 0) return null;
  const second = buf.indexOf(delim, first + delim.length);
  if (second < 0) return null;
  const third = buf.indexOf(delim, second + delim.length);
  if (third < 0) return null;
  const sliceBody = (part) => {
    const idx = part.indexOf(headerEnd);
    const body = idx >= 0 ? part.subarray(idx + 4) : part;
    return body.length >= 2 && body[body.length - 2] === 13 && body[body.length - 1] === 10
      ? body.subarray(0, body.length - 2)
      : body;
  };
  return {
    metadata: JSON.parse(sliceBody(buf.subarray(first + delim.length, second)).toString('utf8')),
    content: sliceBody(buf.subarray(second + delim.length, third))
  };
}

async function openEditor(page) {
  await page.goto('/index.html');
  await page.waitForFunction(() => window.app?.frames?.length > 0);
  const welcome = page.locator('#welcome-modal');
  if (await welcome.isVisible()) await page.getByRole('button', { name: 'Start animating' }).click();
}

async function setupDriveMock(page, options = {}) {
  const state = {
    folders: [],
    files: new Map(),
    nextId: 1,
    requests: [],
    ...options
  };

  await page.addInitScript((tokenConfig) => {
    window.__driveMockTokenMode = tokenConfig.mode || 'ok';
    window.__driveTokenCalls = 0;
    window.google = {
      accounts: {
        oauth2: {
          initTokenClient({ callback, error_callback }) {
            return {
              requestAccessToken() {
                window.__driveTokenCalls += 1;
                const mode = window.__driveMockTokenMode;
                if (mode === 'denied') {
                  callback({ error: 'access_denied' });
                } else if (mode === 'popup-blocked') {
                  error_callback?.({ type: 'popup_failed_to_open' });
                } else if (mode === 'closed') {
                  error_callback?.({ type: 'popup_closed' });
                } else {
                  callback({
                    access_token: `mock-token-${window.__driveTokenCalls}`,
                    expires_in: 3600
                  });
                }
              }
            };
          }
        }
      }
    };
  }, { mode: options.tokenMode || 'ok' });

  await page.route('https://www.googleapis.com/**', async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    const method = req.method();
    state.requests.push({ method, pathname: url.pathname, search: url.search });

    if (typeof state.onRequest === 'function') {
      const custom = await state.onRequest({ route, req, url, method, state });
      if (custom) return;
    }

    const cors = {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Expose-Headers': 'Location'
    };

    if (method === 'PUT' && url.pathname.startsWith('/upload/drive/v3/files/session/')) {
      const sessionId = url.pathname.split('/').pop();
      const session = state.resumableSessions?.[sessionId];
      if (!session) {
        return route.fulfill({ status: 404, headers: cors, contentType: 'application/json', body: JSON.stringify({ error: { message: 'Session not found' } }) });
      }
      const content = req.postDataBuffer() || Buffer.alloc(0);
      const id = session.fileId || `drive-file-${state.nextId++}`;
      const existing = state.files.get(id);
      state.files.set(id, {
        id,
        name: session.metadata.name || existing?.name || 'untitled-animation.stm',
        parents: session.metadata.parents || existing?.parents || [],
        appProperties: session.metadata.appProperties || existing?.appProperties || {},
        content,
        modifiedTime: new Date().toISOString()
      });
      return route.fulfill({ status: 200, headers: cors, contentType: 'application/json', body: JSON.stringify({ id }) });
    }

    if (method === 'GET' && url.pathname === '/drive/v3/files') {
      const q = url.searchParams.get('q') || '';
      if (q.includes("mimeType = 'application/vnd.google-apps.folder'")) {
        return route.fulfill({ status: 200, headers: cors, contentType: 'application/json', body: JSON.stringify({ files: state.folders }) });
      }
      const files = [...state.files.values()].map(file => ({
        id: file.id,
        name: file.name,
        modifiedTime: file.modifiedTime,
        appProperties: file.appProperties
      }));
      return route.fulfill({ status: 200, headers: cors, contentType: 'application/json', body: JSON.stringify({ files }) });
    }

    if (method === 'POST' && url.pathname === '/drive/v3/files') {
      const body = JSON.parse(req.postData() || '{}');
      const id = `folder-${state.folders.length + 1}`;
      state.folders.push({ id, name: body.name });
      return route.fulfill({ status: 200, headers: cors, contentType: 'application/json', body: JSON.stringify({ id }) });
    }

    if (method === 'GET' && url.pathname.startsWith('/drive/v3/files/')) {
      const fileId = decodeURIComponent(url.pathname.split('/').pop());
      const file = state.files.get(fileId);
      if (!file) {
        return route.fulfill({ status: 404, headers: cors, contentType: 'application/json', body: JSON.stringify({ error: { message: 'Not found' } }) });
      }
      return route.fulfill({ status: 200, headers: cors, contentType: 'application/octet-stream', body: file.content });
    }

    if ((method === 'POST' || method === 'PATCH') && url.pathname.startsWith('/upload/drive/v3/files')) {
      const uploadType = url.searchParams.get('uploadType');
      const targetId = method === 'PATCH' ? decodeURIComponent(url.pathname.split('/').pop()) : null;
      if (method === 'PATCH' && !state.files.has(targetId)) {
        return route.fulfill({ status: 404, headers: cors, contentType: 'application/json', body: JSON.stringify({ error: { message: 'File not found' } }) });
      }
      if (uploadType === 'resumable') {
        const metadata = JSON.parse(req.postData() || '{}');
        state.resumableSessions = state.resumableSessions || {};
        const sessionId = `s-${Object.keys(state.resumableSessions).length + 1}`;
        state.resumableSessions[sessionId] = { fileId: targetId, metadata };
        return route.fulfill({
          status: 200,
          headers: { ...cors, Location: `https://www.googleapis.com/upload/drive/v3/files/session/${sessionId}` },
          body: ''
        });
      }
      const parsed = parseMultipart(req.postDataBuffer(), req.headers()['content-type']);
      const id = targetId || `drive-file-${state.nextId++}`;
      const existing = state.files.get(id);
      state.files.set(id, {
        id,
        name: parsed.metadata.name || existing?.name || 'untitled-animation.stm',
        parents: parsed.metadata.parents || existing?.parents || [],
        appProperties: parsed.metadata.appProperties || existing?.appProperties || {},
        content: parsed.content,
        modifiedTime: new Date().toISOString()
      });
      return route.fulfill({ status: 200, headers: cors, contentType: 'application/json', body: JSON.stringify({ id }) });
    }

    return route.fulfill({ status: 400, headers: cors, body: 'Unexpected mock request' });
  });

  return state;
}

test('Drive controls stay hidden and make zero Google requests when unconfigured', async ({ page }) => {
  const externalGoogleRequests = [];
  page.on('request', req => {
    if (/accounts\.google\.com|googleapis\.com/i.test(req.url())) externalGoogleRequests.push(req.url());
  });

  await openEditor(page);
  await page.evaluate(() => app.setDriveClientId(''));
  await page.getByRole('button', { name: 'File', exact: true }).click();
  await expect(page.locator('#file-drive-save')).toBeHidden();
  await expect(page.locator('#file-drive-open')).toBeHidden();
  await expect(page.locator('#file-drive-linked')).toBeHidden();
  await page.keyboard.press('Escape');

  await page.setViewportSize({ width: 768, height: 1024 });
  await page.getByRole('button', { name: 'Open project and export actions' }).click();
  await expect(page.locator('#compact-drive-save')).toBeHidden();
  await expect(page.locator('#compact-drive-open')).toBeHidden();
  expect(externalGoogleRequests).toEqual([]);
});

test('privacy policy page is served and top bar fits with Drive configured across widths and themes', async ({ page }) => {
  const response = await page.request.get('/privacy.html');
  expect(response.status()).toBe(200);
  expect(await response.text()).toContain('StickMotion Privacy Policy');

  await openEditor(page);
  await page.evaluate(clientId => app.setDriveClientId(clientId), TEST_CLIENT_ID);

  for (const theme of ['dark', 'light']) {
    await page.evaluate(t => {
      document.documentElement.setAttribute('data-theme', t);
    }, theme);
    for (const width of [1920, 1366, 1280, 1100, 1000, 900, 820, 781]) {
      await page.setViewportSize({ width, height: 800 });
      const overflow = await page.evaluate(() => {
        const bar = document.getElementById('topbar');
        return bar.scrollWidth - bar.clientWidth;
      });
      expect(overflow, `${theme} at ${width}px`).toBeLessThanOrEqual(0);
    }
  }

  await page.setViewportSize({ width: 768, height: 1024 });
  await page.getByRole('button', { name: 'Open project and export actions' }).click();
  await expect(page.locator('#compact-drive-save')).toBeVisible();
  await expect(page.locator('#compact-drive-open')).toBeVisible();
});

test('saves to My Drive › StickMotion, links across reload, updates via PATCH, Save a copy, and handles 404', async ({ page }) => {
  const state = await setupDriveMock(page);
  await openEditor(page);
  await page.evaluate(clientId => {
    app.setDriveClientId(clientId);
    app.newProject();
    app.saveState();
    app.figures[0].x = 275;
    app.setProjectName('Rocket dance');
    app.render();
  }, TEST_CLIENT_ID);

  await page.getByRole('button', { name: 'File', exact: true }).click();
  await expect(page.locator('#file-drive-save')).toBeVisible();
  await expect(page.locator('#file-drive-linked')).toBeHidden();
  await page.getByRole('menuitem', { name: /Save to Google Drive/ }).click();

  await expect(page.locator('#sm-toast')).toContainText('Saved rocket-dance.stm to Google Drive');
  expect(state.folders).toEqual([{ id: 'folder-1', name: 'StickMotion' }]);
  expect(state.files.size).toBe(1);

  const saved = state.files.get('drive-file-1');
  expect(saved.name).toBe('rocket-dance.stm');
  expect(saved.parents).toEqual(['folder-1']);
  expect(saved.appProperties).toEqual({ stickmotionProject: 'true' });

  const unpacked = await page.evaluate(async raw => {
    const { parseProjectPackageBytes } = await import('/src/project-package.js');
    return parseProjectPackageBytes(new Uint8Array(raw));
  }, [...saved.content]);
  expect(unpacked.version).toBe(6);
  expect(unpacked.name).toBe('Rocket dance');
  expect(unpacked.driveFile).toBeUndefined();
  expect(await page.evaluate(() => app.fileSaved)).toBe(true);

  await page.getByRole('button', { name: 'File', exact: true }).click();
  await expect(page.locator('#file-drive-linked')).toBeVisible();
  await expect(page.locator('#file-drive-view')).toHaveAttribute('href', 'https://drive.google.com/file/d/drive-file-1/view');
  await page.keyboard.press('Escape');

  await page.evaluate(() => app.localSaveQueue);
  await page.reload();
  await page.waitForFunction(() => window.app?.frames?.[0]?.[0]?.x === 275 && window.app?.driveFile?.fileId === 'drive-file-1');
  await page.evaluate(clientId => app.setDriveClientId(clientId), TEST_CLIENT_ID);

  await page.evaluate(() => app.setProjectName('Rocket v2'));
  await page.getByRole('button', { name: 'File', exact: true }).click();
  await page.getByRole('menuitem', { name: /Save to Google Drive/ }).click();
  await expect(page.locator('#sm-toast')).toContainText('Saved rocket-v2.stm to Google Drive');
  expect(state.files.size).toBe(1);
  expect(state.files.get('drive-file-1').name).toBe('rocket-v2.stm');
  expect(state.requests.some(r => r.method === 'PATCH' && r.pathname === '/upload/drive/v3/files/drive-file-1')).toBe(true);

  await page.getByRole('button', { name: 'File', exact: true }).click();
  await page.locator('#file-drive-copy').click();
  await expect(page.locator('#sm-toast')).toContainText('Saved a copy of rocket-v2.stm to Google Drive');
  expect(state.files.size).toBe(2);
  expect(await page.evaluate(() => app.driveFile?.fileId)).toBe('drive-file-2');

  state.files.delete('drive-file-2');
  await page.getByRole('button', { name: 'File', exact: true }).click();
  await page.getByRole('menuitem', { name: /Save to Google Drive/ }).click();
  await expect(page.locator('#sm-toast')).toContainText('Drive file was missing — saved rocket-v2.stm as a new file');
  expect(state.files.has('drive-file-3')).toBe(true);
});

test('uses resumable upload for large projects exceeding the multipart limit', async ({ page }) => {
  const state = await setupDriveMock(page);
  await openEditor(page);
  await page.evaluate(clientId => {
    app.setDriveClientId(clientId);
    app.newProject();
    app.driveMultipartLimitBytes = 50;
    app.setProjectName('Large animation');
    app.figures[0].x = 310;
  }, TEST_CLIENT_ID);

  await page.evaluate(() => app.saveProjectToDrive());
  await expect(page.locator('#sm-toast')).toContainText('Saved large-animation.stm to Google Drive');
  expect(state.requests.some(r => r.method === 'POST' && r.search.includes('uploadType=resumable'))).toBe(true);
  expect(state.requests.some(r => r.method === 'PUT' && r.pathname.startsWith('/upload/drive/v3/files/session/'))).toBe(true);

  const unpacked = await page.evaluate(async raw => {
    const { parseProjectPackageBytes } = await import('/src/project-package.js');
    return parseProjectPackageBytes(new Uint8Array(raw));
  }, [...state.files.get('drive-file-1').content]);
  expect(unpacked.name).toBe('Large animation');
});

test('Open from Google Drive lists StickMotion files, warns on unsaved edits, opens .stm & legacy .json, and clears link on New/local Open', async ({ page }) => {
  const state = await setupDriveMock(page);
  await openEditor(page);

  const packages = await page.evaluate(async () => {
    const { buildProjectPackageBytes } = await import('/src/project-package.js');
    app.newProject();
    app.setProjectName('Cloud Hero');
    app.figures[0].x = 444;
    app.commitActiveFrame();
    const stmBytes = [...await buildProjectPackageBytes(app)];

    app.newProject();
    app.setProjectName('Legacy Walk');
    app.figures[0].x = 222;
    app.commitActiveFrame();
    const legacyJson = JSON.stringify(app.serializeProject());
    return { stmBytes, legacyJson };
  });

  state.files.set('cloud-1', {
    id: 'cloud-1',
    name: 'cloud-hero.stm',
    modifiedTime: new Date(Date.now() - 120_000).toISOString(),
    appProperties: { stickmotionProject: 'true' },
    content: Buffer.from(packages.stmBytes)
  });
  state.files.set('legacy-1', {
    id: 'legacy-1',
    name: 'legacy-walk.json',
    modifiedTime: new Date(Date.now() - 240_000).toISOString(),
    appProperties: {},
    content: Buffer.from(packages.legacyJson)
  });
  state.files.set('other-skm', {
    id: 'other-skm',
    name: 'drawing.skm',
    modifiedTime: new Date().toISOString(),
    appProperties: {},
    content: Buffer.alloc(0)
  });
  state.files.set('other-app-json', {
    id: 'other-app-json',
    name: 'part.json',
    modifiedTime: new Date().toISOString(),
    appProperties: { sketchforgeProject: 'true' },
    content: Buffer.from('{}')
  });
  state.files.set('bad-1', {
    id: 'bad-1',
    name: 'broken.stm',
    modifiedTime: new Date(Date.now() - 360_000).toISOString(),
    appProperties: { stickmotionProject: 'true' },
    content: Buffer.from('not valid json or zip')
  });

  await page.evaluate(clientId => {
    app.setDriveClientId(clientId);
    app.newProject();
    app.saveState();
    app.figures[0].x = 123;
    app.setProjectName('Local Draft');
  }, TEST_CLIENT_ID);

  await page.getByRole('button', { name: 'File', exact: true }).click();
  await page.getByRole('menuitem', { name: /Open from Google Drive/ }).click();

  const dialog = page.getByRole('dialog', { name: 'Open from Google Drive' });
  await expect(dialog).toBeVisible();
  await expect(page.locator('#drive-open-unsaved')).toBeVisible();
  await expect(page.locator('#drive-open-unsaved-title')).toHaveText('“Local Draft” isn’t saved yet.');
  await expect(dialog.locator('.drive-file-row .drive-file-name')).toHaveText(['cloud-hero.stm', 'legacy-walk.json', 'broken.stm']);

  // Malformed file shows error in modal and preserves local draft
  await dialog.locator('.drive-file-row', { hasText: 'broken.stm' }).click();
  await expect(page.locator('#drive-open-error')).toBeVisible();
  expect(await page.evaluate(() => ({ name: app.projectName, x: app.figures[0].x }))).toEqual({ name: 'Local Draft', x: 123 });

  // Opening legacy .json works without linking or overwriting it on next Drive save
  await dialog.locator('.drive-file-row', { hasText: 'legacy-walk.json' }).click();
  await expect(dialog).toBeHidden();
  await expect(page.locator('#sm-toast')).toContainText('Opened legacy-walk.json from Google Drive');
  expect(await page.evaluate(() => ({ name: app.projectName, x: app.figures[0].x, driveFile: app.driveFile }))).toEqual({
    name: 'Legacy Walk',
    x: 222,
    driveFile: null
  });
  await page.getByRole('button', { name: 'File', exact: true }).click();
  await page.getByRole('menuitem', { name: /Save to Google Drive/ }).click();
  await expect(page.locator('#sm-toast')).toContainText('Saved legacy-walk.stm to Google Drive');
  expect(state.files.has('legacy-1')).toBe(true);

  // Opening .stm links cloud-1 and marks it Current on reopen
  await page.getByRole('button', { name: 'File', exact: true }).click();
  await page.getByRole('menuitem', { name: /Open from Google Drive/ }).click();
  await dialog.locator('.drive-file-row', { hasText: 'cloud-hero.stm' }).click();
  await expect(dialog).toBeHidden();
  await expect(page.locator('#sm-toast')).toContainText('Opened cloud-hero.stm from Google Drive');
  expect(await page.evaluate(() => ({ name: app.projectName, x: app.figures[0].x, driveId: app.driveFile?.fileId, fileSaved: app.fileSaved }))).toEqual({
    name: 'Cloud Hero',
    x: 444,
    driveId: 'cloud-1',
    fileSaved: true
  });

  await page.getByRole('button', { name: 'File', exact: true }).click();
  await page.getByRole('menuitem', { name: /Open from Google Drive/ }).click();
  await expect(dialog.locator('.drive-file-row', { hasText: 'cloud-hero.stm' }).locator('.drive-file-badge')).toHaveText('Current');
  await page.locator('#drive-open-cancel').click();

  // Next save updates cloud-1 via PATCH
  await page.getByRole('button', { name: 'File', exact: true }).click();
  await page.getByRole('menuitem', { name: /Save to Google Drive/ }).click();
  await expect(page.locator('#sm-toast')).toContainText('Saved cloud-hero.stm to Google Drive');
  expect(state.requests.some(r => r.method === 'PATCH' && r.pathname === '/upload/drive/v3/files/cloud-1')).toBe(true);

  // New clears the Drive link (and supports saving to Drive inline first)
  await page.evaluate(() => { app.saveState(); app.figures[0].x = 500; });
  await page.getByRole('button', { name: 'File', exact: true }).click();
  await page.getByRole('menuitem', { name: 'New animation…' }).click();
  await expect(page.locator('#new-unsaved')).toBeVisible();
  await page.locator('#new-save-drive').click();
  await expect(page.locator('#new-saved')).toHaveText('Saved to Google Drive. You can start a new animation.');
  await page.locator('#new-project-modal [data-new-preset="classic"]').click();
  expect(await page.evaluate(() => app.driveFile)).toBeNull();
});

test('reports Drive sign-in cancellation, quota/permission errors, offline, and 401 re-auth without losing local work', async ({ page }) => {
  let forceResponse = null;
  let forceAbort = false;
  const state = await setupDriveMock(page, {
    async onRequest({ route, method }) {
      if (forceAbort) {
        forceAbort = false;
        await route.abort('failed');
        return true;
      }
      if (forceResponse && (method !== 'GET' || forceResponse.status === 401)) {
        const res = forceResponse;
        forceResponse = null;
        await route.fulfill({ headers: { 'Access-Control-Allow-Origin': '*' }, ...res });
        return true;
      }
      return false;
    }
  });

  await openEditor(page);
  await page.evaluate(clientId => {
    app.setDriveClientId(clientId);
    app.newProject();
    app.saveState();
    app.figures[0].x = 199;
    app.setProjectName('Unsaved Hero');
  }, TEST_CLIENT_ID);

  await page.evaluate(() => { window.__driveMockTokenMode = 'denied'; app.saveProjectToDrive(); });
  await expect(page.locator('#sm-toast')).toContainText('cancelled — nothing saved');
  expect(await page.evaluate(() => app.fileSaved)).toBe(false);

  await page.evaluate(() => { window.__driveMockTokenMode = 'popup-blocked'; app.saveProjectToDrive(); });
  await expect(page.locator('#sm-toast')).toContainText('pop-up blocked', { ignoreCase: true });

  await page.evaluate(() => { window.__driveMockTokenMode = 'ok'; });
  forceResponse = {
    status: 403,
    contentType: 'application/json',
    body: JSON.stringify({ error: { errors: [{ reason: 'storageQuotaExceeded' }], message: 'Quota exceeded' } })
  };
  await page.evaluate(() => app.saveProjectToDrive());
  await expect(page.locator('#sm-toast')).toContainText('Google Drive is full');
  expect(await page.evaluate(() => app.figures[0].x)).toBe(199);

  forceResponse = {
    status: 403,
    contentType: 'application/json',
    body: JSON.stringify({ error: { errors: [{ reason: 'forbidden' }], message: 'Forbidden' } })
  };
  await page.evaluate(() => app.saveProjectToDrive());
  await expect(page.locator('#sm-toast')).toContainText('blocked the save');

  forceAbort = true;
  await page.evaluate(() => app.saveProjectToDrive());
  await expect(page.locator('#sm-toast')).toContainText('Could not reach Google Drive');

  const callsBefore401 = await page.evaluate(() => window.__driveTokenCalls);
  forceResponse = { status: 401, contentType: 'application/json', body: '{}' };
  await page.evaluate(() => app.saveProjectToDrive());
  await expect(page.locator('#sm-toast')).toContainText('access expired');
  expect(await page.evaluate(() => app.driveToken)).toBeNull();

  await page.evaluate(() => app.saveProjectToDrive());
  await expect(page.locator('#sm-toast')).toContainText('Saved unsaved-hero.stm to Google Drive');
  expect(await page.evaluate(() => window.__driveTokenCalls)).toBe(callsBefore401 + 1);
  expect(state.files.size).toBe(1);
});
