# Worker recovery drill

From a checkout with development dependencies installed, run
`node --import tsx scripts/recovery-drill.mjs` on macOS or Linux.
Pass one of `before-ack`, `active`, `cold`, `model`, `restart`, `bootstrap`,
`unsupported` or `missing` to repeat just that fault.

Each case uses a disposable home, project, room and server database. The test
starts a real loopback portal and a supervisor process using the production
Server, owner lock, intake socket and room bridge. The harness adapter is
a test double with a separate Node child. The child records each write to
disk before signalling the adapter. The drill kills only processes it spawned.

The supervisor and portal are killed after a specific milestone. In
`before-ack` the adapter has received the child's write confirmation but has
yet to acknowledge the input to the server. The next supervisor is killed
during the resume handshake. In `active` the harness child is killed first.
In `cold` two synthetic boot IDs and a liveness reader reporting an occupied
PID simulate a reboot. The machine stays up.

Recovery time includes process launch, imports, opening the databases and
either the safe hold or a fresh message, acknowledgement and room reply.
Portal startup time is separate. The recovered worker must retain the
session, have exactly one membership, reject a stale generation and leave
the stick unclaimed. A stopped worker must remain stopped. Unconfirmed
inputs must stay uncertain without a second write. The model switch must
fail if the supervisor dies before the result. An interrupted bootstrap or
unavailable conversation must stop with an explicit hold.

These checks cover the local protocol boundary. They cannot establish
whether a remote provider actually applied a request after an interrupted
write. Never resend that request on the strength of this test.
