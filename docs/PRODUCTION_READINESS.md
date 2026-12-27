# PulseWatch production rollout and recovery

## What was verified locally

The API and standalone worker ran against disposable MongoDB 6, PostgreSQL 15 and RabbitMQ 3 services. The review used synthetic records and local notification receivers. No production deployment, provider delivery, production backup or credential rotation was performed.

| Area | Evidence | Result |
| --- | --- | --- |
| Incident race | `incident-race.test.js` and `alert-window.test.js` | Two simultaneous evaluations produced one active incident and one delivery intent per transition and destination. Acknowledgement survived migration. |
| Delivery | `outbox.test.js` | Slack, Discord and generic payloads reached local receivers. A failed channel retried independently. Crash recovery, stale leases, retry exhaustion and revocation passed. |
| Readiness | `monitoring-flow.test.js` and `readiness.test.js` | Queue cancellation made the API unready while liveness stayed healthy. Resubscription restored readiness. The external check detected a dead letter. Separate tests simulated database faults, timeouts and stale worker signals. |
| Access and logs | `admin-scope.test.js`, `monitoring-flow.test.js`, `log-safety.test.js`, `production-settings.test.js` | Two authenticated clients stayed separate. Missing scopes and viewer triggers were rejected. Sample secrets were absent from formatted logs. Missing production settings blocked startup. |
| Scheduled requests | `outbound.test.js`, `scheduler.test.js` | Fetch mocks verified policy after interpolation. Real local checks and journeys verified concurrent scheduling. |
| Recovery | `server/scripts/rehearse-recovery.mjs` | Both dumps restored to fresh databases. Duplicate replay preserved two hits, one error, 50 ms average latency, two ledger entries and the incident history. Login and rule access worked after application rollback and re-upgrade. |

Run the [regression suite](MONITORING_REGRESSION_TESTS.md) with all three test URLs. Check that the integration tests ran. A skipped test gives no evidence of database or queue behavior.

## Before the first rollout

1. **Rotate previously committed credentials.** Provision separate database and broker accounts. Rotate the JWT signing secret and plan for reauthentication. Restrict old logs, backups and repository history. Removing literals from Compose leaves earlier copies intact. Keep secret files outside the image and source tree.
2. **Supply settings to both services.** Production Compose requires `PG_PASSWORD`, `MONGO_ADMIN_USER`, `MONGO_ADMIN_PASSWORD`, `MONGO_URI`, `RABBITMQ_PASSWORD`, `RABBITMQ_URL`, `JWT_SECRET`, `PGADMIN_EMAIL` and `PGADMIN_PASSWORD`. Use a random signing secret of at least 32 characters. Configure the AMQP URI for the configured account and `api_monitoring` virtual host. Encode credentials in connection URIs. For direct startup, `DATABASE_URL` can replace `PG_PASSWORD`.
3. **Prepare existing volumes separately.** Initialization variables provision fresh volumes only. Before enabling Mongo authentication on existing data, provision and verify an application user with access to the monitoring database. Match existing PostgreSQL and RabbitMQ passwords to the rotated settings. Validate with `docker compose -f server/docker-compose.prod.yml config --quiet` in the deployment environment.
4. **Review every enabled destination.** Configure comma-separated exact HTTPS origins, including any non-default port, with no trailing slash or path. Use `PW_CHECK_ORIGINS` for checks and journeys, `PW_WEBHOOK_ORIGINS` for notifications and additionally `PW_WRITE_ORIGINS` for methods other than GET or HEAD. Empty lists block those requests in production. The lists apply across the installation. Limit them to dedicated test systems and trusted receivers. Use network egress controls and isolated test accounts. Review every stored header, request body and step for real secrets and side effects. Keep sensitive production data out of test fixtures. Existing history needs a separate review.
5. **Rehearse in staging.** Run a trigger and resolution through each configured test receiver. Verify both delivery status and provider receipt. Connect an independent monitor to readiness. Check that an outage and recovery reach the on-call channel. Set backup retention, restore time and data-loss targets and measure them with deployment-sized data.

## Deploy and verify

Pause ingest and scheduled changes. Drain main and retry queues and pending notifications. Capture queue depths, raw hit counts, SQL totals and open incidents. Stop all old workers including the embedded worker. Take coordinated MongoDB and PostgreSQL backups while writes are paused. Store the release image, configuration version and backups separately. Verify the restores in an isolated environment.

