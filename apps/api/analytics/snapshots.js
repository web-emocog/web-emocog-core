const crypto = require('crypto');
const { withTransaction } = require('../db/transaction');
const { HttpError } = require('../security/http-error');
const { METRIC_CATALOG } = require('./query');
const { sessionVersion, resolveProtocolVersion } = require('./protocol-versions');

const ANALYTICS_BACKEND_VERSION = 'analytics-api-1.3.0';
const QC_RULES_VERSION = 'qc-rules-1.1.0';
const MAX_SNAPSHOT_INPUT_BYTES = 64 * 1024 * 1024;

function stableJson(value) {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${stableJson(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

function sha256(value) {
  return `sha256:${crypto.createHash('sha256').update(stableJson(value)).digest('hex')}`;
}

function protocolVersion(definition) {
  return String(definition?.version || definition?.schemaVersion || '1.0.0');
}

function normalizeStimulusId(value) {
  return String(value == null ? '' : value).replace(/^api:/, '');
}

function protocolBlocks(definition) {
  return Array.isArray(definition?.blocks) ? definition.blocks : [];
}

function collectProtocolOptions(definition) {
  const blocks = [];
  const stimuli = new Map();
  const aois = [];
  const conditions = new Set();
  protocolBlocks(definition).forEach((block, blockIndex) => {
    const blockId = String(block?.id || `block-${blockIndex + 1}`);
    blocks.push({
      id: blockId,
      hasTrials: Boolean(block?.trials?.length || block?.content?.trials?.length),
      name_ru: block?.title || block?.label || block?.content?.title || `Блок ${blockIndex + 1}`,
      name_en: block?.title_en || block?.label_en || block?.content?.title_en || block?.title || block?.label || `Block ${blockIndex + 1}`,
    });
    const config = block?.blockConfig || block?.content || {};
    const trials = Array.isArray(block?.trials) ? block.trials : (block?.content?.trials || []);
    trials.forEach(trial => { if (trial?.condition) conditions.add(String(trial.condition)); });
    const ids = [
      ...trials.map(trial => trial?.stimulusId),
      ...(Array.isArray(block?.params?.stimuli_ids) ? block.params.stimuli_ids : []),
      ...Object.keys(config.aoiDefinitions || {}),
    ].filter(value => value != null && String(value).trim());
    ids.forEach(value => {
      const id = normalizeStimulusId(value);
      if (!stimuli.has(`${blockId}:${id}`)) {
        stimuli.set(`${blockId}:${id}`, {
          id,
          blockId,
          name_ru: id,
          name_en: id,
        });
      }
    });
    Object.entries(config.aoiDefinitions || {}).forEach(([stimulusRef, definitions]) => {
      const stimulusId = normalizeStimulusId(stimulusRef);
      (Array.isArray(definitions) ? definitions : []).forEach((aoi, index) => {
        if (!aoi || typeof aoi !== 'object') return;
        aois.push({
          id: String(aoi.id || `${blockId}-${stimulusId}-aoi-${index + 1}`),
          stimulusId,
          blockId,
          name_ru: aoi.name || `AOI ${index + 1}`,
          name_en: aoi.name_en || aoi.name || `AOI ${index + 1}`,
        });
      });
    });
  });
  const comparisons = Array.isArray(definition?.analyticsPlan?.comparisons)
    ? definition.analyticsPlan.comparisons
      .filter(item => item && item.id)
      .map(item => ({
        id: String(item.id),
        name_ru: item.name_ru || item.name || String(item.id),
        name_en: item.name_en || item.name || String(item.id),
        factorIds: Array.isArray(item.factorIds) ? item.factorIds.map(String) : [],
        contrastIds: Array.isArray(item.contrastIds) ? item.contrastIds.map(String) : [],
        groupIds: Array.isArray(item.groupIds) ? item.groupIds.map(String) : [],
      }))
    : [];
  return {
    blocks,
    stimuli: Array.from(stimuli.values()),
    aois,
    groups: [],
    conditions: [...conditions].map(id => ({ id, name_ru: id, name_en: id })),
    comparisons,
  };
}

function gazeSummary(features) {
  const summary = features?.gaze_analytics?.summary;
  return summary && typeof summary === 'object' ? summary : null;
}

function sessionMatchesQuery(row, query) {
  const filters = query.filters;
  const reasons = [];
  if (query.comparison?.design === 'independent') {
    const cohort = [...query.comparison.referenceParticipantIds, ...query.comparison.comparisonParticipantIds];
    if (!cohort.includes(String(row.participant_key || row.participant_id))) reasons.push('comparison_participant_filter');
  }
  if ((/^(publication|invitation):/.test(query.protocolVersion) || query.protocolVersion === 'legacy')
    && sessionVersion(row) !== query.protocolVersion) reasons.push('protocol_version_filter');
  const idMatches = !filters.sessionIds.length || filters.sessionIds.some(value => (
    String(value) === String(row.id) || String(value) === String(row.session_id)
  ));
  if (!idMatches) reasons.push('session_filter');
  if (filters.participantIds.length && !filters.participantIds.some(value => String(value) === String(row.participant_id))) {
    reasons.push('participant_filter');
  }
  if (!filters.includeIncompleteSessions && (!row.stopped_at || row.features_payload?.experimentMeta?.protocolTermination)) reasons.push('incomplete_session');
  const validity = String(row.qc_validity || 'not_computed').toLowerCase();
  if (filters.qcMode === 'valid_only' && validity !== 'valid') reasons.push('qc_not_valid');
  if (filters.qcMode === 'valid_and_borderline' && !['valid', 'borderline'].includes(validity)) {
    reasons.push('qc_below_borderline');
  }
  if (filters.dateFrom && (!row.started_at || new Date(row.started_at) < new Date(filters.dateFrom))) {
    reasons.push('date_before_range');
  }
  if (filters.dateTo && (!row.started_at || new Date(row.started_at) > new Date(filters.dateTo))) {
    reasons.push('date_after_range');
  }
  if ((row.features_outside_date && (filters.dateFrom || filters.dateTo))
    || (row.features_outside_version && reasons.includes('protocol_version_filter'))) return reasons;
  const gaze = gazeSummary(row.features_payload);
  if (filters.minValidFraction != null) {
    if (!gaze || !Number.isFinite(gaze.validFraction)) reasons.push('gaze_valid_fraction_missing');
    else if (gaze.validFraction < filters.minValidFraction) reasons.push('gaze_valid_fraction_below_threshold');
  }
  if (filters.minSignalConfidence != null) {
    if (!gaze || !Number.isFinite(gaze.meanConfidence)) reasons.push('gaze_confidence_missing');
    else if (gaze.meanConfidence < filters.minSignalConfidence) reasons.push('gaze_confidence_below_threshold');
  }
  if (filters.deviceClasses.length) {
    const device = row.features_payload?.meta?.tech?.deviceClass
      || row.features_payload?.meta?.tech?.device
      || null;
    if (!device || !filters.deviceClasses.includes(String(device))) reasons.push('device_filter');
  }
  if (filters.groupIds.length) reasons.push('group_or_condition_not_configured');
  if (filters.conditionIds.length && !(row.features_payload?.cognitiveResults || []).some(trial => filters.conditionIds.map(String).includes(String(trial.condition)))) reasons.push('condition_filter');
  if (filters.blockIds.length || filters.stimulusIds.length) {
    const presentations = Array.isArray(row.features_payload?.gaze_analytics?.presentations)
      ? row.features_payload.gaze_analytics.presentations
      : [];
    const hasPresentation = presentations.some(presentation => {
      const blockOk = !filters.blockIds.length
        || filters.blockIds.some(value => String(value) === String(presentation.blockId));
      const stimulusOk = !filters.stimulusIds.length
        || filters.stimulusIds.some(value => normalizeStimulusId(value) === normalizeStimulusId(presentation.stimulusId));
      return blockOk && stimulusOk;
    });
    const hasTaskTrial = (row.features_payload?.cognitiveResults || []).some(trial => {
      const blockOk = !filters.blockIds.length || filters.blockIds.some(value => String(value) === String(trial?.blockId));
      const stimulusOk = !filters.stimulusIds.length || filters.stimulusIds.some(value => normalizeStimulusId(value) === normalizeStimulusId(trial?.stimulusId));
      return blockOk && stimulusOk;
    });
    if (!hasPresentation && !hasTaskTrial) reasons.push('requested_gaze_presentation_missing');
  }
  return reasons;
}

async function loadProtocol(queryable, projectId, protocolId) {
  const result = await queryable.query(
    `SELECT id, project_id, name, definition, updated_at
     FROM protocols
     WHERE id = $1 AND project_id = $2`,
    [protocolId, projectId]
  );
  return result.rows[0] || null;
}

async function loadCandidateSessions(queryable, projectId, protocolId,
    { lock = false, includedIds = null, refs = null, featureRef = null, dateFrom = null, dateTo = null, version = null } = {}) {
  const dateMatches = 'COALESCE(($7::timestamptz IS NULL OR s.started_at >= $7) AND ($8::timestamptz IS NULL OR s.started_at <= $8), FALSE)';
  const versionMatches = "($9::text IS NULL OR $9 = CASE WHEN i.publication_version IS NOT NULL THEN 'publication:' || i.publication_version WHEN s.invitation_id IS NOT NULL THEN 'invitation:' || s.invitation_id ELSE 'legacy' END)";
  const includeFeatures = `(($5::text IS NULL OR s.id::text = $5 OR s.session_id::text = $5) AND ${dateMatches} AND ${versionMatches})`;
  const result = await queryable.query(
    `WITH candidates AS MATERIALIZED (
       SELECT s.* FROM sessions s
       WHERE s.project_id = $1 AND s.protocol_id = $2
         AND ($3::integer[] IS NULL OR s.id = ANY($3))
         AND ($4::text[] IS NULL OR s.id::text = ANY($4) OR s.session_id::text = ANY($4))
       ORDER BY s.started_at ASC NULLS LAST, s.id ASC
       LIMIT 2001${lock ? ' FOR SHARE OF s' : ''}
     ), budget AS (
       SELECT COUNT(*) AS candidate_count,
           SUM(CASE WHEN ${versionMatches} THEN COALESCE(octet_length(i.protocol_definition::text), 0)::bigint ELSE 0 END
             + CASE WHEN ${includeFeatures} THEN COALESCE(octet_length(f.payload::text), 0)::bigint
               + COALESCE(octet_length(q.payload::text), 0) ELSE 0 END) > $6::bigint AS over_budget
       FROM candidates s
       LEFT JOIN invitations i ON i.id = s.invitation_id
       LEFT JOIN session_qc_summary q ON q.session_id = s.id
       LEFT JOIN session_features f ON f.session_id = s.id
     )
     SELECT s.id, s.session_id,
            COALESCE(s.participant_id, NULLIF(f.payload->'ids'->>'participantAlias', '')) AS participant_id,
            s.project_id, s.protocol_id,
            s.started_at, s.stopped_at, s.updated_at,
            q.qc_score, q.validity AS qc_validity, q.fail_reasons,
            CASE WHEN ${includeFeatures} AND NOT budget.over_budget AND budget.candidate_count <= 2000 THEN q.payload END AS qc_payload,
            q.updated_at AS qc_updated_at,
            CASE WHEN ${includeFeatures} AND NOT budget.over_budget AND budget.candidate_count <= 2000 THEN f.payload END AS features_payload,
            f.updated_at AS features_updated_at, s.invitation_id, i.publication_version,
            CASE WHEN ${versionMatches} AND NOT budget.over_budget AND budget.candidate_count <= 2000 THEN i.protocol_definition END AS protocol_definition,
            s.participant_id AS participant_key, budget.over_budget,
            NOT ${dateMatches} AS features_outside_date, NOT ${versionMatches} AS features_outside_version
     FROM candidates s CROSS JOIN budget
     LEFT JOIN invitations i ON i.id = s.invitation_id
     LEFT JOIN session_qc_summary q ON q.session_id = s.id
     LEFT JOIN session_features f ON f.session_id = s.id
     ORDER BY s.started_at ASC NULLS LAST, s.id ASC`,
    [projectId, protocolId, includedIds, refs, featureRef, MAX_SNAPSHOT_INPUT_BYTES, dateFrom, dateTo, version]
  );
  if (result.rows.length > 2000) throw new HttpError(422, 'This protocol requires paginated analysis: the 2000-session limit was exceeded', 'analytics_session_limit');
  if (result.rows[0]?.over_budget) throw new HttpError(422, 'The selection contains too much data. Narrow the date range or select fewer sessions.', 'analytics_payload_limit');
  return result.rows;
}

function datasetFingerprint(protocol, rows) {
  return sha256({
    protocol: {
      id: protocol.id,
      updatedAt: protocol.updated_at ? new Date(protocol.updated_at).toISOString() : null,
      version: protocol.analyticsVersion || protocolVersion(protocol.definition),
      definitionHash: sha256(protocol.definition),
    },
    sessions: rows.map(row => ({
      id: Number(row.id),
      sessionId: row.session_id,
      stoppedAt: row.stopped_at ? new Date(row.stopped_at).toISOString() : null,
      updatedAt: row.updated_at ? new Date(row.updated_at).toISOString() : null,
      featuresUpdatedAt: row.features_updated_at ? new Date(row.features_updated_at).toISOString() : null,
      qcUpdatedAt: row.qc_updated_at ? new Date(row.qc_updated_at).toISOString() : null,
      mediaManifest: row.protocol_definition?.mediaManifest || null,
      protocolVersion: sessionVersion(row),
      protocolDefinitionHash: row.protocol_definition ? sha256(row.protocol_definition) : null,
    })),
  });
}

function snapshotVersions(protocol, query) {
  const options = collectProtocolOptions(protocol.definition);
  const stimulusVersions = options.stimuli.map(stimulus =>
    `${stimulus.id}@${protocol.definition?.mediaManifest?.[stimulus.id]?.versionId || 'legacy'}`).sort();
  return {
    protocol: query.protocolVersion,
    stimulus: stimulusVersions.join(',') || 'not_configured',
    aoiSchema: String(protocolBlocks(protocol.definition)
      .map(block => block?.blockConfig?.aoiSchemaVersion)
      .find(Boolean) || '1.2'),
    metricsCatalog: String(METRIC_CATALOG.catalogVersion || '1.0'),
    qcRules: QC_RULES_VERSION,
    frontend: 'researcher-web-1.0.0',
    backend: ANALYTICS_BACKEND_VERSION,
  };
}

function publicSnapshot(row) {
  return {
    id: row.id,
    datasetHash: row.dataset_hash,
    createdAt: new Date(row.created_at).toISOString(),
    queryEcho: row.query,
    includedParticipantIds: Array.from(new Set((row.session_rows || [])
      .map(session => session.participant_id)
      .filter(value => value != null)
      .map(String))),
    includedSessionIds: row.included_session_ids,
    excludedSessions: (Array.isArray(row.excluded_sessions) ? row.excluded_sessions : []).map(item => ({
      sessionId: item.sessionId,
      reasonCode: item.reasonCode,
      ...(item.channel ? { channel: item.channel } : {}),
    })),
    versions: row.versions,
  };
}

async function createSnapshot(pool, query, userId) {
  return withTransaction(pool, async client => {
    const current = await loadProtocol(client, query.projectId, query.protocolId);
    if (!current) throw new HttpError(404, 'Protocol not found', 'analytics_protocol_not_found');
    const protocol = await resolveProtocolVersion(client, current, query.protocolVersion);
    // Keep erasure behind this transaction until it can remove the newly saved
    // snapshot too. Lock only sessions, not nullable joined measurement rows.
    const refs = query.comparison?.design !== 'independent' && query.filters.sessionIds.length
      ? query.filters.sessionIds.map(String) : null;
    const version = /^(publication|invitation):/.test(query.protocolVersion) || query.protocolVersion === 'legacy' ? query.protocolVersion : null;
    const candidates = await loadCandidateSessions(client, query.projectId, query.protocolId,
      { lock: true, refs, dateFrom: query.filters.dateFrom, dateTo: query.filters.dateTo, version });
    if (query.comparison?.design === 'independent') {
      const roster = new Set(candidates.filter(row => !sessionMatchesQuery(row, { ...query, comparison: null,
        filters: { ...query.filters, sessionIds: [], participantIds: [], qcMode: 'all', minValidFraction: null, minSignalConfidence: null,
          dateFrom: null, dateTo: null, includeIncompleteSessions: true, groupIds: [], conditionIds: [], blockIds: [], stimulusIds: [], deviceClasses: [] } }).length)
        .map(row => String(row.participant_key || row.participant_id)));
      if ([...query.comparison.referenceParticipantIds, ...query.comparison.comparisonParticipantIds].some(id => !roster.has(String(id)))) {
        throw new HttpError(422, 'Comparison participants must belong to the selected protocol version', 'comparison_participant_out_of_scope');
      }
    }
    const included = [];
    const excluded = [];
    candidates.forEach(row => {
      const reasons = sessionMatchesQuery(row, query);
      if (!reasons.length) included.push(row);
      else if (
        !query.filters.sessionIds.length
        || query.filters.sessionIds.some(value => String(value) === String(row.id) || String(value) === String(row.session_id))
      ) {
        excluded.push({ sessionId: Number(row.id), reasonCode: reasons[0], reasons });
      }
    });
    const id = crypto.randomUUID();
    const datasetHash = datasetFingerprint(protocol, included);
    const versions = snapshotVersions(protocol, query);
    const inserted = await client.query(
      `INSERT INTO analysis_snapshots (
         id, project_id, protocol_id, created_by_user_id, query,
         included_session_ids, excluded_sessions, dataset_hash, versions
       ) VALUES ($1, $2, $3, $4, $5::jsonb, $6::jsonb, $7::jsonb, $8, $9::jsonb)
       RETURNING *`,
      [
        id,
        query.projectId,
        query.protocolId,
        userId,
        JSON.stringify(query),
        JSON.stringify(included.map(row => Number(row.id))),
        JSON.stringify(excluded),
        datasetHash,
        JSON.stringify(versions),
      ]
    );
    return publicSnapshot({ ...inserted.rows[0], session_rows: included });
  }, { isolationLevel: 'REPEATABLE READ' }).catch(error => {
    if (['40001', '40P01'].includes(error.code)) {
      throw new HttpError(409, 'Session selection changed; apply the selection again', 'analytics_selection_changed');
    }
    throw error;
  });
}

async function loadSnapshot(pool, snapshotId) {
  const result = await pool.query(
    `SELECT * FROM analysis_snapshots WHERE id = $1`,
    [snapshotId]
  );
  return result.rows[0] || null;
}

async function hydrateSnapshot(pool, snapshotRow, { featureRef = null } = {}) {
  if (snapshotRow.versions?.backend !== ANALYTICS_BACKEND_VERSION) {
    throw new HttpError(409, 'Analytics methods changed; apply the selection again', 'analytics_snapshot_stale');
  }
  const current = await loadProtocol(pool, snapshotRow.project_id, snapshotRow.protocol_id);
  if (!current) throw new HttpError(409, 'Snapshot protocol is unavailable', 'analytics_snapshot_stale');
  const protocol = await resolveProtocolVersion(pool, current, snapshotRow.query.protocolVersion);
  const allRows = await loadCandidateSessions(pool, snapshotRow.project_id, snapshotRow.protocol_id,
    { includedIds: snapshotRow.included_session_ids || [], featureRef });
  const ids = new Set((snapshotRow.included_session_ids || []).map(Number));
  const sessionRows = allRows.filter(row => ids.has(Number(row.id)));
  if (sessionRows.length !== ids.size) {
    throw new HttpError(409, 'Snapshot sessions changed', 'analytics_snapshot_stale');
  }
  const currentHash = datasetFingerprint(protocol, sessionRows);
  if (currentHash !== snapshotRow.dataset_hash) {
    throw new HttpError(409, 'Snapshot dataset changed', 'analytics_snapshot_stale');
  }
  return {
    row: snapshotRow,
    protocol,
    sessionRows,
    snapshot: publicSnapshot({ ...snapshotRow, session_rows: sessionRows }),
  };
}

module.exports = {
  ANALYTICS_BACKEND_VERSION,
  QC_RULES_VERSION,
  collectProtocolOptions,
  createSnapshot,
  datasetFingerprint,
  hydrateSnapshot,
  loadProtocol,
  loadSnapshot,
  normalizeStimulusId,
  protocolVersion,
  publicSnapshot,
  sessionMatchesQuery,
  sha256,
};
