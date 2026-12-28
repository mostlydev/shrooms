# Portal feedback drill

Use an isolated checkout with its development dependencies installed, Node 22+
and desktop Google Chrome. Install Playwright in a disposable directory if
the package is not already resolvable. For example, on macOS or Linux run

```sh
driver=$(mktemp -d)
npm install --prefix "$driver" --ignore-scripts playwright@1.58.2
NODE_PATH="$driver/node_modules" node --import tsx scripts/portal-load.mjs orrery
NODE_PATH="$driver/node_modules" node --import tsx scripts/portal-load.mjs lens
```

Set `CHROME_PATH` to override Playwright's installed Chrome channel. Each run
creates a temporary home, a new browser profile, a loopback portal, 20 rooms
and 70 workers. The two harness adapters are test doubles. They provide the
catalogs, session IDs, liveness and model-control results. Real room events,
snapshot projection, HTTP actions, server reconciliation and SQLite records
drive the checks. No installed worker, provider account or active room is used.

## What to look for

* Orrery stages 50 changes, checks draft isolation across rooms, and reloads.
  If the edit is lost it records the failure and stages it again to exercise
  the rest of the scenario. Double-clicking Apply must admit one operation.
  The browser loses the successful HTTP receipt. The operator resizes,
  changes rooms and types during a burst of room messages, goes offline and
  reconnects, then reloads while work is queued. One busy worker must wait
  for its turn to end. One adapter deliberately refuses. The drill checks
  the visible result, dispatch count, batch rows and all 70 effective models.
* Lens stages an individual change, checks it after reload, and requests
  a slow catalog refresh on another worker. It checks that the backend
  accepted exactly one refresh and no model mutation.
* Model responses are delayed by 650 ms. An application-level receipt does
  not prove that a worker applied the model. The daemon ticks explicitly
  during the batch drill so that the checks can inspect the waiting state.

## Reading the results

The output gives milliseconds by action and nearest-rank p50, p95, p99,
maximum, count over 250 ms and missing responses. A missing response,
over-budget sample, page error or failed assertion fails the run.
Use the sample count when interpreting percentiles. On a short run the
upper percentiles can all equal the maximum.

For trusted events the clock starts at the browser's event timestamp,
including any queue delay before the handler runs. For synthetic select changes it
starts at the scheduled input deadline inside Chrome. This includes delay
on the renderer thread and excludes time the Node driver spends blocked
on the backend before scheduling the selection. The end is the frame after the
first on-screen matching status or destination is observed, allowing a
paint opportunity. This is a browser timing estimate. It does not measure
physical display latency. Record browser version, host load and the exact
revision alongside the output. A passing run covers the named interactions
only.

## Paired host control

Append `--paired` after the theme. Each measured action is followed by a similar
input on a minimal page in the same Chrome process. Both use the same two-frame
visibility check. The paired run changes the spacing between interactions.
Compare both distributions and retain every miss, even when the control is slow.
Do not subtract one sample from the other.

Lines beginning with `{"kind":` are JSON. Each includes the host's one-minute
load average and wall-clock time. For `paint` and `control`, `inputDelay` is
the time before the capture listener and `ms` includes that delay. The portal
process RSS is in bytes. The `http` records time the intercepted model action
through its response before the artificial delay or drop. A successful apply
response measures admission, leaving verification to the worker assertions.

## Sustained traffic and interruptions

From the same isolated checkout, run two cycles with a 30-second minimum
message burst per Orrery cycle. Keep the raw log, including any failures.

```sh
NODE_PATH="$driver/node_modules" node scripts/runtime-drill.mjs 2 30 >runtime.log 2>&1
```

The POSIX runner bounds each child to the burst duration plus four minutes.
It pairs Orrery with the [recovery drill](recovery-drill.md), then Lens with
the in-turn, keeper replacement, outage, start-order and late-intake tests.
These use separate temporary profiles on the same host. Kill points are in
the recovery fixture only. An earlier failure keeps the runner's exit
status nonzero even if a later cycle passes. Check each test count against
the candidate under test. The blocked liaison case needs the request wait
age change. The 43-minute age is simulated, while hook and ack delays are
timed on the host.

