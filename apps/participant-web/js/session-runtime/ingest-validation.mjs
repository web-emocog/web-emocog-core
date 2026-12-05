import { INGEST_ROOT_FIELDS, INGEST_FIELD_NAMES } from './ingest-validation-fields.mjs?v=20261204-capacity1';

const roots = new Set(INGEST_ROOT_FIELDS);
const fields = new Set(INGEST_FIELD_NAMES);
const rejectionCodes = new Set(['payload_schema_invalid', 'pii_forbidden', 'valid_time_not_declared',
    'survey_response_not_declared', 'rt_analyzer_input_limit']);
const keywords = new Set(['additionalProperties', 'anyOf', 'const', 'contract', 'enum', 'format',
    'maxDepth', 'maxItems', 'maxLength', 'maxProperties', 'pattern', 'pii', 'range', 'rawMedia', 'required', 'string', 'type']);

export function validationPath(value) {
    if (typeof value !== 'string' || value.length > 512 || !value.startsWith('/')) return '/';
    return value.split('/').slice(0, 14).map((part, index) => {
        if (!index) return '';
        if (index === 1) return roots.has(part) ? part : '*';
        return fields.has(part) || (/^(?:0|[1-9]\d{0,3})$/.test(part) && Number(part) < 5000) ? part : '*';
    }).join('/');
}

// Kept beside the local upload state, never inserted into a SessionFeature or event.
export function ingestValidationDiagnostics(status, body) {
    if (status !== 422 || !rejectionCodes.has(body?.code)) return null;
    const list = Array.isArray(body.errors) ? body.errors : [];
    return { code: body.code, errors: list.slice(0, 20).map(item => ({
        path: validationPath(item?.path), keyword: keywords.has(item?.keyword) ? item.keyword : 'invalid'
    })), truncated: body.truncated === true || list.length > 20 };
}
