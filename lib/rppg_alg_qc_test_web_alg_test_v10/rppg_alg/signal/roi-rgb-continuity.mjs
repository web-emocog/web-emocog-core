// Optical-input constancy is distinct from repeated timestamps or a camera diagnosis.
export class RoiRgbContinuity {
  constructor(minConstantMs) {
    this.minConstantMs = minConstantMs;
    this.lastTime = null;
    this.lastKeys = '';
    this.sameSince = null;
    this.recovering = false;
    this.freshSince = null;
  }

  observe(t, keys, state, windowMs) {
    const continuous = Number.isFinite(t) && this.lastTime !== null && t > this.lastTime && t - this.lastTime <= 250;
    const active = keys.filter(key => state[key].active);
    const identity = active.join('|');
    const sameInputs = identity === this.lastKeys;
    let unchanged = continuous && active.length > 0 && sameInputs;
    for (const key of active) {
      const rgb = state[key].rgb;
      const current = rgb.at(-1), previous = rgb.at(-2);
      if (!current || !previous || current.tMs !== t || previous.tMs !== this.lastTime
          || !['r', 'g', 'b'].every(channel => Number.isFinite(current[channel]) && current[channel] === previous[channel])) {
        unchanged = false;
      }
    }
    if (!unchanged) this.sameSince = t;
    this.lastTime = t;
    this.lastKeys = identity;
    if (active.length && t - this.sameSince >= this.minConstantMs) {
      this.recovering = true;
      this.freshSince = null;
      return 'constant_roi_rgb';
    }
    if (this.recovering) {
      if (!continuous || !active.length || !sameInputs) this.freshSince = null;
      if (active.length && this.freshSince === null) this.freshSince = t;
      if (this.freshSince === null || t - this.freshSince < windowMs) return 'roi_rgb_reacquiring';
      this.recovering = false;
    }
    return null;
  }
}
