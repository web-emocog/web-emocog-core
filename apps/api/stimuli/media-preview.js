const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { runNativeProcess } = require('../security/native-process');
const config = require('../config');
const { resolveReadableServerOwnedUploadPath } = require('../security/upload-paths');
const { HttpError } = require('../security/http-error');
const { trackPreviewArtifact } = require('./write-artifacts');
const { previewBudget, accountObject, assertDiskSpace } = require('./storage-quotas');
const { readStoragePolicy } = require('../config/storage-policy');
const IMAGE_DECODE_VERSION = 'image_decode.v2';
const staticImageMimes = new Set(['image/png', 'image/jpeg', 'image/bmp']);
const staticImageCodecs = { 'image/png': 'png', 'image/jpeg': 'mjpeg', 'image/bmp': 'bmp' };

let active = 0;
const pending = new Map();

async function runMediaTool(command, args, timeoutMs, options = {}) {
  try {
    const result = await runNativeProcess(command, args, { timeoutMs, resourceLimits: options.resourceLimits !== false });
    return result.stdout;
  } catch (error) {
    if (error.code === 'timeout') throw new HttpError(504, 'Media inspection timed out', 'media_preview_timeout');
    if (error.code === 'output_limit') throw new HttpError(422, 'Media metadata exceeds limits', 'media_metadata_oversized');
    if (error.code === 'unavailable') throw new HttpError(503, 'Media preview tool is unavailable', 'media_preview_unavailable');
    throw new HttpError(422, 'Media cannot be decoded', 'media_decode_failed');
  }
}

