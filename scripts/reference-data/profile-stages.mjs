// Diagnostic-only instrumentation of first-party code served by the private
// replay harness. Production sources, model inputs and formulas are unchanged.
export function profileFaceStages(source, faceInput = 'bitmap', faceOutputs = 'full', faceCanvas = 'default') {
  if (!['bitmap', 'imageData'].includes(faceInput)) throw new Error('invalid_reference_face_input');
  if (!['full', 'used'].includes(faceOutputs)) throw new Error('invalid_reference_face_outputs');
  if (!['default', 'compute'].includes(faceCanvas)) throw new Error('invalid_reference_face_canvas');
  if (faceCanvas === 'compute') {
    const modelCanvas = "...(typeof document === 'undefined' ? { canvas: createAnalysisCanvas() } : {})";
    const original = source.includes(modelCanvas) ? modelCanvas : 'canvas: createAnalysisCanvas()';
    if (source.split(original).length !== 2) throw new Error('reference_profile_source_changed');
    source = source.replace(original, original.replace('createAnalysisCanvas()', `(() => {
      const canvas = createAnalysisCanvas();
      if (!canvas.getContext('webgl2', { antialias: false, depth: false, stencil: false, preserveDrawingBuffer: false })) {
        throw new Error('reference_compute_context_unavailable');
      }
      return canvas;
    })()`));
  }
  if (faceOutputs === 'used') {
    // Match the model options, even when the Worker also forwards this setting.
    const modelSetting = /runningMode: this\.runningMode,\s+outputFaceBlendshapes: this\.outputFaceBlendshapes,/g;
    const matches = [...source.matchAll(modelSetting)];
    if (matches.length > 1 || (!matches.length && source.includes('outputFaceBlendshapes: this.outputFaceBlendshapes,'))) {
      throw new Error('reference_profile_source_changed');
    }
    const original = matches[0]?.[0] ?? (source.includes('outputFaceBlendshapes: true,')
        ? 'outputFaceBlendshapes: true,' : 'runningMode: this.runningMode,');
    if (source.split(original).length !== 2) throw new Error('reference_profile_source_changed');
    source = source.replace(original, matches.length ? original.replace('this.outputFaceBlendshapes', 'false') : original.startsWith('runningMode')
      ? original + '\n                outputFaceBlendshapes: false,' : 'outputFaceBlendshapes: false,');
  }
  const edits = [
    ['const mpResults = this.faceLandmarker.detectForVideo(videoElement, timestamp);',
      `const inferenceStarted = performance.now();\n            const mpResults = this.faceLandmarker.detectForVideo(${faceInput === 'imageData' ? 'imageData' : 'videoElement'}, timestamp);\n            const inferenceFinished = performance.now();`],
    ['analysisTime: Math.round(analysisTime)',
      'analysisTime: Math.round(analysisTime),\n                replayStageMs: { pixels: inferenceStarted - startTime, inference: inferenceFinished - inferenceStarted, derived: performance.now() - inferenceFinished }'],
  ];
  for (const [before, after] of edits) {
    if (source.split(before).length !== 2) throw new Error('reference_profile_source_changed');
    source = source.replace(before, after);
  }
  return source;
}
