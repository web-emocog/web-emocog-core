import test from 'node:test';
import assert from 'node:assert/strict';
import { evaluateFacePositionWarning, facePositionWarningDeviation, FACE_POSITION_WARNING_LIMITS as limits }
    from '../../participant-web/js/session-runtime/face-position-warning.mjs';
import { SessionQualityDetector } from '../../participant-web/js/session-runtime/quality-detector.mjs';
import { SessionStateMachine } from '../../participant-web/js/session-runtime/session-state-machine.mjs';
import * as overlay from '../../participant-web/js/qc-pause-overlay-new.js';

const frame = () => ({ face: { detected: true, status: 'ok', bbox: { x: .3, y: .25, width: .4, height: .4 } },
    pose: { status: 'stable', isStable: true, isTilted: false, yaw: 0, pitch: 0, roll: 0 },
    illumination: { status: 'optimal' } });
const reference = { centerX: .5, centerY: .45, width: .4, height: .4, yaw: 0, pitch: 0, roll: 0 };

test('warning angles have symmetric, finite absolute boundaries independent of status labels', () => {
    assert.deepEqual([limits.yaw, limits.pitch, limits.roll], [8, 8, 6]);
    for (const axis of ['yaw', 'pitch', 'roll']) for (const sign of [-1, 1]) {
        const f = frame();
        f.pose[axis] = sign * limits[axis];
        assert.equal(evaluateFacePositionWarning(f, reference).state, 'good');
        f.pose[axis] += sign * .01;
        assert.equal(evaluateFacePositionWarning(f, reference).state, 'bad');
    }
    const tiltedReference = { ...reference, yaw: 12 };
    const f = frame(); f.pose.yaw = 12;
    assert.equal(evaluateFacePositionWarning(f, tiltedReference).state, 'bad');
    f.pose.yaw = -5;
    assert.equal(evaluateFacePositionWarning(f, { ...reference, yaw: 4 }).state, 'bad');
});

test('small mirrored translations and relative height changes warn before old guide limits', () => {
    for (const sign of [-1, 1]) {
        for (const axis of ['x', 'y']) {
            const f = frame();
            f.face.bbox[axis] += sign * limits.centerDisplacement;
            assert.equal(evaluateFacePositionWarning(f, reference).state, 'good');
            f.face.bbox[axis] += sign * .001;
            assert.equal(evaluateFacePositionWarning(f, reference).state, 'bad');
        }
        const f = frame(), height = reference.height * (1 + sign * limits.relativeHeightChange);
        f.face.bbox.height = height;
        f.face.bbox.y = reference.centerY - height / 2;
        assert.equal(evaluateFacePositionWarning(f, reference).state, 'good');
        f.face.bbox.height += sign * .001;
        assert.equal(evaluateFacePositionWarning(f, reference).state, 'bad');
    }
    const diagonal = frame(); diagonal.face.bbox.x += .026; diagonal.face.bbox.y += .026;
    assert.equal(evaluateFacePositionWarning(diagonal, reference).state, 'bad');
    const offCenter = frame(); offCenter.face.bbox.x = .2;
    assert.equal(evaluateFacePositionWarning(offCenter, { ...reference, centerX: .6 }).state, 'good');
});

test('missing, malformed and unknown pose never becomes a neutral or previously healthy pose', () => {
    for (const pose of [undefined, {}, { status: 'stable' }, { ...frame().pose, yaw: null },
        { ...frame().pose, pitch: NaN }, { ...frame().pose, roll: Infinity },
        { ...frame().pose, yaw: '0' }, { ...frame().pose, status: 'unknown' }]) {
        assert.equal(evaluateFacePositionWarning({ ...frame(), pose }, reference).state, 'unknown');
        assert.equal(overlay.isCurrentFrameAcceptable({ ...frame(), pose }), false);
    }
    for (const f of [null, { ...frame(), error: true }, { ...frame(), face: { detected: false } },
        { ...frame(), face: { detected: true } }])
        assert.equal(evaluateFacePositionWarning(f, reference).state, 'unknown');
    assert.equal(facePositionWarningDeviation({ ...reference, yaw: undefined }, reference).status, 'missing');
    assert.equal(evaluateFacePositionWarning(frame(), { ...reference, height: 0 }).state, 'unknown');
});

test('sustained warning completes the active attempt and queues its repeat without touching accepted work', () => {
    let now = 1000;
    const machine = new SessionStateMachine({ now: () => now });
    machine.start(); machine.enterInstruction();
    machine.beginBlock({ blockId: 'accepted', blockType: 'vpc' });
    assert.equal(machine.completeBlock({ success: true }).repeatRequired, false);
    machine.beginBlock({ blockId: 'active', blockType: 'vpc' });
    const detector = new SessionQualityDetector({ getPoseReference: () => reference });
    const f = frame(); f.face.bbox.x += .04;
    assert.deepEqual(detector.update(f, null, now).raised, []);
    assert.deepEqual(detector.update(f, null, now + 749).raised, []);
    now += 750;
    const [issue] = detector.update(f, null, now).raised;
    assert.equal(issue.code, 'head_pose');
    machine.reportIssue(issue);
    assert.equal(machine.currentBlock.blockId, 'active');
    assert.equal(machine.currentBlock.stage, 'trial');
    assert.equal(machine.requestPause().accepted, false);
    assert.deepEqual(machine.repeatQueue, []);
    assert.equal(machine.completeBlock({ success: true }).completed, true);
    assert.deepEqual(machine.repeatQueue.map(item => item.blockId), ['active']);
    detector.reset([issue]);
    assert.deepEqual(detector.update({ face: { detected: true } }, null, now + 1).resolved, []);
    assert.deepEqual(detector.update(frame(), null, now + 2).resolved, ['head_pose']);
    assert.deepEqual(detector.update(frame(), null, now + 3).resolved, []);
    machine.resolveIssue('head_pose');
    const retry = machine.consumeRepeat('active');
    machine.beginBlock(retry);
    assert.equal(machine.currentBlock.attempt, 2);
    assert.equal(machine.completeBlock({ success: true }).repeatRequired, false);
});

