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

test('face parser and precheck distance agree for lab-sized faces and still reject a smaller face', async () => {
  const { parseFaceResults } = await import('../../participant-web/js/precheck-analyzer/face-parser.js');
  const { getDistanceStatus } = await import('../../participant-web/js/precheck-status.mjs');
  for (const [area, expected] of [[3, 'too_far'], [3.49, 'too_far'], [3.5, 'ok'], [4.1, 'ok'], [4.4, 'ok']]) {
    const height = .24;
    const width = area / (100 * height);
    const landmarks = [{ x: .5 - width / 2, y: .5 - height / 2 }, { x: .5 + width / 2, y: .5 + height / 2 }];
    const face = parseFaceResults({ faceLandmarks: [landmarks] }, 640, 480);
    assert.equal(face.status, expected === 'too_far' ? 'too_small' : 'optimal');
    assert.equal(getDistanceStatus({ face }).status, expected);
  }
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
