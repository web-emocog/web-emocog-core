const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { createPreview, hasUsablePreview } = require('../stimuli/media-preview');
const quality = require('../../shared/protocol-quality');
const { inspectProtocolStimuli } = require('../stimuli/protocol-availability');
const { publicProtocolDefinition } = require('../stimuli/public-projection');

async function fixture(t, stream, duration = '0.040000') {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'wecog-186-timing-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const source = JSON.stringify({ streams: [{ codec_type: 'video', width: 32, height: 32, ...stream }],
    format: { duration } });
  await fs.writeFile(path.join(root, 'source'), source);
  const probe = path.join(root, 'probe');
  const encoder = path.join(root, 'encoder');
  await fs.writeFile(probe, '#!/usr/bin/env node\nconst fs=require("fs");fs.writeFileSync(__filename+".args",JSON.stringify(process.argv.slice(2)));process.stdout.write(fs.readFileSync(process.argv.at(-1)));\n', { mode: 0o700 });
  await fs.writeFile(encoder, '#!/usr/bin/env node\nrequire("fs").writeFileSync(process.argv.at(-1),Buffer.from([255,216,255,217]));\n', { mode: 0o700 });
  return { root, source, probe, options: { ffprobeBin: probe, ffmpegBin: encoder,
    maxConcurrent: 2, maxDimension: 480, timeoutMs: 5000, resourceLimits: false } };
}

for (const [mime, codec] of [['image/jpeg', 'mjpeg'], ['image/png', 'png'], ['image/bmp', 'bmp']]) {
  test(`#186 one decoded ${mime} frame has no animation duration, including the reported 40 ms demux timestamp`, async t => {
    const f = await fixture(t, { codec_name: codec, nb_read_frames: '1' });
    const sha = createHash('sha256').update(f.source).digest('hex');
    const before = { mime_type: mime, content_path: 'source', sha256: sha };
    const preview = await createPreview(before, f.root, f.options);
    assert.equal(preview.info.duration_ms, 0);
    assert.equal(preview.info.frame_count, 1);
    assert.equal(preview.info.animated, false);
    assert.equal(preview.info.image_decode_version, 'image_decode.v2');
    const args = JSON.parse(await fs.readFile(f.probe + '.args', 'utf8'));
    assert.ok(args.includes('-count_frames'));
    assert.ok(args.includes('stream=codec_type,codec_name,width,height,nb_read_frames:format=duration'));
    assert.equal(args.includes('mjpeg'), mime === 'image/jpeg', 'count JPEG frames independently of the stored extension');
    const version = { ...before, id: '00000000-0000-4000-8000-000000000186', stimulus_id: 31,
      preview_status: preview.status, preview_path: preview.path,
      media_info: { ...preview.info, validated_sha256: sha } };
    const definition = { version: 'v2', blocks: [{ id: 'passive', type: 'passive',
      content: { useRT: false, responseMode: 'none', validTime: { schemaVersion: 'passive_valid_time.v1',
        enabled: true, maxExtensionRatio: .5, minSegmentMs: 1000 } },
      trials: [{ stimulusId: 31, duration: 180000 }] }],
    mediaManifest: { 31: { versionId: version.id, sha256: sha, sizeBytes: f.source.length,
      mimeType: mime, media_info: preview.info } } };
    const queryable = { query: async sql => {
      if (sql.includes('FROM stimulus_versions')) return { rows: [version] };
      assert.match(sql, /FROM stimuli/);
      return { rows: [{ id: 31, project_id: 1, name: 'Synthetic still', mime_type: mime }] };
    } };
    const report = await inspectProtocolStimuli(queryable, 1, definition, { uploadsRoot: f.root });
    assert.equal(report.ok, true, JSON.stringify(report.unavailable));
    const { inspectProtocolPreflight } = await import('../../shared/protocol-preflight.mjs');
    assert.equal(inspectProtocolPreflight(definition, { mediaReport: report }).ok, true);
    const projected = publicProtocolDefinition(definition);
    assert.equal(quality.validate(projected), true, 'participant QC must accept the same verified still');
    assert.deepEqual(projected.mediaManifest[31].media_info, { codec, duration_ms: 0, frame_count: 1, animated: false });
    assert.doesNotMatch(JSON.stringify(projected), /image_decode|content_path|intrinsic_width/);
    assert.equal(await fs.readFile(path.join(f.root, 'source'), 'utf8'), f.source);
  });
}

test('#186 animation and multi-frame JPEG cannot gain static eligibility from normalization', async t => {
  for (const [mime, codec, count] of [['image/png', 'apng', '1'], ['image/png', 'png', '2'], ['image/jpeg', 'mjpeg', '2']]) {
    const f = await fixture(t, { codec_name: codec, nb_read_frames: count });
    const preview = await createPreview({ mime_type: mime, content_path: 'source' }, f.root, f.options);
    assert.equal(preview.info.animated, true);
    assert.equal(preview.info.frame_count, Number(count));
    assert.equal(preview.info.duration_ms, 40);
    assert.equal(quality.eligiblePassiveValidTimeTrial({ stimulusId: 31 }, { mimeType: mime, ...preview.info }), false);
  }
});

test('#186 an uncounted, malformed, or mismatched image cannot receive verified still facts', async t => {
  for (const count of [undefined, 'N/A', '0', '-1', '1.5', 'Infinity']) {
    const f = await fixture(t, { codec_name: 'mjpeg', nb_read_frames: count });
    await assert.rejects(createPreview({ mime_type: 'image/jpeg', content_path: 'source' }, f.root, f.options),
      { code: 'media_decode_failed' });
  }
  const f = await fixture(t, { codec_name: 'h264', nb_read_frames: '1' });
  await assert.rejects(createPreview({ mime_type: 'image/jpeg', content_path: 'source' }, f.root, f.options),
    { code: 'media_codec_unsupported' });
});

test('#186 old v1 checks are refreshed only when static verification is requested', async t => {
  const f = await fixture(t, { codec_name: 'mjpeg', nb_read_frames: '1' });
  await fs.writeFile(path.join(f.root, 'poster.jpg'), 'synthetic poster');
  const version = { mime_type: 'image/jpeg', sha256: 'same-bytes', preview_status: 'ready', preview_path: 'poster.jpg',
    media_info: { validated_sha256: 'same-bytes', codec: 'mjpeg', duration_ms: 40, image_decode_version: 'image_decode.v1' } };
  assert.equal(await hasUsablePreview(version, f.root), true);
  assert.equal(await hasUsablePreview(version, f.root, { requireCurrentImageDecode: true }), false);
  const checked = { ...version, media_info: { ...version.media_info, image_decode_version: 'image_decode.v2',
    duration_ms: 0, frame_count: 1, animated: false } };
  assert.equal(await hasUsablePreview(checked, f.root, { requireCurrentImageDecode: true }), true);
});

test('#186 video keeps its measured duration and does not trigger the still-frame counting path', async t => {
  const f = await fixture(t, { codec_name: 'h264' }, '1.500000');
  const preview = await createPreview({ mime_type: 'video/mp4', content_path: 'source' }, f.root, f.options);
  assert.equal(preview.info.duration_ms, 1500);
  for (const key of ['image_decode_version', 'frame_count', 'animated']) assert.equal(Object.hasOwn(preview.info, key), false);
  assert.equal(JSON.parse(await fs.readFile(f.probe + '.args', 'utf8')).includes('-count_frames'), false);
});
