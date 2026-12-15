// Matched synthetic inputs, no webcam or recorded participant data. Times are
// local CPU-stage measurements, not camera FPS or physiological validation.
import { RppgEngine } from '../lib/rppg_alg_qc_test_web_alg_test_v10/rppg_alg/RppgEngine.js';
import { TorsoPilot, WIDTH, HEIGHT } from '../lib/rppg_alg_qc_test_web_alg_test_v10/rppg_alg/signal/torso-expansion.mjs';
import { CANDIDATE_SAMPLING } from '../apps/participant-web/js/session-runtime/continuous-bpm.js';
import fixture from '../apps/api/tests/helpers/face-landmarks.js';

const rates = [15, 17.5, 20, 25, 30, 60];
const rgba = new Uint8ClampedArray(WIDTH * HEIGHT * 4);
const sampling = rates.map(fps => {
    const pilot = new TorsoPilot([]);
    let prev = -Infinity, old = 0, current = 0;
    for (let n = 0; n < fps * 20; n++) {
        const t = n * 1000 / fps;
        if (t - prev >= 58) { old++; prev = t; }
        if (pilot.wantsFrame(t)) { pilot.push(t, rgba); current++; }
    }
    return { fps, previousHz:old / 20, currentHz:current / 20 };
});

const frameW = 640, frameH = 480;
const images = Array.from({length: 24}, (_, phase) => {
    const data = new Uint8ClampedArray(frameW * frameH * 4);
    const green = 110 + 4 * Math.sin(2 * Math.PI * phase / 24);
    for (let i=0; i<data.length; i+=4) {
        data[i]=160; data[i+1]=green; data[i+2]=80; data[i+3]=255;
    }
    return {width:frameW,height:frameH,data};
});

function run(scale) {
    const landmarks = fixture.faceLandmarks().map(({x,y,z}) => ({
        x:.5 + (x-.5)*scale, y:.46 + (y-.46)*scale, z
    }));
    const arms = [{name:'standard', engine:new RppgEngine(), timings:[]},
        {name:'dense', engine:new RppgEngine(CANDIDATE_SAMPLING), timings:[]}];
    for (let i=0; i<1200; i++) {
        const frame = { frameW, frameH, landmarks, fps:30, timestampMs:i*1000/30, imageData:images[i%24] };
        // Alternate order; include spectrum ticks, exclude the first 10 s.
        for (const arm of arms) {
            const start = performance.now();
            arm.engine.update(frame);
            const dt = performance.now()-start;
            if (i>=300) arm.timings.push(dt);
        }
        arms.reverse();
    }
    return arms.map(({name,engine,timings}) => {
        timings.sort((a,b)=>a-b);
        const q = p => +timings[Math.ceil(p*timings.length)-1].toFixed(3);
        const support = ['forehead','cheekL','cheekR'].map(key=>engine.state[key].skinPixels);
        return {scale,name,support,frames:timings.length,
            meanMs:+(timings.reduce((a,b)=>a+b)/timings.length).toFixed(3),p50:q(.5),p95:q(.95),p99:q(.99)};
    });
}
console.log(JSON.stringify({sampling,engine:[.5,.75,1].flatMap(run)}));
