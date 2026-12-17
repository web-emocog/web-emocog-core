import test from 'node:test';
import assert from 'node:assert/strict';
import { ambiguousChin, confirmChin } from '../../participant-web/js/precheck-chin.mjs';
import { REGION_THRESHOLDS } from '../../participant-web/js/face-segmenter/thresholds.js';

const disputed = () => ({
    isComplete:false, issues:['hand_on_face','chin_hand_occluded'], score:100,
    faceVisibility:{regions:{
        chin:{reason:'hand_occlusion',thresholds:REGION_THRESHOLDS.chin,
            pixelCounts:{total:100,faceSkin:40,bodySkin:50,hair:0}},
        mouth:{isVisible:true},nose:{isVisible:true}
    }}
});
const frame = { face:{detected:true,bbox:{x:.4,y:.4,width:.2,height:.2}},
    timestamp:500,landmarks:[{x:.5,y:.5}] };
const pixels = {width:640,height:480};

test('never retries a clear hand, another obstruction, error, missing pixels or missing geometry', async () => {
    const multiple=disputed(), covered=disputed(), missing=disputed();
    multiple.issues.push('left_eye_hand_occluded');
    covered.faceVisibility.regions.chin.pixelCounts={total:10,bodySkin:10,faceSkin:0,hair:0};
    delete missing.faceVisibility.regions.mouth;
    for (const result of [multiple,covered,missing,{...disputed(),error:true},{isComplete:true}]) {
        assert.equal(ambiguousChin(result),false);
        assert.equal(await confirmChin(result,frame,pixels,null),result);
    }
    const result=disputed();
    assert.equal(await confirmChin(result,frame,null,null),result);
    assert.equal(await confirmChin(result,{...frame,landmarks:null},pixels,null),result);
});

test('a single fresh recheck uses the original image, maps landmarks and requires every region', async t => {
    const canvas={getContext:()=>({putImageData(image,x,y){
        assert.equal(image,pixels);
        assert.equal(x,-173); assert.equal(y,-93);
    }})};
    globalThis.document={createElement(tag){assert.equal(tag,'canvas');return canvas;}};
    t.after(()=>{delete globalThis.document;});
    const original=disputed();
    original.timestamp=1234;
    for (const key of Object.keys(REGION_THRESHOLDS)) {
        const zone=original.faceVisibility.regions[key] ??= {};
        zone.bounds={x:.4,y:.4,width:.1,height:.1};
    }
    const clear={isComplete:true,issues:[],timestamp:1350,faceVisibility:{regions:Object.fromEntries(
        Object.keys(REGION_THRESHOLDS).map(key=>[key,{isVisible:true,bounds:{x:.3,y:.3,width:.2,height:.2}}]))}};
    clear.faceVisibility.regions.globalBodySkinRatio=.02;
    const incomplete=structuredClone(clear);
    delete incomplete.faceVisibility.regions.leftEye;
    const blocked=structuredClone(clear);
    blocked.faceVisibility.regions.chin.isVisible=false;
    for (const answer of [clear,incomplete,blocked,disputed(),{...clear,error:'failed'},null]) {
        let calls=0;
        const decision=await confirmChin(original,frame,pixels,{async segmentFrame(input,points,ts,precheck){
            calls++;
            assert.equal(input,canvas);
            assert.equal(input.width,294);
            assert.deepEqual(points,[{x:.5,y:.5}]);
            assert.equal(ts,501);
            assert.equal(precheck,true);
            return answer;
        }});
        assert.equal(calls,1);
        if (answer !== clear) assert.equal(decision,original);
        else {
            assert.equal(decision.isComplete,true);
            assert.equal(decision.timestamp,original.timestamp);
            assert.equal(decision.faceVisibility.regions.globalBodySkinRatio,.02);
            for (const key of Object.keys(REGION_THRESHOLDS)) {
                const zone=decision.faceVisibility.regions[key];
                assert.equal(zone.isVisible,true);
                assert.deepEqual(zone.bounds,original.faceVisibility.regions[key].bounds);
                assert.notDeepEqual(zone.bounds,clear.faceVisibility.regions[key].bounds);
            }
        }
        assert.equal(original.isComplete,false);
    }
});
