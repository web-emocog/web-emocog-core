# Product capacity audit (local, 2026-12-04)

## What changed

- Full aggregate admission: nominally valid sessions could exceed both the
  previous 4 MiB parser and the 100,000-key structural guard. The browser,
  default API and production Compose now share a 24 MiB UTF-8 limit for
  `POST /ingest`; the production proxy configuration is 55 MiB. The two
  closed trial/plan trees have a separate, bounded 1,200,000-key allowance,
  including dense valid-time partitions. Other JSON trees did not gain keys.
  Other trees retain 100,000 keys and other routes retain their body limits.
  Depth, rows, raw-media policy, consent, idempotency and tenant scope stay
  enforced. The upload deadline scales with byte size; it is not an unlimited
  timeout or a guarantee on slow uplinks.
- Periodic network checkpoints scale from the normal 30 s cadence up to 3 min
  for large bodies, based on the last built packet. Local durable checkpoints,
  explicit recovery checkpoints and the final upload are not deferred by this
  policy. A 15 MiB packet uses a 120 s period. No extra sample trimming.
- Publication reserves space for up to three attempts: 1,666 planned trials
  under the 5,000-record transport limit. Previously published protocols are
  not rewritten. Checkpoint upload cannot advance past a failed durable write;
  a historical stale final retains its original packet for manual reconciliation.
- Analytics applies a 64 MiB snapshot-input budget before loading JSON into
  Node. Explicit session selection narrows reads; for a session report from a
  group snapshot, only that session's feature payload is read into Node.
- Session-local presentation IDs no longer concatenate several long protocol
  IDs into a potentially invalid result. The stored plan's old IDs still match
  stored trials by exact identity, and the next ID remains unique by sequence.
- The precheck contour fails on analyzer errors instead of showing a successful
  pose status from an invalid frame. The authenticated BPM diagnostic again
  measures the legacy accepted/publication gates; the participant runner still
  uses the fixed research pair. No scientific threshold or score changed.

## Evidence and limits

The synthetic 8 h fixture retains 5,000 results, 5,000 actual presentations,
200 planned blocks, 57,600 observations per channel (packing stress at 2 Hz),
and 2,000 diagnostic gaps. The wire is 15,441,108 bytes (14.73 MiB), leaving
38.6% of the configured byte ceiling. The previous parser returns 413 and
the previous key guard separately rejects the parsed payload. Under the new
limits the body, results, full plan and both channels passed parsing, schema,
authenticated HTTP and PostgreSQL persistence without trimming. This is a
representative dense stress fixture, not a proof over all possible
combinations of individual schema maxima. Raw full-session local downloads
are not upload bodies; existing channel retention limits still apply.

HTTP rollback is server-first forward: deploy the aligned API/config before
the new client. Rolling the API back to 4 MiB leaves larger durable packets
intact but again rejects their transport; do not rewrite failed packets or
change their final keys. No database migration or production data was changed.
Windows hardware, OS sleep, long-term camera/thermal stability and production
concurrent ingest capacity are separate acceptance checks.

## Frame budget

Local Chromium on Apple M4 Pro, real worker models, same locked 640x480 clip
through a canvas MediaStream with body enabled; no physical camera. The two
completed before/after pairs used 45 s and 35 s measurement windows. One extra
repeat stopped because the diagnostic neutral warmup was not ready.

| Pair | Build | Delivered FPS | Analyzed FPS | Primary p95 / p99 | Worst 5 s |
| --- | --- | ---: | ---: | ---: | ---: |
| 1 | Before | 21.07 | 21.04 | 18.6 / 19.7 ms | 15.2 FPS |
| 1 | After | 26.18 | 26.18 | 17.7 / 20.6 ms | 22.0 FPS |
| 2 | Before | 20.29 | 20.26 | 17.3 / 19.5 ms | 16.8 FPS |
| 2 | After | 26.60 | 26.60 | 16.4 / 19.3 ms | 24.6 FPS |

No module errors or missed delivered frames in the two candidate runs. Both
candidate processing runs are inside the 30 ms p95 budget; the first still
fails the 3 s sustained-drop criterion. Different input cadence and fixed
ordering prevent attributing the average FPS difference to the changes.
There was no 10–15 minute physical-camera or Windows check in this audit.

## Regression runs

- Node: 1,662 passed, 12 skipped; the eight selected database tests passed
  separately on disposable PostgreSQL.
- Browser: 50 selected final regressions in Chromium and Firefox, 93 FPS /
  duplicate-work checks in three engines, and 2 additional WebKit capacity
  checks passed. The initial wider default run stopped after 232 passes and six
  failures; the six related cases were retested successfully after the fixes
  or test-fixture corrections. The whole 1,276-test default matrix was not run.
- 52 deployment tests, TypeScript checking, public asset staging, release audit
  and `git diff --check` passed.
