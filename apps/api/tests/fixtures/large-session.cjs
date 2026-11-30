// Artificial bounded identifiers/conditions, never a participant data fixture.
module.exports = function largeSessionResults(count = 2500) {
  return Array.from({ length: count }, (_, index) => ({
    blockId: 'b', trialId: `trial-${index}-`.padEnd(128, 't'),
    presentationId: `presentation-${index}-`.padEnd(128, 'p'),
    stimulusId: 'synthetic-stimulus-'.padEnd(128, 's'),
    condition: 'synthetic-condition-'.padEnd(128, 'c'),
    expectedResponse: 'synthetic-expected-'.padEnd(128, 'a'),
    response: 'synthetic-response-'.padEnd(128, 'r'),
    task_id: 'simple_rt', responseMode: 'keyboard', rt: null, qualityValid: true
  }));
};
