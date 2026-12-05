import test from 'node:test';
import assert from 'node:assert/strict';
import { roiRectsAndMasksFromLandmarksV4 as rois } from '../../../lib/rppg_alg_qc_test_web_alg_test_v10/rppg_alg/roi/roiFromLandmarks_v4.js';
import { isSkinRGBv4, sampleRectStatsV4 } from '../../../lib/rppg_alg_qc_test_web_alg_test_v10/rppg_alg/roi/skinSampling_v4.js';

const W = 640, H = 480;
const KEYS = ['forehead', 'cheekL', 'cheekR', 'neck'];
const EYES = [
  [33, 7, 163, 144, 145, 153, 154, 155, 133, 173, 157, 158, 159, 160, 161, 246],
  [263, 249, 390, 373, 374, 380, 381, 382, 362, 398, 384, 385, 386, 387, 388, 466],
];
const EDGES = [[234, 93, 132, 58, 172, 127, 162, 21, 54], [454, 323, 361, 288, 397, 356, 389, 251, 284]];
const BROWS = [[70, 63, 105, 66, 107, 46, 53, 52, 65, 55], [300, 293, 334, 296, 336, 276, 283, 282, 295, 285]];
const SKIN = [160, 110, 80], BLINK = [200, 140, 100];
// Independently specified nuisance skin bands, not derived from the helper's masks.
const EYE_BANDS = [.39, .61].map(cx => ({ x: (cx - .08) * W, y: .33 * H, w: .16 * W, h: .14 * H }));
const OPTIONS = {
  forehead: { sampleStep: 3, minSkinPixels: 250, minSkinRatio: .20 },
  cheekL: { sampleStep: 2, minSkinPixels: 140, minSkinRatio: .10 },
  cheekR: { sampleStep: 2, minSkinPixels: 140, minSkinRatio: .10 },
  neck: { sampleStep: 2, minSkinPixels: 120, minSkinRatio: .10 },
};

function face({ lidHeight = .025, angle = 0, scale = 1, dx = 0, dy = 0 } = {}) {
  // Symbolic FaceLandmarker topology with explicit anatomical anchors, not camera data.
  const lm = Array.from({ length: 478 }, (_, i) => ({
    x: .5 + .24 * Math.cos(2 * Math.PI * i / 478),
    y: .46 + .32 * Math.sin(2 * Math.PI * i / 478), z: 0,
  }));
  lm[10] = { x: .5, y: .14 }; lm[152] = { x: .5, y: .78 };
  lm[4] = { x: .5, y: .51 };
  lm[13] = { x: .5, y: .63 }; lm[14] = { x: .5, y: .64 };
  lm[61] = { x: .43, y: .635 }; lm[291] = { x: .57, y: .635 };
  EDGES.forEach((ids, side) => ids.forEach((id, i) => {
    lm[id] = { x: side ? .74 - .01 * Math.sin(i) : .26 + .01 * Math.sin(i), y: .32 + .035 * i };
  }));
  EYES.forEach((ids, side) => ids.forEach((id, i) => {
    lm[id] = { x: (side ? .61 : .39) + (side ? 1 : -1) * .06 * Math.cos(Math.PI * i / 8),
      y: .40 + lidHeight * Math.sin(Math.PI * i / 8) };
  }));
  BROWS.forEach((ids, side) => ids.forEach((id, i) => {
    lm[id] = { x: (side ? .61 : .39) - .055 + .11 * (i % 5) / 4, y: i < 5 ? .33 : .345 };
  }));
  const cos = Math.cos(angle * Math.PI / 180), sin = Math.sin(angle * Math.PI / 180);
  return lm.map(p => {
    const x = (p.x * W - W / 2) * scale, y = (p.y * H - H / 2) * scale;
    return { x: (W / 2 + x * cos - y * sin + dx) / W,
      y: (H / 2 + x * sin + y * cos + dy) / H, z: 0 };
  });
}

function inside(x, y, r) {
  return x >= r.x && x < r.x + r.w && y >= r.y && y < r.y + r.h;
}

function transform(x, y, { angle = 0, scale = 1, dx = 0, dy = 0 }) {
  const cos = Math.cos(angle * Math.PI / 180), sin = Math.sin(angle * Math.PI / 180);
  x = (x - W / 2) * scale; y = (y - H / 2) * scale;
  return [W / 2 + x * cos - y * sin + dx, H / 2 + x * sin + y * cos + dy];
}

