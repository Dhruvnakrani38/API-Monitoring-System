# PulseWatch regression tests

The numbers match the eight findings in the project review. Tests use Node's built-in runner. Install dependencies with `npm ci` in both `server` and `dashboard` first.

## Running the suite

Use disposable MongoDB, PostgreSQL and RabbitMQ services. The backend suite uses the three `PW_TEST_*` variables below. Integration tests skip when the corresponding variable is absent. Use dedicated test credentials and URLs. The GitHub Actions workflow provisions all three services separately from the release verification step.

The following PowerShell example uses the CI service ports and disposable credentials. Replace the ports and credentials if your test services use different ones.

```powershell
$env:PW_TEST_MONGO_URL = 'mongodb://127.0.0.1:27017/pw_test'
$env:PW_TEST_PG_URL = 'postgres://postgres:test_only@127.0.0.1:5432/postgres'
$env:PW_TEST_AMQP_URL = 'amqp://test:test_only@127.0.0.1:5672'
Push-Location server
node --test "tests/*.test.js"
Pop-Location
Push-Location dashboard
node --test "tests/*.test.js"
npm run build
Pop-Location
```

The backend suite creates temporary collections, a database for the HTTP test, SQL schemas and queues. Use accounts that can create and remove these resources. The HTTP test launches an Express child process and sends requests to localhost. The CLI tests use their own local HTTP server. Set `PW_TEST_REAL_TIMERS=1` for an extra timing check in a separate run of `server/tests/scheduler.test.js`. That mode waits 32.5 seconds in place of advancing the stored run times.

## Coverage

| Finding | Test files | Expected behavior |
| --- | --- | --- |
| 1. Short alert windows | alert-window | Use raw timestamps. Open once for a recent error, ignore unrelated traffic and resolve after expiry. |
| 2. Failed summary writes | metric-recovery | A failed SQL update leaves the raw hit pending until the worker can apply it. |
| 3. Duplicate events | metric-recovery, metrics-repository | Concurrent writes and replay after commit increment the hourly row once per event ID. |
| 4. Missing measurements | measurements in both apps | No invented percentiles or compliant badges. Keep valid counts and real zero latency. |
| 5. Interrupted retry | delivery, event-producer-backpressure | The broker confirms the retry or dead-letter copy before the worker acknowledges the original. |
| 6. Scheduled journeys | scheduler | Two workers claim each due job once. Disabled jobs stay idle. A manual run cannot release an active scheduled claim. |
| 7. Empty verification | verification-gate | Exit 0 for a verified pass, 1 for a failure and 2 for a skip. Both nonzero codes block the release gate. |
| 8. Inconsistent dates | analytics-client-scope, metric-recovery | Use one range across panels. Combine complete SQL hours with timestamp-filtered MongoDB records at partial hours. |

The monitoring-flow test exercises the full Express, RabbitMQ, MongoDB and PostgreSQL path. The ingest-validation test also covers the separate numeric parsing note on page 7.

## Deployment notes

See the [production rollout and recovery guide](PRODUCTION_READINESS.md) for the incident migration, notification tests, readiness checks, destination approvals and database restore drill.

- Start the updated API and workers together. Startup adds a PostgreSQL event ID table, scheduling columns, a MongoDB pending-work index and a durable RabbitMQ retry queue. Keep API and worker time zones consistent with historical SQL buckets.
- New raw hits record pending work until the SQL transaction succeeds. A worker checks every 10 seconds for work at least one minute old, in batches of 100. Historical records without a pending marker stay untouched. Existing discrepancies need a separate reconciliation plan.
- The SQL event ID table grows by one row per new event. Size it for the expected volume and replay horizon. Removing IDs too early can allow duplicate increments.
- Raw hits expire after 30 days. Older partial hours may be incomplete. The API flags those dashboard ranges and withholds SLA compliance beyond retention.
- Enabled journeys now run automatically. Review any existing journeys that send requests with side effects before rollout. A job becomes eligible after its configured interval since completion. Polling runs once per second with up to five jobs of each type per worker.
- Push and pull request checks verify a temporary local API against the checked-out revision. The optional staging workflow runs manually with an explicit PULSEWATCH_URL and PULSEWATCH_TOKEN. The target must advertise the expected PW_REVISION and have an enabled check.