To run just the sustained browser leg, append `--seconds=30` to the Orrery
command. This implies `--paired`. The loopback portal runs in a child
process and reads the same SQLite stores. A second child runs the synthetic
sender, including its own pacing timer. The parent hosts the real Unix
socket intake, daemon, fake workers and browser driver. The sender addresses
a dedicated worker and repeats each request key. The parent checks for one
prompt, records a receipt, checks that this did not imply an answer, and
verifies completion.
One request is outstanding at a time, with 250 ms between requests.
A separate stream of room broadcasts runs during the settings batch.
This measures contention with a paced sender. It cannot establish the
maximum sustainable open-loop arrival rate.

* `intake.handler` measures the daemon handler only. `beforeIntake` includes
  sender work and the wait to enter that handler. `roundtrip` ends when
  the room request returns. `receipt` also includes the idempotency check
  and fake worker acknowledgment. All times are milliseconds.
* `atIntake` and `queued` sample journalled input depth after intake and
  after completion. A zero sample cannot rule out a queue between samples.
* `snapshot` reports the portal's projection time and process RSS.
  `paint` and `intake` report the parent RSS. Compare first, peak and final
  RSS within a cycle. Each new cycle starts fresh processes.
* Separately, on a commit with staged checkout builds, run
  `node scripts/install-interruption.mjs`. This clones the committed tree
  into a private directory, uses the checkout's installed dependencies,
  kills only the fixture compiler before emission, and checks CLI startup
  and theme coherence through an upgrade and rollback. A fixture import
  switches builds after Node resolves the CLI entry but before the CLI runs.
  A silent exit with status zero fails the check. The drill tests
  neither database downgrade nor live service restart.

### Locating a slow receipt

`intake` records use the host monotonic clock in milliseconds across both
processes. Only `at` is wall time. Use the same `n` throughout one request.

* The parent posts the next deadline `due` over IPC at `issued`. The sender
  receives it at `scheduled` and calls the room service at `start`. Lateness
  against the deadline is `issueDelay`, outside the receipt measurement.
* `connectAt` precedes the connection attempt. `writeAt` is the call to
  write on the fixture socket. `intakeAt` is handler entry after framing.
  `wireWait` includes any scheduling delay between those observations.
* The first answer bytes arrive at `answerAt`. The request returns at
  `returnAt`. After checking the repeated key the sender reports to the
  parent at `sentAt`. The parent resumes at `resumed`. The fake worker's
  acknowledgment commits by `ackAt`. Thus receipt includes the explicit
  retry and IPC, which can be inspected separately.
* `senderLag` and `daemonLag` give the worst excess over a 10 ms heartbeat
  since each process's previous sample and the time observed. They may
  cover the idle interval. Compare timestamps before attributing a stall.
* `ticks` records mark the fixture's accelerated 20- and four-tick loops.
  Compare with the same command plus `--yield-ticks` to let socket I/O
  run between ticks. Neither loop reproduces a live daemon's tick cadence.

## Display and renderer slowdown

Use the same browser binary, profile setup, workload duration and machine for
each side of a comparison. For example, with Playwright's Chromium headless
shell installed and `CHROME_PATH` set to that executable, run each separately.

```sh
NODE_PATH="$driver/node_modules" node --import tsx scripts/portal-load.mjs orrery --seconds=45 --slow=1
NODE_PATH="$driver/node_modules" node --import tsx scripts/portal-load.mjs orrery --seconds=45 --slow=15
```

`--slow=N` enables the paired control and sets Chrome's CPU throttling rate on
both the portal and control targets via CDP. Use an integer from 1 (normal)
to 100. It leaves the daemon, sender and host settings alone. A slowdown
experiment does not reproduce system contention or predict a user's latency.

The browser record includes the executable name, version and CPU rate. On
macOS the drill reads the main display's sleep state at launch and teardown.
Other systems and failed probes report `unknown`. Matching start and end
states cannot exclude a change during the run. The paired drill also records
20 blank control frame intervals before starting traffic. A stalled sample
reports zero intervals and null timings. Installed Chrome can slow frame
delivery while the display sleeps. Keep those results separate from awake
runs and from headless shell runs. Compare matching room-switch labels and
keep the absolute maximum and every miss alongside the paired differences.