function samplePoints(r, step) {
  const points = [];
  for (let y = Math.floor(r.y); y < Math.min(H, Math.floor(r.y + r.h)); y += step) {
    for (let x = Math.floor(r.x); x < Math.min(W, Math.floor(r.x + r.w)); x += step) points.push([x, y]);
  }
  return points;
}

function image(eyeColor = SKIN, skinColor = SKIN) {
  const data = new Uint8ClampedArray(W * H * 4);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const color = EYE_BANDS.some(r => inside(x, y, r)) ? eyeColor : skinColor;
      const i = (y * W + x) * 4;
      data[i] = color[0]; data[i + 1] = color[1]; data[i + 2] = color[2]; data[i + 3] = 255;
    }
  }
  return { data, width: W, height: H };
}

function assertEmpty(lm, ...dimensions) {
  const [width, height] = dimensions.length ? dimensions : [W, H];
  assert.deepEqual(rois(lm, width, height), { rects: {}, masks: {} });
}

function assertBounded({ rects, masks }) {
  assert.deepEqual(Object.keys(rects), KEYS);
  assert.deepEqual(Object.keys(masks), KEYS);
  for (const [key, r] of Object.entries(rects)) {
    assert.ok(Object.values(r).every(Number.isFinite), key);
    assert.ok(r.x >= 0 && r.y >= 0 && r.w > 0 && r.h > 0 && r.x + r.w <= W && r.y + r.h <= H, key);
    assert.ok(masks[key].length <= 4, 'bounded mask count per ROI');
    for (const mask of masks[key]) {
      assert.ok(Object.values(mask).every(Number.isFinite));
      assert.ok(mask.x >= Math.floor(r.x) && mask.y >= Math.floor(r.y));
      assert.ok(mask.w > 0 && mask.h > 0 && mask.x + mask.w <= r.x + r.w + 1e-10 && mask.y + mask.h <= r.y + r.h + 1e-10);
      assert.ok(mask.x >= 0 && mask.y >= 0 && mask.x + mask.w <= W && mask.y + mask.h <= H);
    }
  }
}

test('normal face keeps the legacy ROI rectangles and a separate, local hairline band', () => {
  const lm = face();
  lm.forEach(Object.freeze); Object.freeze(lm);
  const result = rois(lm, W, H);
  assertBounded(result);
  // Numeric geometry snapshots from the pre-change helper on this same symbolic face.
  const expected = {
    forehead: { x: 240.19009472906126, y: 91.776, w: 159.61981054187748, h: 81.79199999999999 },
    cheekL: { x: 190.95900205405545, y: 207.792, w: 110.62332749880485, h: 81.21599999999992 },
    cheekR: { x: 338.4176704471397, y: 207.792, w: 110.62332749880488, h: 81.21599999999992 },
    neck: { x: 246.32931821144118, y: 392.83200000000005, w: 147.34136357711765, h: 87.16799999999995 },
  };
  for (const key of KEYS) {
    for (const coord of ['x', 'y', 'w', 'h']) assert.ok(Math.abs(result.rects[key][coord] - expected[key][coord]) < 1e-10, `${key}.${coord}`);
  }
  const forehead = result.rects.forehead, hairline = result.masks.forehead[0];
  assert.equal(hairline.y, forehead.y);
  assert.equal(hairline.h, .18 * forehead.h);
  assert.ok(hairline.h < forehead.h / 4);
});

test('full contours, eyebrows and under-eye skin are excluded on each sampling lattice', () => {
  const lm = face();
  const { rects, masks } = rois(lm, W, H);
  let protectedPixels = 0;
  for (const key of KEYS) {
    for (const step of [1, 2, 3]) {
      for (const [x, y] of samplePoints(rects[key], step)) {
        if (!EYE_BANDS.some(r => inside(x, y, r))) continue;
        protectedPixels++;
        assert.ok(masks[key].some(r => inside(x, y, r)), `unmasked periocular sample ${key}: ${x},${y}, step=${step}`);
      }
    }
    for (const id of [...EYES.flat(), ...BROWS.flat()]) {
      const x = lm[id].x * W, y = lm[id].y * H;
      if (inside(x, y, rects[key])) assert.ok(masks[key].some(r => inside(x, y, r)), `${key} landmark ${id}`);
    }
  }
  assert.equal(protectedPixels, 7679);
});

