// Symbolic anatomical topology for ROI software tests, not a measured face.
exports.faceLandmarks = function faceLandmarks() {
  const points = Array.from({ length: 478 }, (_, i) => ({
    x: .5 + .24 * Math.cos(2 * Math.PI * i / 478), y: .46 + .32 * Math.sin(2 * Math.PI * i / 478), z: 0,
  }));
  const set = (id, x, y) => { points[id] = { x, y, z: 0 }; };
  for (const [id, x, y] of [[10, .5, .14], [152, .5, .78], [4, .5, .51],
    [13, .5, .63], [14, .5, .64], [61, .43, .635], [291, .57, .635], [468, .61, .4], [473, .39, .4]]) set(id, x, y);
  const edges = [[234, 93, 132, 58, 172, 127, 162, 21, 54], [454, 323, 361, 288, 397, 356, 389, 251, 284]];
  edges.forEach((ids, side) => ids.forEach((id, i) => set(id, side ? .74 - .01 * Math.sin(i) : .26 + .01 * Math.sin(i), .32 + .035 * i)));
  const eyes = [[33, 7, 163, 144, 145, 153, 154, 155, 133, 173, 157, 158, 159, 160, 161, 246],
    [263, 249, 390, 373, 374, 380, 381, 382, 362, 398, 384, 385, 386, 387, 388, 466]];
  eyes.forEach((ids, side) => ids.forEach((id, i) => set(id,
    (side ? .61 : .39) + (side ? 1 : -1) * .06 * Math.cos(Math.PI * i / 8), .4 + .018 * Math.sin(Math.PI * i / 8))));
  const brows = [[70, 63, 105, 66, 107, 46, 53, 52, 65, 55], [300, 293, 334, 296, 336, 276, 283, 282, 295, 285]];
  brows.forEach((ids, side) => ids.forEach((id, i) => set(id, (side ? .61 : .39) - .055 + .11 * (i % 5) / 4, i < 5 ? .33 : .345)));
  return points;
};
