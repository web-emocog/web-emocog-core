/**
 * Конфигурация API (Фаза 2).
 * В проде только HTTPS; в запросах не должно быть PII (см. README).
 */
require('../load-env');
const { ingestBodyBytes } = require('../../shared/session-delivery-limits');
const DEFAULT_JWT_SECRET = 'dev-secret-change-in-production-min-32';
const nodeEnv = process.env.NODE_ENV || 'development';
const rateLimitStore = process.env.RATE_LIMIT_STORE || (nodeEnv === 'production' ? 'postgres' : 'memory');
if (!['postgres', 'memory'].includes(rateLimitStore) || (nodeEnv === 'production' && rateLimitStore !== 'postgres')) {
  throw new Error('Production request protection requires RATE_LIMIT_STORE=postgres');
}
const jwtSecret = process.env.JWT_SECRET || DEFAULT_JWT_SECRET;
const path = require('path');

function csv(value) {
  return String(value || '')
    .split(',')
    .map(item => item.trim())
    .filter(Boolean);
}

function nonNegativeInt(value, fallback) {
  const parsed = Number.parseInt(value, 10);
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : fallback;
}

function positiveInt(value, fallback, max = Number.MAX_SAFE_INTEGER) {
  const parsed = Number.parseInt(value, 10);
  return Number.isInteger(parsed) && parsed > 0 && parsed <= max ? parsed : fallback;
}

const requestTimeoutMs = positiveInt(
  process.env.HTTP_REQUEST_TIMEOUT_MS,
  120_000,
  600_000
);
const headersTimeoutMs = Math.min(
  positiveInt(process.env.HTTP_HEADERS_TIMEOUT_MS, 30_000, 120_000),
  requestTimeoutMs
);

if (
  nodeEnv === 'production' &&
  (
    !process.env.JWT_SECRET ||
    process.env.JWT_SECRET === DEFAULT_JWT_SECRET ||
    process.env.JWT_SECRET.length < 32
  )
) {
  throw new Error(
    'JWT_SECRET: в production (NODE_ENV=production) задайте в apps/api/.env уникальную строку ≥32 символов. ' +
      'Нельзя оставлять пустым, значение по умолчанию из примера или короче 32 символов.'
  );
}

module.exports = {
  nodeEnv,
  port: positiveInt(process.env.PORT, 3000, 65_535),
  database: {
    url: process.env.DATABASE_URL || 'postgres://localhost:5432/emocog',
    poolMax: positiveInt(process.env.DB_POOL_MAX, 20, 200),
    idleTimeoutMs: positiveInt(process.env.DB_IDLE_TIMEOUT_MS, 30_000, 300_000),
    connectionTimeoutMs: positiveInt(
      process.env.DB_CONNECTION_TIMEOUT_MS,
      2_000,
      60_000
    ),
    statementTimeoutMs: positiveInt(
      process.env.DB_STATEMENT_TIMEOUT_MS,
      60_000,
      600_000
    ),
    bulkInsertBatchSize: positiveInt(
      process.env.DB_BULK_INSERT_BATCH_SIZE,
      100,
      1_000
    ),
  },
  jwt: {
    secret: jwtSecret,
    expiresIn: process.env.JWT_EXPIRES_IN || '1h',
    ingestExpiresIn: process.env.INGEST_TOKEN_EXPIRES_IN || '15m',
    staffIssuer: 'wecog-api',
    staffAudience: 'wecog-staff',
  },
  auth: {
    staffCookieName: process.env.STAFF_SESSION_COOKIE || 'wecog_staff_session',
  },
  /** Production fails closed if TLS/proxy forwarding is not configured correctly. */
  forceHttps: nodeEnv === 'production' || process.env.FORCE_HTTPS === 'true',
  http: {
    trustProxyHops: nonNegativeInt(process.env.TRUST_PROXY_HOPS, 0),
    requestTimeoutMs,
    headersTimeoutMs,
    keepAliveTimeoutMs: positiveInt(
      process.env.HTTP_KEEP_ALIVE_TIMEOUT_MS,
      5_000,
      60_000
    ),
    shutdownGraceMs: positiveInt(
      process.env.SHUTDOWN_GRACE_MS,
      30_000,
      120_000
    ),
    maxHeadersCount: positiveInt(process.env.HTTP_MAX_HEADERS_COUNT, 100, 1_000),
    corsOrigins: csv(process.env.CORS_ORIGINS || (
      nodeEnv === 'production'
        ? 'https://wecog.ru'
        : 'http://localhost:3000,http://localhost:4173,http://localhost:8080,http://127.0.0.1:4173,http://127.0.0.1:8080'
    )),
    bodyLimits: {
      auth: process.env.AUTH_BODY_LIMIT || '32kb',
      ingest: process.env.INGEST_BODY_LIMIT || ingestBodyBytes,
      default: process.env.DEFAULT_BODY_LIMIT || '256kb',
    },
    rateLimits: {
      auth: positiveInt(process.env.AUTH_RATE_LIMIT_PER_MINUTE, 20),
      ingest: positiveInt(process.env.INGEST_RATE_LIMIT_PER_MINUTE, 60),
      media: positiveInt(process.env.MEDIA_RATE_LIMIT_PER_MINUTE, 1200),
      default: positiveInt(process.env.DEFAULT_RATE_LIMIT_PER_MINUTE, 600),
    },
    rateLimitStore,
  },
  storage: {
    uploadsRoot: path.resolve(
      process.env.UPLOADS_ROOT || path.join(__dirname, '..', 'uploads')
    ),
    maxUploadBytes: positiveInt(process.env.MAX_UPLOAD_BYTES, 50 * 1024 * 1024),
    preview: {
      ffmpegBin: process.env.FFMPEG_BIN || 'ffmpeg',
      ffprobeBin: process.env.FFPROBE_BIN || 'ffprobe',
      maxDimension: positiveInt(process.env.MEDIA_PREVIEW_DIMENSION, 480, 960),
      timeoutMs: positiveInt(process.env.MEDIA_PREVIEW_TIMEOUT_MS, 10_000, 30_000),
      maxConcurrent: positiveInt(process.env.MEDIA_PREVIEW_CONCURRENCY, 2, 4),
    },
    conversion: {
      maxDocumentBytes: positiveInt(process.env.MAX_DOCUMENT_BYTES, 50 * 1024 * 1024),
      maxPages: positiveInt(process.env.MAX_DOCUMENT_PAGES, 100, 500),
      timeoutMs: positiveInt(process.env.DOCUMENT_CONVERSION_TIMEOUT_MS, 45_000, 300_000),
      dpi: positiveInt(process.env.DOCUMENT_CONVERSION_DPI, 150, 300),
      maxConcurrent: positiveInt(process.env.DOCUMENT_CONVERSION_CONCURRENCY, 2, 16),
      libreOfficeBin: process.env.LIBREOFFICE_BIN || 'soffice',
      pdfInfoBin: process.env.PDFINFO_BIN || 'pdfinfo',
      pdfToPpmBin: process.env.PDFTOPPM_BIN || 'pdftoppm',
    },
  },
  release: {
    version: process.env.RELEASE_VERSION || 'development',
    sha: process.env.RELEASE_SHA || 'unknown',
  },
};
