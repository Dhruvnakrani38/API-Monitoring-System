# PulseWatch local run

This setup runs a separate Docker Compose project named `pulsewatch-local`. It uses new PostgreSQL, MongoDB and RabbitMQ volumes. It leaves the existing project volumes, production settings and dashboard environment file alone.

## Start on Windows

Use Docker Desktop, Node 22, npm, Git and PowerShell. From the repository root run the following commands.

```powershell
./scripts/start-local.ps1
node --env-file=.env.pwlocal scripts/verify-local.mjs --smoke
```

Open [the dashboard](http://127.0.0.1:5173/). Sign in as **localadmin** with the value of **PW_LOCAL_PASSWORD** in the generated, Git-ignored `.env.pwlocal` file. The startup script creates it once. Keep it private and retain it with the Docker volumes. Generating a replacement file will not update database users on existing volumes.

| Local URL | Purpose |
| --- | --- |
| http://127.0.0.1:5000/ready | Check dependencies, queue depth and the embedded worker. Two consumers should be present. |
| http://127.0.0.1:3002/api/demo/endpoint-1 | Send a demo request. The middleware posts a real event to the local API. |
| http://127.0.0.1:5070/ | View recent local notification and on-call receipt metadata. The in-memory list resets when the inbox restarts. |

The local dashboard build uses the loopback API. Containers address each other by Compose name. Checks can target `http://demo:3002` and `http://api:5000`. Webhooks can target `http://inbox:5070`. The inbox accepts the paths `/slack`, `/discord` and `/webhook`. Do not put external credentials or customer data in this stack.

## Distributed tracing and APM

Open [APM](http://127.0.0.1:5173/apm). Run `node --env-file=.env.pwlocal scripts/verify-local.mjs --apm` to exercise the local checkout and inventory services. The [APM guide](APM.md) covers the six implementation stages, test coverage and overhead results.

## Error tracking

Open [Errors](http://127.0.0.1:5173/errors) and run `node --env-file=.env.pwlocal scripts/verify-local.mjs --errors` to generate and verify two simulated failures. See the [debugging guide](ERROR_TRACKING.md) for setup, filtering and retention.

## Local management and database connections

Run `node --env-file=.env.pwlocal server/scripts/verify-local-services.mjs` from the project root with the server dependencies installed. It signs in to both management apps and reads from both databases. The password names below refer to the private file `.env.pwlocal`.

| Service | Address on Windows | Account | Password setting |
| --- | --- | --- | --- |
| RabbitMQ Management | http://127.0.0.1:15672/ | local | PW_BROKER |
| pgAdmin | http://127.0.0.1:8081/ | `PW_PGADMIN_EMAIL` | PW_PGADMIN |
| PostgreSQL | 127.0.0.1 port 5432 | local | PW_POSTGRES |
| MongoDB | 127.0.0.1 port 27018 | local | PW_MONGO |

Use database `pw_local` for both stores. For MongoDB, authenticate against `admin`. In pgAdmin, expand **Servers** and open **PulseWatch Local**. Enter the PostgreSQL password when prompted. Inside Docker this connection uses host `postgres` on port 5432. RabbitMQ uses virtual host `/` and queue `local_hits`. Only its management site is published to Windows.

Existing installations can run `node scripts/create-local-env.mjs --ensure-pgadmin` to add the missing pgAdmin settings once. The startup script does this automatically. All published ports bind to 127.0.0.1.

## Verify the build

```powershell
node --env-file=.env.pwlocal scripts/verify-local.mjs --gate
node --env-file=.env.pwlocal scripts/verify-local.mjs
docker compose --env-file .env.pwlocal -f compose.local.yml exec -T api node scripts/local-audit.mjs
```

The gate checks the revision baked into the image against Git HEAD, then verifies at least one enabled synthetic check. An uncommitted app build cannot pass the revision check. The full verification command creates a temporary no-data rule, waits for two workers to evaluate it, sends a recovery event and verifies three trigger and three recovery receipts. It removes its own test rule afterward. Allow two evaluation cycles. The seeded demo check and two-step journey remain active.

The monitor runs independently of the API and reports state changes to the local inbox. Stop only the local API for a short drill, wait for an unavailable receipt, then restart and verify recovery.

```powershell
docker compose --env-file .env.pwlocal -f compose.local.yml stop api
docker compose --env-file .env.pwlocal -f compose.local.yml start api
```

Stop the whole local stack without deleting volumes with `docker compose --env-file .env.pwlocal -f compose.local.yml down`.

## Load and recovery evidence

The [test guide](MONITORING_REGRESSION_TESTS.md) explains the three disposable service URLs. Use separate test services for both drills. Never run the stress or recovery tools on customer data. For recovery use the loopback container names in the [recovery guide](PRODUCTION_READINESS.md). From the server directory, with those test URLs configured, run the following commands.

```powershell
$env:PW_LOCAL_MAX='1'
node --test --test-reporter=spec tests/monitoring-flow.test.js
Remove-Item Env:PW_LOCAL_MAX
$env:PW_RECOVERY_RECORDS='250000'
node scripts/rehearse-recovery.mjs
Remove-Item Env:PW_RECOVERY_RECORDS
```

### Observed results on 27 December 2026

The temporary API used one embedded worker and a raised test-only rate limit. Each step issued requests for five seconds and let outstanding requests finish. The load fixture used 20 endpoints and simulated an error on every tenth event. It reconciled accepted event IDs with MongoDB, the PostgreSQL replay ledger and SQL totals. The readiness probe also checked the queue and dead letters.

| Concurrent requests | Accepted per second, second run | p95 latency | Queue depth after step |
| ---: | ---: | ---: | ---: |
| 1 | 46 | 29 ms | 0 |
| 4 | 67 | 76 ms | 0 |
| 8 | 67 | 203 ms | 0 |
| 16 | 104 | 266 ms | 165 |
| 32 | 160 | 291 ms | 681 |
| 64 | 168 | 539 ms | 1,377 |
| 128 | 122 | 1,571 ms | 1,947 |
| 256 | 177 | 1,993 ms | 2,868 |
| 512 | 163 | 3,909 ms | 3,860 |

The first run peaked at 224 accepted requests per second and reconciled 5,414 hits. The second reconciled 5,926 hits and 592 expected simulated errors. Ingest failures and dead letters were zero. The queue drained in 13.28 and 13.69 seconds respectively. Peak acceptance describes a short burst. Queue growth began at 16 concurrent requests in both runs. The normal local API keeps a separate per-IP ingest limit of 1,200 requests per minute.

The recovery drill bulk-seeded 250,000 synthetic hits, restored both stores and compared raw IDs, statuses, the SQL ledger, summary and incident history. The backup took 1.37 seconds. Restoration took 11.79 seconds, with the API and standalone worker verified 23.74 seconds from restore start. The previous application accepted a login 4.13 seconds after rollback started. Replay preserved 250,000 hits, one simulated error and 50 ms mean latency. The drill used the same installed dependencies for both source revisions.

All results are local. No third-party delivery, remote deployment, production credential rotation or production capacity is implied.
