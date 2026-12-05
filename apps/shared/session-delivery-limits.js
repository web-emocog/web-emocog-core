(function (root, factory) {
  const limits = factory();
  if (typeof module === 'object' && module.exports) module.exports = limits;
  root.WecogSessionDeliveryLimits = limits;
})(typeof globalThis === 'object' ? globalThis : this, function () {
  'use strict';
  // Aggregate JSON only. Raw recordings/frames are not an ingest body.
  return Object.freeze({ ingestBodyBytes: 24 * 1024 * 1024, admissionBodyBytes: 4 * 1024 * 1024 });
});