test('unmeasured pose breaks a pending hold but cannot clear inherited head-pose QC', () => {
    const d = new SessionQualityDetector({ getPoseReference: () => reference });
    const f = frame(); f.face.bbox.x += .04;
    d.update(f, null, 0);
    d.update({ face: { detected: true } }, null, 740);
    assert.deepEqual(d.update(f, null, 750).raised, []);
    assert.equal(d.update(f, null, 1500).raised[0].code, 'head_pose');
    const incomplete = frame(); delete incomplete.pose.yaw;
    assert.deepEqual(d.update(incomplete, null, 1600).resolved, []);
    assert.deepEqual(d.update(frame(), null, 1700).resolved, ['head_pose']);
});

test('stale or invalid capture wall time cannot clear a warning, without confusing monotonic frame time', () => {
    const f = { ...frame(), timestamp: 33, wallTimestamp: 10000 };
    assert.equal(evaluateFacePositionWarning(f, reference, 11000).state, 'good');
    for (const wallTimestamp of [9999, null, NaN, 11001]) {
        const stale = { ...f, wallTimestamp };
        assert.equal(evaluateFacePositionWarning(stale, reference, 11000).state, 'unknown');
        const d = new SessionQualityDetector({ getPoseReference: () => reference });
        d.reset([{ kind: 'quality', code: 'head_pose' }]);
        assert.deepEqual(d.update(stale, null, 11000).resolved, []);
        assert.deepEqual(d.update(f, null, 11000).resolved, ['head_pose']);
    }
});

function installDocument(t) {
    const original = Object.getOwnPropertyDescriptor(globalThis, 'document');
    const elements = new Map();
    globalThis.document = {
        createElement: () => ({ style: {}, setAttribute() {}, appendChild(child) { elements.set(child.id, child); } }),
        getElementById: id => elements.get(id) || null,
        body: { appendChild(child) { elements.set(child.id, child); } }
    };
    t.after(() => {
        overlay.hide(); overlay.resetFaceLostTimer();
        if (original) Object.defineProperty(globalThis, 'document', original); else delete globalThis.document;
    });
    return elements;
}

test('high cumulative QC cannot suppress a position warning, and advice never enables automatic pause', t => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 10000 });
    const elements = installDocument(t);
    overlay.init({ getLang: () => 'en', autoPauseStimulus: true });
    const f = frame(); f.pose.yaw = 8.1;
    overlay.updateFromMetrics({ qcScore: .99, illuminationOkPct: 100 }, f);
    t.mock.timers.tick(749);
    overlay.updateFromMetrics({ qcScore: .99 }, f);
    assert.equal(overlay.isVisible(), false);
    t.mock.timers.tick(1);
    overlay.updateFromMetrics({ qcScore: .99 }, f);
    assert.equal(overlay.isVisible(), true);
    assert.match(elements.get('qc-pause-overlay-message').textContent, /starting position/);
    assert.equal(overlay.shouldAutoPause(), false);
    overlay.setAutoPauseStimulus(true);
    assert.equal(overlay.getConfig().autoPauseStimulus, false);
    assert.equal(overlay.shouldAutoPause(), false);
    assert.match(elements.get('qc-pause-overlay').style.cssText, /pointer-events:none/);
    assert.doesNotMatch(elements.get('qc-pause-overlay').style.cssText, /inset:0/);
    for (let i = 0; i < 3; i++) overlay.updateFromMetrics({ qcScore: .99 }, frame());
    t.mock.timers.tick(399);
    overlay.updateFromMetrics({ qcScore: .99 }, { ...frame(), pose: undefined });
    t.mock.timers.tick(10);
    assert.equal(overlay.isVisible(), true);
    for (let i = 0; i < 3; i++) overlay.updateFromMetrics({ qcScore: .99 }, frame());
    t.mock.timers.tick(400);
    assert.equal(overlay.isVisible(), false);
});

test('missing pose triggers advisory even without cumulative metrics and never clears it', t => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 20000 });
    installDocument(t);
    overlay.init(); overlay.hide(); overlay.resetFaceLostTimer();
    const incomplete = { ...frame(), pose: undefined };
    overlay.updateFromMetrics(null, incomplete);
    t.mock.timers.tick(750);
    overlay.updateFromMetrics(null, incomplete);
    assert.equal(overlay.isVisible(), true);
    for (let i = 0; i < 5; i++) overlay.updateFromMetrics({ qcScore: 1 }, incomplete);
    t.mock.timers.tick(1000);
    assert.equal(overlay.isVisible(), true);
});