async function createPreview(version, uploadsRoot, options = config.storage.preview) {
  if (!/^(image|video|audio)\//.test(version.mime_type)) return { status: 'unsupported', info: {} };
  if (active >= options.maxConcurrent) throw new HttpError(503, 'Media preview is busy; retry', 'media_preview_busy');
  active += 1;
  let temporary;
  try {
    const input = await resolveReadableServerOwnedUploadPath(uploadsRoot, version.content_path);
    if (!input.ok) throw new HttpError(422, 'Media is unavailable', input.code);
    const inspectImage = staticImageMimes.has(version.mime_type);
    const raw = await runMediaTool(options.ffprobeBin, ['-v', 'error', '-protocol_whitelist', 'file,pipe',
      ...(inspectImage ? ['-count_frames', '-threads', '1', '-max_alloc', '67108864'] : []),
      // image2 can treat a .jpg file containing several JPEG frames as one packet.
      ...(version.mime_type === 'image/jpeg' ? ['-f', 'mjpeg'] : []),
      '-show_entries', 'stream=codec_type,codec_name,width,height,nb_read_frames:format=duration', '-of', 'json', input.absolutePath], options.timeoutMs, options);
    let metadata;
    try { metadata = JSON.parse(raw); } catch (_) { throw new HttpError(422, 'Invalid media metadata', 'media_decode_failed'); }
    if (version.mime_type.startsWith('audio/')) {
      const audio = (metadata.streams || []).find(item => item.codec_type === 'audio');
      const duration = Number(metadata.format?.duration);
      if (!audio || !(duration > 0)) throw new HttpError(422, 'Audio cannot be decoded', 'media_decode_failed');
      await runMediaTool(options.ffmpegBin, ['-nostdin', '-v', 'error', '-xerror', '-max_alloc', '67108864',
        '-protocol_whitelist', 'file,pipe', '-threads', '1', '-i', input.absolutePath,
        '-map', '0:a:0', '-t', '1', '-f', 'null', '-'], options.timeoutMs, options);
      return { status: 'unsupported', info: { validated_sha256: version.sha256,
        codec: audio.codec_name, duration_ms: Math.round(duration * 1000) } };
    }
    const stream = (metadata.streams || []).find(item => item.codec_type === 'video');
    if (version.mime_type.startsWith('video/')) {
      const codecs = version.mime_type === 'video/mp4' ? ['h264', 'av1', 'vp9'] : ['vp8', 'vp9', 'av1'];
      if (!codecs.includes(stream?.codec_name)) throw new HttpError(422, 'Use H.264 MP4 or VP8/VP9 WebM', 'media_codec_unsupported');
    }
    const width = Number(stream?.width);
    const height = Number(stream?.height);
    if (!(width > 0 && height > 0 && width * height <= 32_000_000)) {
      throw new HttpError(422, 'Media dimensions exceed limits', 'media_dimensions_invalid');
    }
    let imageFrames;
    let stillImage = false;
    if (inspectImage) {
      imageFrames = Number(stream?.nb_read_frames);
      if (!Number.isSafeInteger(imageFrames) || imageFrames < 1) {
        throw new HttpError(422, 'Image frame count could not be verified', 'media_decode_failed');
      }
      const codecMatches = stream.codec_name === staticImageCodecs[version.mime_type];
      if (metadata.streams.length !== 1 || (!codecMatches && !(version.mime_type === 'image/png' && stream.codec_name === 'apng'))) {
        throw new HttpError(422, 'Image codec does not match its format', 'media_codec_unsupported');
      }
      stillImage = codecMatches && imageFrames === 1;
    }
    const directory = path.join(uploadsRoot, 'previews');
    await fs.promises.mkdir(directory, { recursive: true, mode: 0o700 });
    temporary = path.join(directory, `${crypto.randomUUID()}.jpg`);
    await options.onArtifact?.(path.relative(uploadsRoot, temporary));
    await runMediaTool(options.ffmpegBin, ['-nostdin', '-v', 'error', '-xerror', '-max_alloc', '67108864',
      '-protocol_whitelist', 'file,pipe', '-threads', '1', '-i', input.absolutePath,
      '-map', '0:v:0', '-frames:v', '1', '-an', '-sn', '-threads', '1',
      '-vf', `scale=w='min(${options.maxDimension},iw)':h='min(${options.maxDimension},ih)':force_original_aspect_ratio=decrease`,
      '-q:v', '4', '-f', 'image2', temporary], options.timeoutMs, options);
    const stat = await fs.promises.stat(temporary);
    if (!stat.size || stat.size > 2 * 1024 * 1024) throw new HttpError(422, 'Preview exceeds limits', 'media_preview_oversized');
    const duration = Number(metadata.format?.duration);
    const result = { status: 'ready', path: path.relative(uploadsRoot, temporary), bytes: stat.size,
      info: { intrinsic_width: width, intrinsic_height: height, codec: String(stream.codec_name || '').slice(0, 64),
        ...(inspectImage ? { image_decode_version: IMAGE_DECODE_VERSION, frame_count: imageFrames, animated: !stillImage } : {}),
        // Image demuxers can assign one still frame a nominal duration (e.g. JPEG: 40 ms).
        // Normalize only after decoding exactly one frame of the expected image codec.
        ...(stillImage ? { duration_ms: 0 }
          : Number.isFinite(duration) && duration >= 0 ? { duration_ms: Math.round(duration * 1000) } : {}) } };
    temporary = null;
    return result;
  } finally {
    if (temporary) await fs.promises.unlink(temporary).catch(() => {});
    active -= 1;
  }
}

async function hasUsablePreview(version, uploadsRoot, { requireCurrentImageDecode = false } = {}) {
  if (!version || version.media_info?.validated_sha256 !== version.sha256) return false;
  // A legacy poster may have the right SHA but obsolete or absent decoder facts.
  if (requireCurrentImageDecode && staticImageMimes.has(version.mime_type)
    && version.media_info?.image_decode_version !== IMAGE_DECODE_VERSION) return false;
  if (version.preview_status === 'unsupported') return true;
  return version.preview_status === 'ready'
    && (await resolveReadableServerOwnedUploadPath(uploadsRoot, version.preview_path)).ok;
}

async function ensurePreview(queryable, version, uploadsRoot, options = {}) {
  if (await hasUsablePreview(version, uploadsRoot, options)) return version;
  if (pending.has(version.id)) return pending.get(version.id);
  const task = (async () => {
    // Audio is still decoded and quota-locked, but does not create a poster.
    const policy = /^audio\//.test(version.mime_type) ? { ...readStoragePolicy(), previewBytes: 0 } : undefined;
    await previewBudget(queryable, version, policy, uploadsRoot);
    await assertDiskSpace(queryable, uploadsRoot);
    let preview;
    try { preview = await createPreview(version, uploadsRoot); }
    catch (error) {
      if (error.code === 'media_preview_busy') throw error;
      preview = { status: 'failed', info: { preview_error: error.code || 'media_preview_failed' } };
    }
    return persistPreview(queryable, version, uploadsRoot, preview);
  })();
  pending.set(version.id, task);
  try { return await task; } finally { pending.delete(version.id); }
}

async function persistPreview(queryable, version, uploadsRoot, preview) {
  if (preview.status === 'ready') preview.info.validated_sha256 = version.sha256;
  trackPreviewArtifact(queryable, uploadsRoot, preview.path);
  try {
    if (preview.path) {
      const organizationId = await previewBudget(queryable, version, undefined, uploadsRoot);
      await accountObject(queryable, organizationId, preview.path, preview.bytes, undefined, uploadsRoot);
    }
    const result = await queryable.query(`UPDATE stimulus_versions
      SET preview_path = $1, preview_status = $2, media_info = $3::jsonb WHERE id = $4 RETURNING *`,
    [preview.path || null, preview.status, JSON.stringify(preview.info), version.id]);
    if (!result.rows[0]) throw new HttpError(409, 'Stimulus version is no longer available', 'stimulus_version_changed');
    return result.rows[0];
  } catch (error) {
    if (preview.path) await fs.promises.unlink(path.join(uploadsRoot, preview.path)).catch(() => {});
    throw error;
  }
}

async function ensurePlayableVersion(queryable, version, uploadsRoot, options = {}) {
  // Documents must become image slides before they can enter a participant protocol.
  if (!/^(image|video|audio)\//.test(version.mime_type)) {
    throw new HttpError(422, 'Convert documents to slides before publication', 'media_presentation_unsupported');
  }
  const inspected = await ensurePreview(queryable, version, uploadsRoot, options);
  if (inspected.preview_status !== 'ready' && !(version.mime_type.startsWith('audio/')
      && inspected.preview_status === 'unsupported' && inspected.media_info?.validated_sha256 === version.sha256)) {
    const code = inspected.media_info?.preview_error || 'media_decode_failed';
    const status = code === 'media_preview_unavailable' ? 503 : code === 'media_preview_timeout' ? 504 : 422;
    throw new HttpError(status,
      'Media cannot be decoded; upload a playable image, MP4 or WebM file', code);
  }
  return inspected;
}

module.exports = { runMediaTool, createPreview, persistPreview, hasUsablePreview, ensurePreview, ensurePlayableVersion };
