# PR 199 FPS integration and module coverage

## Scope and decision

Integrate FPS commit `5c9e18a` into the existing long-session delivery branch,
whose pre-integration commit is `b9bd2b842158b76659f96fc31d241a8493f2d106`.
Keep both commits in history using a normal merge, not squash/rebase. No merge
to develop/main or deployment is performed by this work.

The changes do not disable a module, lower a scientific threshold, change a
model, alter physiology formulas or force a different CPU/GPU delegate. Retain
the 4 MiB body budget, final-packet identity, consent/auth and retry behavior.
The new bounded diagnostic fields are an optional, closed-schema extension;
deploy the accepting API before the new client graph.

## Matched input coverage

The uncontrolled video-to-canvas FPS comparison in the November 30 report is
not a sufficient non-regression proof for coverage: it delivered different
frame counts and sometimes no physiology publications. Do not equate equal
missing channels with unchanged useful coverage.

The additional control runs the old and merged orchestrators on identical
captured-frame timestamps, inputs and model-adapter responses. It uses the real
emotion, eye, multimodal, quality-detector and physiology publication code.
Inference and the physiology engine output are controlled synthetic fixtures,
not camera measurements. Compare complete downstream traces, not just totals.
The baseline fixture was generated from the pre-FPS PR199 source and remains
fixed in CI; tests do not require Git history or regenerate their expectation.

All cases represent 60 seconds. Counts below are identical before and after.

| Input | Completed primary | Eye samples | Emotion valid samples | Head samples | Pose / segment calls | Fresh heart / breath publications |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| v1, 30 FPS | 1800 | 1800 | 283 | 600 | 300 / 599 | 60 / 60 |
| v2, 30 FPS | 1800 | 1800 | 275 | 600 | 299 / 120 | 60 / 60 |
| v2, 2 s face loss and valid-time break | 1800 | 1740 | 265 | 600 | 299 / 120 | 39 / 19 |
| v2, 15 FPS input | 900 | 900 | 275 | 450 | 280 / 113 | 60 / 60 |
| v2, 80 ms inference adapter | 742 | 742 | 223 | 371 | 212 / 106 | 58 / 58 |

Gaze, QC, multimodal dispatch and physiology opportunities also match exactly.
All cases retain single-flight ownership and release every timer on stop.
The face-loss case retains the expected `face_missing` issue and the real
physiology fresh-window behavior: heart and breathing coverage recover at
different times. A negative control deliberately removes the physiology
consumer and proves that the regression oracle detects the lost publications.

This establishes unchanged routing and publication behavior for matched
inputs, not clinical coverage, physiological accuracy or real Windows FPS.
Actual Windows camera/driver acceptance and laboratory heart/breath validation
are still required. The earlier failed physical-performance criteria are not
relabelled as successful by these functional tests.

## Integration and delivery checks

- Resolved only cache-version merge conflicts, preserving size-related code
  and newer checkpoint/persistence import versions from the 413 fix.
- Updated transport test imports to the canonical graph; do not fetch an old
  module URL after the browser is deliberately put offline.
- The pre-existing PR199 CI failures in offline/reconnect and page-exit tests
  used obsolete module URLs. The combined graph passes these scenarios locally
  without weakening assertions, adding retries or skipping tests.
- A real API/PostgreSQL test accepts a final packet above 2 MiB with both
  scheduling and delegate-probe diagnostics, preserves all cognitive results
  and exact diagnostics in JSONB, rejects an invalid credential with 401, and
  acknowledges an identical final retry idempotently.
- A browser 413/reload control preserves the same packet bytes, finish key,
  2500 synthetic results and new scheduling fields across IndexedDB recovery.
- No participant recordings, source exports, tokens, private reference data,
  browser traces or temporary databases are committed.

## Verification

- Complete API/unit/contract command on Node 22.23.5: 1475 passed, 9 skipped
  test entries, zero failures. Integration suites needing PostgreSQL or other
  optional system runtimes were not counted as passed by that command.
- Real API/PostgreSQL 16.10 published-policy/large-final tests: 5 passed,
  no skips, no failures, only a new disposable loopback database.
- Matched-input regression and negative control: 6 passed, included in the
  complete API suite above.
- FPS/duplicate work/module ownership: 93 passed across Chromium, Firefox,
  WebKit.
- Participant recovery and stimulus isolation: 153 passed across those engines,
  including the previously failing page-exit assertion.
- Real API/IndexedDB/offline/reconnect: 24 passed across those engines.
- Large final 413/reload with diagnostics: 3 passed across those engines.
- Pinned native model/Worker/fallback/cleanup tests: 60 passed across those
  engines, native Chromium GPU option enabled.
- Browser total for this integration: 333 passed with zero configured retries.
- TypeScript and public staging passed; 302 allowlisted files, with no change
  to the existing public/staff/authenticated entrypoint counts.

The frozen model assets and the physiology, emotion, QC and multimodal
algorithm sources are unchanged. The production frame-loop differences are
bounded diagnostics; per-sample geometry and precheck history changes preserve
their existing consumers and are covered separately.

The original 413 report and standalone FPS report describe their historical
runs. This report is the integration result; it is not a new FPS speedup claim.
