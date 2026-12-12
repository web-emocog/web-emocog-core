import test from 'node:test';
import assert from 'node:assert/strict';
import { facePositionWarningDeviation }
    from '../../participant-web/js/session-runtime/face-position-warning.mjs';
import { SessionQualityDetector } from '../../participant-web/js/session-runtime/quality-detector.mjs';
import { SessionStateMachine } from '../../participant-web/js/session-runtime/session-state-machine.mjs';
import * as overlay from '../../participant-web/js/qc-pause-overlay-new.js';

const frame = () => ({ face: { detected: true, status: 'ok', bbox: { x: .3, y: .25, width: .4, height: .4 } },
    pose: { status: 'stable', isStable: true, isTilted: false, yaw: 0, pitch: 0, roll: 0 },
    illumination: { status: 'optimal' } });
const reference = { centerX: .5, centerY: .45, width: .4, height: .4, yaw: 0, pitch: 0, roll: 0 };

test('relative guide restores the former displacement and rotation boundaries', () => {
    for (const [field, delta] of [['centerX', .10], ['centerY', .10], ['height', .088],
        ['yaw', 18], ['pitch', 18], ['roll', 14]]) {
        for (const sign of [-1, 1]) {
            const edge = { ...reference, [field]: reference[field] + sign * delta };
            assert.equal(facePositionWarningDeviation(edge, reference).status, 'aligned');
            edge[field] += sign * .001;
            assert.equal(facePositionWarningDeviation(edge, reference).status, 'near');
        }
    }
    const turned = { ...reference, yaw: 12 };
    assert.equal(facePositionWarningDeviation(turned, turned).status, 'aligned');
    assert.equal(facePositionWarningDeviation({ ...reference, centerX: .54, height: .44 }, reference).status, 'aligned');
});

test('missing or malformed pose is not neutral and cannot clear the overlay', () => {
    for (const pose of [undefined, {}, { status: 'stable' }, { ...frame().pose, yaw: null },
        { ...frame().pose, pitch: NaN }, { ...frame().pose, roll: Infinity },
        { ...frame().pose, yaw: '0' }, { ...frame().pose, status: 'unknown' }]) {
        assert.equal(overlay.isCurrentFrameAcceptable({ ...frame(), pose }), false);
    }
    assert.equal(facePositionWarningDeviation({ ...reference, yaw: undefined }, reference).status, 'missing');
    assert.equal(facePositionWarningDeviation(reference, { ...reference, height: 0 }).status, 'missing');
});

test('sustained warning completes the active attempt and queues its repeat without touching accepted work', () => {
    let now = 1000;
    const machine = new SessionStateMachine({ now: () => now });
    machine.start(); machine.enterInstruction();
    machine.beginBlock({ blockId: 'accepted', blockType: 'vpc' });
    assert.equal(machine.completeBlock({ success: true }).repeatRequired, false);
    machine.beginBlock({ blockId: 'active', blockType: 'vpc' });
    const detector = new SessionQualityDetector();
    const f = frame(); f.pose.yaw = 10.1;
    assert.deepEqual(detector.update(f, null, now).raised, []);
    assert.deepEqual(detector.update(f, null, now + 2499).raised, []);
    now += 2500;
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
    const d = new SessionQualityDetector();
    const f = frame(); f.pose.yaw = 10.1;
    d.update(f, null, 0);
    d.update({ face: { detected: true } }, null, 2490);
    assert.deepEqual(d.update(f, null, 2500).raised, []);
    assert.equal(d.update(f, null, 5000).raised[0].code, 'head_pose');
    const incomplete = frame(); delete incomplete.pose.yaw;
    assert.deepEqual(d.update(incomplete, null, 5100).resolved, []);
    assert.deepEqual(d.update(frame(), null, 5200).resolved, ['head_pose']);
});

test('stale or invalid capture wall time cannot clear a warning, without confusing monotonic frame time', () => {
    const f = { ...frame(), timestamp: 33, wallTimestamp: 10000 };

    for (const wallTimestamp of [9999, null, NaN, 11001]) {
        const stale = { ...f, wallTimestamp };

        const d = new SessionQualityDetector();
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

test('moderate pose does not summon the mask, and low-QC advice never pauses the trial', t => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 10000 });
    const elements = installDocument(t);
    overlay.init({ getLang: () => 'en', autoPauseStimulus: true });
    const f = frame(); f.pose.yaw = 8.1;
    overlay.updateFromMetrics({ qcScore: .99, illuminationOkPct: 100 }, f);
    t.mock.timers.tick(749);
    overlay.updateFromMetrics({ qcScore: .99 }, f);
    assert.equal(overlay.isVisible(), false);
    t.mock.timers.tick(1751);
    overlay.updateFromMetrics({ qcScore: .99 }, f);
    assert.equal(overlay.isVisible(), false);
    f.pose.yaw = 10.1;
    overlay.updateFromMetrics({ qcScore: .2 }, f);
    assert.equal(overlay.isVisible(), true);
    assert.match(elements.get('qc-pause-overlay-message').textContent, /face position/);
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

test('missing pose does not trigger a standalone mask and cannot clear an existing advisory', t => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 20000 });
    installDocument(t);
    overlay.init(); overlay.hide(); overlay.resetFaceLostTimer();
    const incomplete = { ...frame(), pose: undefined };
    overlay.updateFromMetrics(null, incomplete);
    t.mock.timers.tick(750);
    overlay.updateFromMetrics(null, incomplete);
    assert.equal(overlay.isVisible(), false);
    overlay.show('low_qc');
    for (let i = 0; i < 5; i++) overlay.updateFromMetrics({ qcScore: 1 }, incomplete);
    t.mock.timers.tick(1000);
    assert.equal(overlay.isVisible(), true);
});
