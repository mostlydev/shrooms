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
