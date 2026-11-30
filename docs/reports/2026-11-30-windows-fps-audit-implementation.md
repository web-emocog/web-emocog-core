# Windows FPS audit implementation

The later integration into PR199 and matched-input coverage checks are recorded
in [the December 1 integration report](2026-12-01-pr199-fps-coverage.md).

## Decision and scope

Implements the low-risk work and measurement prerequisites from the supplied
`WeCog-Windows-FPS-2026-11-30.docx`, against develop
`db6e8b079a5f9b19990a6c0fab07fa0f81fb4ba3`. It does not declare the Windows FPS
problem resolved. The supplied audit reports model calls of about 41-42 ms,
already consuming almost the whole 24 FPS interval of 41.67 ms.

The engineering reserve remains mean <=25 ms, p95 <=30 ms and p99 <=33 ms with
at least 60 completed primary frames. A protocol requiring 25 FPS does not pass
because a diagnostic experiment targets 22 FPS per five-second window and a
median of 24 FPS. These are separate criteria, not new scientific thresholds.

## Changes and deferred experiments

| Audit proposal | Implementation or decision |
| --- | --- |
| Reduce retained precheck mesh data | History keeps derived results, not `landmarks` or `blendShapes`. The 100-entry bound remains; live calibration, segmentation and frame pixels are unchanged. A 478-point result no longer keeps up to 47,800 historical point objects reachable through this history. |
| Avoid repeated geometry reads | The gaze handler passes its existing viewport into stimulus mapping. A computed media style is reused within that sample. No persistent rectangle cache, so resize, scrolling, visibility, media replacement and zoom cannot leave a cached AOI rectangle stale. |
| Explain time outside completed primary work | Add bounded notification-to-start, previous-finish-to-start and timer-lateness summaries, plus source and completed-analysis counts in aligned five-second windows. |
| Observe CPU candidate preparation | Add creation, warmup and total time, failure stage and deadline evidence to the existing precheck probe summary. Selection policy, sample count, model clocks and 1200 ms deadline are unchanged. |
| Make replay comparable to participant v2 | Construct the analyzer with v2 SDK blendshapes disabled before model initialization, as production already does. Retain landmarks, transformation matrices, all weights and confidence thresholds. Include a baseline with body pose enabled. |
| Measure GPU contention and pixel transfer | Private replay reports face round trips with/without an auxiliary request pending, and synchronous Worker request submission time by task. These are observations of overlap/submission, not GPU profiler or memory-copy measurements. |
| Force GPU face plus CPU segmentation | Available only through the existing private replay switches. Do not change the Windows default from a macOS run. |
| Relax CPU probe acceptance to 25 ms | Not enabled: a 25 ms model alone does not establish a <=25 ms full primary stage. Compare full-path timings on the affected Windows machine first. |
| Transfer frame pixels without copying | Not enabled: rPPG, segmentation and the frame owner share pixels. Detaching an ArrayBuffer could break later consumers. Profile and prove lifetime/ownership before changing this. |
| Cache stimulus rectangles across frames | Deferred beyond per-sample reuse. A persistent cache needs explicit layout, scroll, fullscreen, zoom, media-load and visual-viewport invalidation tests. |
| Lazy-load the participant bootstrap | Deferred as a separate startup/lifecycle change. It is not evidence of improved steady-state FPS and needs consent, restore, error and authorization coverage. |

## Diagnostic semantics

`tech.framePipeline.scheduling` is optional `frame_scheduling.v1`. It describes
one pipeline run, not a participant, trial, quality decision or scientific
coverage estimate. Interruption/background time can produce empty windows;
those windows are retained instead of hiding a stall. The final partial window
is identified separately and excluded from complete-window summaries.