test('changing only skin-colored blink pixels cannot change masked RGB, unlike unmasked sampling', t => {
  assert.ok(isSkinRGBv4(...SKIN) && isSkinRGBv4(...BLINK));
  const open = image(), blink = image(BLINK);
  const { rects, masks } = rois(face(), W, H);
  const counts = {};
  for (const key of KEYS) {
    const options = OPTIONS[key], rect = rects[key];
    const before = sampleRectStatsV4(open, W, H, rect, options, masks[key]);
    const after = sampleRectStatsV4(blink, W, H, rect, options, masks[key]);
    assert.deepEqual(after, before, key);
    assert.equal(after.ok, true, key);
    assert.deepEqual([after.r, after.g, after.b], SKIN, key);
    const all = sampleRectStatsV4(blink, W, H, rect, options);
    const expectedSkipped = samplePoints(rect, options.sampleStep).filter(([x, y]) => masks[key].some(r => inside(x, y, r))).length;
    assert.equal(after.skippedPixels, expectedSkipped);
    assert.equal(after.totalPixels + after.skippedPixels, all.totalPixels);
    assert.equal(after.skinPixels, after.totalPixels);
    assert.equal(after.skinRatio, 1);
    if (key !== 'neck') assert.ok(all.g > after.g + 1, `${key}: negative control must detect blink contamination`);
    else assert.equal(all.g, after.g);
    counts[key] = { before: all.totalPixels, effective: after.totalPixels, excluded: after.skippedPixels, unmaskedG: all.g, maskedG: after.g };
  }
  t.diagnostic(JSON.stringify(counts));
});

test('closed eyelids retain periocular protection without changing the normal ROI geometry', () => {
  const open = rois(face(), W, H), closed = rois(face({ lidHeight: .002 }), W, H);
  assert.deepEqual(closed.rects, open.rects);
  const frame = image(BLINK);
  for (const key of KEYS) {
    const stats = sampleRectStatsV4(frame, W, H, closed.rects[key], OPTIONS[key], closed.masks[key]);
    assert.equal(stats.ok, true, key);
    assert.deepEqual([stats.r, stats.g, stats.b], SKIN, key);
  }
});

test('non-cardinal contour points extend the exclusion beyond the old four-point eye boxes', () => {
  const lm = face();
  lm[158].y = .29; lm[144].y = .48;
  lm[385].y = .30; lm[373].y = .48;
  const { rects, masks } = rois(lm, W, H);
  for (const [key, id] of [['forehead', 158], ['forehead', 385], ['cheekL', 144], ['cheekR', 373]]) {
    const x = lm[id].x * W, y = lm[id].y * H;
    assert.ok(inside(x, y, rects[key]), `fixture must exercise ${key}/${id}`);
    assert.ok(masks[key].some(r => inside(x, y, r)), `${key}/${id}`);
  }
});

test('exclusion cannot manufacture skin acceptance or count excluded pixels toward a minimum', () => {
  const { rects, masks } = rois(face(), W, H);
  const onlyEyesAreSkin = image(BLINK, [0, 0, 0]);
  const allSkin = image();
  for (const key of KEYS) {
    const rejected = sampleRectStatsV4(onlyEyesAreSkin, W, H, rects[key], OPTIONS[key], masks[key]);
    assert.equal(rejected.ok, false);
    assert.equal(rejected.skinPixels, 0);
    assert.equal(rejected.skinRatio, 0);
    assert.ok(rejected.totalPixels > 0);
    const accepted = sampleRectStatsV4(allSkin, W, H, rects[key], OPTIONS[key], masks[key]);
    const tooFew = sampleRectStatsV4(allSkin, W, H, rects[key], { ...OPTIONS[key], minSkinPixels: accepted.skinPixels + 1 }, masks[key]);
    assert.equal(tooFew.ok, false);
  }
});

