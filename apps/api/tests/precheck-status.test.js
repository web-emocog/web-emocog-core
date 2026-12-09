const { test } = require('node:test');
const assert = require('node:assert/strict');

test('precheck restores the pre-December face height band', async () => {
  const { getDistanceStatus, precheckContourStatus } = await import('../../participant-web/js/precheck-status.mjs');
  for (const [height, expected] of [[0.149, 'too_far'], [0.169, 'too_far'], [0.17, 'ok'], [0.3, 'ok'], [0.52, 'ok'], [0.521, 'too_close']]) {
    const frame = { face: { detected: true, bbox: { height } }, pose: { status: 'stable', yaw: 0, pitch: 0, roll: 0 } };
    assert.equal(getDistanceStatus(frame).status, expected);
    assert.equal(precheckContourStatus(frame), expected === 'ok' ? 'passed' : 'failed');
  }
  assert.equal(getDistanceStatus({}).failed, true);
  assert.equal(getDistanceStatus({ face: { detected: true, bbox: { height: .16, width: .08 } } }).status, 'too_far');
  assert.equal(getDistanceStatus({ face: { detected: true, bbox: { height: .17, width: .30 } } }).status, 'ok');
  assert.equal(getDistanceStatus({ face: { detected: true, bbox: { height: NaN } } }).failed, true);
});

test('restored outline dimensions are guidance and do not invent centimeters', async () => {
  const { getDistanceStatus, PRECHECK_FRAMING_LIMITS: limits } = await import('../../participant-web/js/precheck-status.mjs');
  assert.deepEqual([limits.guideWidth, limits.guideHeight], [0.36, 0.54]);
  const frame = { face: { detected: true, bbox: { height: .40 } } };
  assert.equal(getDistanceStatus(frame).status, 'ok');
  assert.equal(getDistanceStatus(frame).estimateCm, null);
  for (const height of ['0.4', true, null, NaN, Infinity, 0]) {
    assert.equal(getDistanceStatus({ face: { detected: true, bbox: { height } } }).failed, true);
  }
});

test('face parser uses the previous 5% area floor independently of distance', async () => {
  const { parseFaceResults } = await import('../../participant-web/js/precheck-analyzer/face-parser.js');
  const { getDistanceStatus } = await import('../../participant-web/js/precheck-status.mjs');
  const mp = { faceLandmarks: [[{ x: .45, y: .35 }, { x: .55, y: .65 }]] };
  const face = parseFaceResults(mp, 640, 480);
  assert.equal(face.size, 3);
  assert.equal(face.status, 'too_small');
  assert.equal(getDistanceStatus({ face }).status, 'ok');
});

test('precheck does not report an unknown pose as passed', async () => {
  const { precheckPoseStatus, precheckContourStatus } = await import('../../participant-web/js/precheck-status.mjs');
  for (const status of ['tilted', 'off_center', 'unstable', 'partial_face', 'no_face', 'error']) {
    assert.equal(precheckPoseStatus({ status }), 'failed');
  }
  for (const pose of [null, {}, { status: 'unknown' }]) {
    assert.equal(precheckPoseStatus(pose), 'pending');
  }
  assert.equal(precheckPoseStatus({ status: 'stable' }), 'failed');
  assert.equal(precheckPoseStatus({ status: 'stable', yaw: 0, pitch: 0, roll: 0 }), 'passed');
  assert.equal(precheckContourStatus({ face: { detected: true, bbox: { height: 0.3 } } }), 'pending');
});