Start one candidate API before scaling workers. Startup applies the numbered SQL files under `server/scripts/migrations` under an advisory lock. Migration 001 keeps the oldest acknowledged incident when present, otherwise the oldest active incident. It resolves other duplicates and links them through `superseded_by`. Migration 002 installs the outbox and trigger. Keep the migrations in the server image. Verify that the following query returns no rows.

```sql
SELECT rule_id, count(*) FROM alert_incidents
WHERE status <> 'resolved' GROUP BY rule_id HAVING count(*) > 1;
```

Start remaining workers on the same release. Verify login, one test hit, one dashboard increment, an isolated journey and a trigger followed by recovery. Check `GET /api/alerts/incidents` for per-channel attempts, HTTP status and delivery state. Rule responses expose channel presence as booleans. Update integrations that previously read the URLs. Reopen ingest after the checks pass.

## Monitor operations

- `/health` reports API liveness. `/ready` returns 200 or 503 after bounded dependency checks. The standalone worker uses loopback port 5001 by default. Restrict detailed readiness to the operations network at the reverse proxy.
- Poll `node server/scripts/check-ready.mjs https://monitor.example` from a separate host. Exit 0 means ready, 1 means unavailable and 2 flags dead letters, failed deliveries or delays exceeding 60 seconds. Configure the monitor to report both failures and recovery. Investigate persistent failures before clearing or archiving them.
- A worker must be subscribed and have recent successful metrics recovery and notification polls within 30 seconds and alert evaluation within 90 seconds. Queue depth excludes unacknowledged messages. `observedBacklogMs` measures how long consecutive probes saw a nonempty queue. `lastDeliveryLagMs` uses the last delivery's publish timestamp. For precise oldest-message age use broker telemetry. Pending summary age uses the oldest current pending marker.
- Delivery uses a 30-second lease, a 5-second request timeout and at most six attempts. Retryable failures back off for 5, 10, 20, 40 and 80 seconds. The dispatcher reads the current rule destination on each attempt. Drain pending jobs before changing a URL. Disabling a rule or clearing its URL prevents subsequent claims from sending to it. Rule deletion cascades to its incidents and delivery history.
- A lost acknowledgement can cause an external receiver to see a retry. Deduplicate on `Idempotency-Key` where supported. For a failed job, reconcile receiver records before manually resending. Never replay the full queue blindly.

## Roll back and restore

1. Pause writes, drain in-flight deliveries and stop **all** candidate API and worker instances. Record pending work and reconcile uncertain provider receipts. Preserve both stores and the broker queues.
2. For the previous direct-sending release used in this drill, run `ALTER TABLE alert_incidents DISABLE TRIGGER alert_transition` after the candidate has stopped. This avoids queuing a second notification while the old worker sends directly. Retain the unique index, outbox, ledger and historical rows. Avoid mixed application versions.
3. Start the previous artifact with compatible settings. Keep ingress and scheduled outbound traffic paused while checking health, login, client scope, counts and incident history. The previous version lacks the new protections. If data restoration is needed, restore the paired dumps into fresh isolated databases and compare them before switching connections. Reconcile events after the backup boundary using their original IDs on the corrected release.
4. To upgrade again, stop old processes and start one candidate. Startup recreates the enabled trigger. Verify readiness, totals, client isolation, delivery state and the test receiver before reopening traffic.

### Reproduce the local drill

Use a full checkout with commit `d46699b`, Node dependencies installed in `server`, Git, tar and Docker. Create disposable containers named `pw-critical-mongo`, `pw-critical-pg` and `pw-critical-mq`, mapping their default service ports only to 127.0.0.1. Set the three `PW_TEST_*` URLs to those exact mapped ports. Use a disposable Mongo instance with local dump access and a PostgreSQL test account with database creation privileges. Run `node server/scripts/rehearse-recovery.mjs` from the repository root. The script checks the port mappings, uses fresh database names, archives the previous source, and runs pg_dump, pg_restore, mongodump and mongorestore inside the containers. Dispose of the test containers and volumes afterward. The drill uses the current installed dependencies for both application versions and a disabled fixture rule. It verifies application and schema compatibility on small fixtures. It does not measure deployment-scale recovery or exercise real production providers.
