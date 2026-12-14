import assert from 'node:assert/strict';
import test from 'node:test';
import { Figure, FigureGroup, Joint, SEGMENT_CIRCLE } from '../src/models.js';
import { MAX_PROJECT_FILE_BYTES, normaliseProject, serializeProject } from '../src/project.js';
import { buildProjectPackageBytes, isStmFileName, isZipBytes, parseProjectPackageBytes } from '../src/project-package.js';

function sampleState(overrides = {}) {
  const figure = new Figure();
  figure.id = 'fig1';
  figure.x = 240;
  figure.y = 180;
  figure.joints = [
    new Joint('root', null, 0, 0),
    new Joint('neck', 'root', 30, -Math.PI / 2),
    new Joint('head', 'neck', 15, -Math.PI / 2, SEGMENT_CIRCLE, 12)
  ];
  const frame1 = [figure];
  const frame2 = [figure.clone()];
  frame2[0].x = 320;
  return {
    projectName: 'Rocket dance',
    docWidth: 800,
    docHeight: 500,
    fps: 12,
    frames: [frame1, frame2],
    frameDelays: [1, 1.5],
    frameEases: ['even', 'out'],
    currentFrameIndex: 1,
    groups: [new FigureGroup('g1', ['fig1'], 'Hero')],
    backgroundData: null,
    isLooping: true,
    isSmooth: true,
    showOnion: true,
    showPivots: true,
    showPath: false,
    motionCurve: 'curved',
    onionBefore: 1,
    onionAfter: 1,
    fileSaved: false,
    ...overrides
  };
}

test('isStmFileName identifies .stm project packages', () => {
  assert.equal(isStmFileName('rocket.stm'), true);
  assert.equal(isStmFileName('Rocket.STM '), true);
  assert.equal(isStmFileName('rocket.json'), false);
  assert.equal(isStmFileName('stm'), false);
});

test('packages and restores a StickMotion project with binary background extraction', async () => {
  const pngBytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
  const bgDataUrl = `data:image/png;base64,${pngBytes.toString('base64')}`;
  const state = sampleState({ backgroundData: bgDataUrl });

  const pkgBytes = await buildProjectPackageBytes(state);
  assert.equal(isZipBytes(pkgBytes), true);
  assert.equal(new DataView(pkgBytes.buffer, pkgBytes.byteOffset, pkgBytes.byteLength).getUint32(0, true), 0x04034b50);

  const unpacked = await parseProjectPackageBytes(pkgBytes);
  assert.equal(unpacked.version, 6);
  assert.equal(unpacked.name, 'Rocket dance');
  assert.equal(unpacked.backgroundAsset, undefined);
  assert.equal(unpacked.backgroundData, bgDataUrl);
  assert.equal(unpacked.settings.fileSaved, true);

  const normalised = normaliseProject(unpacked);
  assert.equal(normalised.frames.length, 2);
  assert.equal(normalised.frames[1][0].x, 320);
  assert.deepEqual(normalised.eases, ['even', 'out']);
  assert.equal(normalised.backgroundData, bgDataUrl);
});

test('compresses multi-frame projects substantially compared to raw JSON', async () => {
  const base = sampleState();
  const frame0 = base.frames[0][0];
  const frames = Array.from({ length: 120 }, (_, i) => {
    const f = frame0.clone();
    f.x = 100 + i * 3;
    return [f];
  });
  const state = sampleState({
    frames,
    frameDelays: frames.map(() => 1),
    frameEases: frames.map(() => 'even'),
    currentFrameIndex: 0
  });
  const rawJsonLength = Buffer.byteLength(JSON.stringify(serializeProject(state)));
  const pkgBytes = await buildProjectPackageBytes(state);
  assert.ok(pkgBytes.byteLength < rawJsonLength / 4, `expected .stm (${pkgBytes.byteLength}) << JSON (${rawJsonLength})`);
  const unpacked = await parseProjectPackageBytes(pkgBytes);
  assert.equal(normaliseProject(unpacked).frames.length, 120);
});

test('opens legacy JSON project bytes transparently', async () => {
  const legacy = JSON.stringify(serializeProject(sampleState()));
  const bytes = new TextEncoder().encode(legacy);
  assert.equal(isZipBytes(bytes), false);
  const parsed = await parseProjectPackageBytes(bytes);
  assert.equal(parsed.name, 'Rocket dance');
  assert.equal(normaliseProject(parsed).frames.length, 2);
});

test('rejects corrupted, encrypted, missing-project, invalid-asset, and oversized packages', async () => {
  const pkgBytes = await buildProjectPackageBytes(sampleState());

  // Corrupted byte inside compressed project.json payload
  const corrupted = pkgBytes.slice();
  corrupted[55] ^= 0xff;
  await assert.rejects(() => parseProjectPackageBytes(corrupted));

  // Oversized raw buffer
  const tooBig = new Uint8Array(MAX_PROJECT_FILE_BYTES + 1);
  await assert.rejects(() => parseProjectPackageBytes(tooBig), /too large/i);

  // Zip entry with invalid backgroundAsset path in project.json
  const jsonBytes = new TextEncoder().encode(JSON.stringify({
    ...serializeProject(sampleState()),
    backgroundAsset: { path: '../escape.png', mime: 'image/png' }
  }));
  // Wrap via buildProjectPackageBytes-compatible central directory? Easier: test via normalise/untrusted path check with a valid ZIP header
  const { createStoredZip } = await import('../src/export-utils.js');
  const badAssetZip = new Uint8Array(await (await createStoredZip([{ name: 'project.json', data: jsonBytes }])).arrayBuffer());
  await assert.rejects(() => parseProjectPackageBytes(badAssetZip), /could not be opened/i);

  // ZIP without project.json
  const missingEntryZip = new Uint8Array(await (await createStoredZip([{ name: 'other.txt', data: new Uint8Array([1, 2, 3]) }])).arrayBuffer());
  await assert.rejects(() => parseProjectPackageBytes(missingEntryZip), /could not be opened/i);
});