`sourceFrames` counts the existing video observer's delivered-frame evidence.
It is not the camera's advertised rate and is not necessarily a hardware capture
counter. `overwrittenNotifications` counts replacement of pending notifications,
not confirmed camera frame loss. Window counts are attributed at notification
or completion time; a completion can cross its source notification's boundary.
These distinctions follow the browser's
[requestVideoFrameCallback semantics](https://developer.mozilla.org/en-US/docs/Web/API/HTMLVideoElement/requestVideoFrameCallback).

Memory is fixed: three 1002-bucket latency histograms and one 5001-bucket count
histogram, 64,056 bytes in typed-array storage per instance, independent of
protocol duration. Snapshots contain counters and summaries, not the arrays.
A long sleep is handled without iterating over each missing window. Extreme
count-histogram overflow produces an unavailable median, not a fabricated one.
Existing primary diagnostics remain rate-limited to about once per second and
flushed at stop. No extra inference, polling loop or frame queue was added.
An instance that has never started does not publish an active-run scheduling
summary. Restart resets these counters; they are not whole-session counters.

The private replay additionally retains bounded five-second rows, checks the
22/24 diagnostic target without changing the existing strict performance gate,
and rejects non-finite, non-monotonic or oversized timing inputs.

## Data compatibility and safety

- Extend the closed SessionFeature JSON Schema and shared TypeScript types
  together; keep the new properties optional for legacy packets.
- Generate the client-safe validation field list from the contract. Unknown,
  negative, non-finite and raw-media diagnostic values remain rejected.
- Bump changed modules and their importing owners to `20261130-fpsaudit1`;
  verify the browser graph has only one URL for each participant module.
- Include the new module in the public allowlist. No database migration or
  additional package, model, media asset or external service is introduced.
- Do not change camera constraints, model resolution, weights, single-flight
  ownership, 33 ms scheduling, auxiliary cadence, QC, gaze prediction, valid-time
  accounting, rPPG/respiration formulas, authentication or tenant scope.
- No participant recordings, landmarks, tokens, raw pixels or reference media
  are committed or sent to external services. Replay uses only the existing
  hash-locked licensed local reference cache and blocks non-loopback requests.

Roll out the accepting API/schema before the new client assets. An old API with
the new client could reject additive fields under its closed schema. Rollback
restores the previous coherent client module graph; the newer API still accepts
old packets. Do not rewrite or discard pending participant checkpoints.

## Windows acceptance still required

Use the affected laptop/camera and the same browser build, protocol, video
dimensions, power mode and model hashes. Keep pose/segmentation and their cadence
enabled in both sides. Test GPU face plus CPU segmentation first, then compare
the face delegate separately, without combining changes.

Run at least three counterbalanced five-minute pairs, then the full long
protocol and a second browser. Inspect complete five-second source/analysis
windows, the first and last minute, mean/p95/p99 primary time, delegate creation
and warmup, timer lateness, overlap, errors, signal counts and teardown. A mean
below 40 ms alone is not acceptance. Do not close the Windows FPS issue or
promote an automatic delegate/ownership change without this evidence.

The private replay can be reproduced with `scripts/reference-data/compare-pipeline.mjs`:

```sh
WECOG_BASELINE_ROOT=/absolute/frozen-baseline \
WECOG_REFERENCE_ROOT=/absolute/private-reference-cache \
WECOG_REFERENCE_AUTOMATION_ROOT=/absolute/installed-autotests \
WECOG_BASELINE_PROFILE=v2 \
WECOG_PIPELINE_BROWSERS=chromium \
WECOG_PIPELINE_VARIANTS=before-v2-body,candidate-v2-body \
WECOG_PIPELINE_REPEATS=3 \
WECOG_PIPELINE_WARMUP_MS=15000 \
WECOG_PIPELINE_MEASURE_MS=300000 \
WECOG_PIPELINE_REPORT=/absolute/private-results/comparison.json \
node scripts/reference-data/compare-pipeline.mjs
```

For isolated lab experiments only, add `WECOG_PIPELINE_FACE_DELEGATE=GPU` and
`WECOG_PIPELINE_SEGMENT_DELEGATE=CPU`, or change just the face delegate to `CPU`.
The harness verifies that the requested delegates actually became active.
The replay does not perform participant precheck/calibration or automatically
run the same-frame precheck delegate probe. It does not validate scientific
accuracy, physical camera/driver behavior or full participant-page rendering.

## Verification

- Node 22.23.5, complete API/unit/contract command: 1,463 passed, 9 skipped test
  entries and five skipped integration suites, zero failures. PostgreSQL,
  real PDF-conversion and nginx execution prerequisites were unavailable.
  The container had no external network and mounted the repository read-only.
- TypeScript autotest typecheck passed.
- FPS, duplicate work, module ownership, fractional-display geometry and
  precheck cleanup: 93 passed across Chromium, Firefox and WebKit.
- Real pinned model, Worker, mask ownership, GPU-loss fallback and error
  cleanup cases: 60 passed across the same three engines. Chromium used the
  native full-browser GPU option, not the default software-rendering flags.
- Participant runtime, validation, lifecycle, finish and retry in Chromium:
  39 passed. Combined browser total: 192 passed, no retries or skipped cases.
- Public staging accepted 301 files and the existing 11 public, 11 staff and
  one authenticated workspace entrypoint. `git diff --check` passed.
- A synthetic 100,000-update Node diagnostic loop took 6.61 ms on this host;
  its fixed histogram storage was 64,056 bytes and that sample summary was
  675 bytes. This is not a camera or inference FPS measurement.

The first Node 22 run hit the unchanged media safety floor because a 256 MiB
test tmpfs was smaller than the required 1 GiB free disk reserve. The successful
rerun used a 4 GiB virtual tmpfs capacity with the same 2 GiB container memory
limit and unchanged media security policy. No test or production quota was
relaxed to obtain a pass.

## Local replay results

Final-code exploratory comparison: macOS, Apple M4 Pro, 24 GiB RAM, native
Chromium 143.0.7499.4/ANGLE Metal, Playwright 1.57.0. Same hash-locked 640x480 reference clip,
v2 output policy, GPU face, CPU segmentation, body pose enabled, 15 s warmup and
30 s measurement per run. Order was AB, BA, AB. No other test suites ran during
the comparison. This is shorter than the five-minute Windows acceptance plan.

| Round | Version | Source FPS | Analysis FPS | Primary mean / p95 / p99 ms | Strict performance gate |
| --- | --- | ---: | ---: | ---: | --- |
| 1 | Before | 23.70 | 23.67 | 12.19 / 15.90 / 18.30 | Fail |
| 1 | Candidate | 25.06 | 25.09 | 11.37 / 15.40 / 17.90 | Pass |
| 2 | Candidate | 24.53 | 24.53 | 11.67 / 16.00 / 18.00 | Fail |
| 2 | Before | 21.63 | 21.63 | 12.13 / 16.00 / 19.10 | Fail |
| 3 | Before | 24.40 | 24.40 | 11.79 / 16.00 / 18.90 | Fail |
| 3 | Candidate | 19.76 | 19.76 | 11.73 / 16.00 / 22.80 | Fail |

All six runs completed with no reported model/technical errors and maximum one
pending request per Worker. All six met the primary latency reserve, but five
failed the existing strict FPS performance gate. The 22/24 five-second diagnostic
target passed two candidate runs and one baseline run; it did not override those
failures. The final candidate's minimum complete five-second window was 18.8 FPS.

Median run FPS was 23.67 before and 24.53 after. The candidate range of
19.76-25.09 FPS overlaps substantial delivery variability; the last candidate
was worse than its control. Source delivery and analysis moved together, but
these counters do not establish which part of the browser/canvas adapter/host
caused the variability. There is no demonstrated stable FPS gain or Windows
acceptance. Do not present the green functional suite as a green performance
gate.

The replay checks the continuous pipeline and its new instrumentation. It does
not exercise the participant precheck history or calibrated gaze UI handler;
their retention/read reductions are covered by separate regression cases, not
by a claimed FPS delta from this replay. Safe code changes are available for
review; automatic delegate, zero-copy and lazy-bootstrap promotion remain gated.

Local full artifact: `test-results/fpsaudit-ab-final/pipeline-comparison.json`
(ignored, not published). SHA-256:
`29468b972a50cd3df600627fb0cadcf6fc9593a955b863a073dfcf20ecf669e2`.
Baseline commit: `0fb4cfc58cb569363f762a1333c395be88356034`.
Baseline source hash:
`03a1491d873107469de13eec55035b8cd3e4190dc21db20e5e3c370736609395`.
Candidate source hash:
`96d02def2dec4b4e305f8f4ec0f8c2e80d330a5efd709d49e5fbdcec29d5a546`.
