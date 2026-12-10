import { buildAggregatesPayload } from '../unified-aggregates-new.js?v=20261210-delivery-boundary1';
import { buildCheckpointHeatmaps, attachMovementSummary } from './gaze-history.mjs?v=20261204-capacity1';
import { buildAttentionMetrics } from '../gaze-tracker/attention-metrics.js?v=20261204-capacity1';
import { isCheckpointRequest, isLegacyCheckpointRequest } from './checkpoint-messages.mjs?v=20261025-1';

// This module must never install a window-level message handler.
if (typeof DedicatedWorkerGlobalScope !== 'undefined' && self instanceof DedicatedWorkerGlobalScope) {
    self.onmessage = event => {
        // Dedicated-worker messages use an empty origin; a nonempty one must be local.
        if (event.isTrusted !== true || (event.origin !== '' && event.origin !== self.location.origin)) return;
        const request = isCheckpointRequest(event.data) ? event.data
            : isLegacyCheckpointRequest(event.data) ? { source: event.data, requestId: null } : null;
        if (!request) return;
        const { source, requestId } = request;
        const reply = { schemaVersion: 'checkpoint_response.v1', requestId };
        try {
            source.heatmaps = buildCheckpointHeatmaps(source, { gridWidth: 32, gridHeight: 18,
                screenWidth: source.checkpointViewport.width, screenHeight: source.checkpointViewport.height,
                validationRmsPx: source.gazeValidation?.metrics?.accuracyPx ?? null });
            if (!source.activeMeasurementBackup) {
                source.attentionMetrics = buildAttentionMetrics(source);
                source.blinkSummary = source.attentionMetrics?.global?.blinkDynamics || source.blinkSummary;
                source.perclosSummary = source.attentionMetrics?.global?.perclos || source.perclosSummary;
            }
            const packet = buildAggregatesPayload(source, { forIngest: true });
            attachMovementSummary(packet, source);
            if (source.activeMeasurementBackup) delete packet.rt_alignment;
            self.postMessage({ ...reply, packet });
        } catch (_) { self.postMessage({ ...reply, error: 'checkpoint_prepare_failed' }); }
    };
}