test('empty, default-zero, non-finite, incomplete and collapsed faces produce no geometry', () => {
  for (const invalid of [null, undefined, {}, [], Array(478), Array(478).fill(null),
    Array(478).fill({}), Array(478).fill({ x: 0, y: 0 }), Array(478).fill({ x: .5, y: .5 }),
    Array(478).fill({ x: .5 }), Array(478).fill({ y: .5 }), Array(478).fill({ x: NaN, y: .5 }),
    Array(478).fill({ x: .5, y: Infinity }), Array(478).fill({ x: -.2, y: -.3 }),
    Array(478).fill({ x: 2, y: 3 }), [{ x: .1, y: .2 }, { x: .8, y: .9 }]]) assertEmpty(invalid);
  const lm = face(); lm[152].y = lm[10].y;
  assertEmpty(lm);
});

test('every eye-contour point is required: partial eyes fail closed, never create origin masks', () => {
  for (const id of EYES.flat()) {
    for (const invalid of [undefined, {}, { x: .4 }, { y: .4 }, { x: NaN, y: .4 },
      { x: .4, y: Infinity }, { x: 0, y: 0 }]) {
      const lm = face(); lm[id] = invalid;
      assertEmpty(lm);
    }
  }
  for (const ids of EYES) {
    const lm = face();
    for (const id of ids) lm[id] = { ...lm[ids[0]] };
    assertEmpty(lm);
  }
});

test('invalid/default-zero bounds do not shift usable geometry or percentiles', () => {
  const lm = face(), expected = rois(lm, W, H);
  const invalid = [null, undefined, {}, { x: 0, y: 0 }, { x: .5 }, { y: .5 },
    { x: Infinity, y: .5 }, { x: .5, y: -Infinity }, { x: NaN, y: .5 }, { x: .5, y: NaN }];
  assert.deepEqual(rois(lm.concat(Array.from({ length: 300 }, (_, i) => invalid[i % invalid.length])), W, H), expected);
});

test('missing nose, forehead, chin, lips and edges use bounded existing fallbacks, not zero/sentinels', () => {
  const groups = [[4], [10], [152], [13, 14, 61, 291], EDGES[0], EDGES[1], EDGES.flat()];
  for (const ids of groups) {
    const missing = face(); for (const id of ids) missing[id] = undefined;
    const expected = rois(missing, W, H);
    assertBounded(expected);
    for (const invalid of [{}, { x: .5 }, { y: .5 }, { x: NaN, y: .5 }, { x: .5, y: Infinity }, { x: 0, y: 0 }]) {
      const lm = face(); for (const id of ids) lm[id] = invalid;
      assert.deepEqual(rois(lm, W, H), expected, `fallback for ${ids}`);
    }
  }
});

test('bad frame dimensions cannot create clamped fake ROIs', () => {
  for (const value of [undefined, NaN, Infinity, -Infinity, -10, 0, 1, 1.5, '640']) {
    assertEmpty(face(), value, H); assertEmpty(face(), W, value);
  }
});

test('rolled, small and frame-clipped faces keep finite bounded geometry and constant mask cardinality', () => {
  for (const angle of [-60, -35, 0, 35, 60]) {
    for (const options of [{}, { scale: .35 }, { dx: -175 }, { dx: 175 }, { dy: -100 }, { dy: 90 }]) {
      assertBounded(rois(face({ angle, ...options }), W, H));
    }
  }
});

test('periocular skin exclusion follows head roll, not only the screen vertical', () => {
  for (const angle of [-60, -35, 35, 60]) {
    const options = { angle }, { rects, masks } = rois(face(options), W, H);
    let protectedPixels = 0;
    for (const key of KEYS) {
      for (const [x, y] of samplePoints(rects[key], 2)) {
        const [u, v] = transform(x, y, { angle: -angle });
        if (!EYE_BANDS.some(r => inside(u, v, r))) continue;
        protectedPixels++;
        assert.ok(masks[key].some(r => inside(x, y, r)), `roll ${angle}: ${key} ${x},${y}`);
      }
    }
    assert.ok(protectedPixels > 100);
  }
});

test('each eye band intersects every ROI, including neck when an actual eye contour overlaps it', () => {
  for (const ids of EYES) {
    const lm = face();
    for (const id of ids) lm[id].y += .42;
    const { rects, masks } = rois(lm, W, H);
    const point = lm[ids[4]], x = point.x * W, y = point.y * H;
    assert.ok(inside(x, y, rects.neck), 'fixture must place a real contour in the neck ROI');
    assert.ok(masks.neck.some(r => inside(x, y, r)), 'neck must not be omitted from eye intersections');
  }
});
