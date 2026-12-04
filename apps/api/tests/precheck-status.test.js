const { test } = require('node:test');
const assert = require('node:assert/strict');

test('precheck admits a smaller detected face without weakening the upper distance boundary', async () => {
  const { getDistanceStatus, precheckContourStatus } = await import('../../participant-web/js/precheck-status.mjs');
  for (const [height, expected] of [[0.149, 'too_far'], [0.15, 'ok'], [0.169, 'ok'], [0.3, 'ok'], [0.52, 'ok'], [0.521, 'too_close']]) {
    const frame = { face: { detected: true, bbox: { height } }, pose: { status: 'stable', yaw: 0, pitch: 0, roll: 0 } };
    assert.equal(getDistanceStatus(frame).status, expected);
    assert.equal(precheckContourStatus(frame), expected === 'ok' ? 'passed' : 'failed');
  }
  assert.equal(getDistanceStatus({}).failed, true);
  assert.equal(getDistanceStatus({ face: { detected: true, bbox: { height: .16, width: .08 } } }).status, 'too_far');
  assert.equal(getDistanceStatus({ face: { detected: true, bbox: { height: .16, width: .10 } } }).status, 'ok');
  assert.equal(getDistanceStatus({ face: { detected: true, bbox: { height: NaN } } }).failed, true);
});

test('default contour sits within the accepted framing band and does not invent centimeters', async () => {
  const { getDistanceStatus, PRECHECK_FRAMING_LIMITS: limits } = await import('../../participant-web/js/precheck-status.mjs');
  assert.ok(limits.guideHeight > limits.minHeight && limits.guideHeight < limits.maxHeight);
  assert.ok(limits.guideWidth * limits.guideHeight * 100 >= 5, 'guide also meets the existing face-area minimum');
  const frame = { face: { detected: true, bbox: { height: limits.guideHeight } } };
  assert.equal(getDistanceStatus(frame).status, 'ok');
  assert.equal(getDistanceStatus(frame).estimateCm, null);
  for (const height of ['0.4', true, null, NaN, Infinity, 0]) {
    assert.equal(getDistanceStatus({ face: { detected: true, bbox: { height } } }).failed, true);
  }
});

test('face parser no longer blocks otherwise valid 16%-height framing at the former 5% area floor', async () => {
  const { parseFaceResults } = await import('../../participant-web/js/precheck-analyzer/face-parser.js');
  const { getDistanceStatus } = await import('../../participant-web/js/precheck-status.mjs');
  const mp = { faceLandmarks: [[{ x: .45, y: .42 }, { x: .55, y: .58 }]] };
  const face = parseFaceResults(mp, 640, 480);
  assert.equal(face.size, 1.6);
  assert.equal(face.status, 'optimal');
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
