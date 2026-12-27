# Distributed tracing and application performance monitoring

## Run a complete trace locally

Start the [local stack](LOCAL_RUN.md), sign in, and open [APM](http://127.0.0.1:5173/apm). From the repository root, run the following command.

```powershell
node --env-file=.env.pwlocal scripts/verify-local.mjs --apm
```

The check generates a [failed checkout](http://127.0.0.1:3002/api/demo/checkout?fail=1) and a [successful checkout](http://127.0.0.1:3002/api/demo/checkout). Both simulate one failed attempt before a retry. They use the local inventory service, a read-only MongoDB lookup, a short PostgreSQL delay and five repeated selects, and a RabbitMQ message. The failing request intentionally returns HTTP 500 and appears in Errors. These requests contribute to local metrics. No remote integrations are needed.

1. Open the trace URL printed by the check. Select a bar to inspect its timing, parent, status and dependency. Select **View CheckoutError** to inspect the stack. **Open trace waterfall** returns to the failing span.
2. Inspect **Databases** for the repeated query and slow statement. A threshold of 200 ms is the default. Open **Service map** to see inventory, database and queue edges.
3. Check **Runtime** for process and connection metrics. The local demo sends samples every 10 seconds. Dashboard queries refresh every 15 seconds.
4. In **Alerts**, select **APM p95 increase (%)**. A rule with threshold 30, operator greater than and a five-minute window compares the last five minutes of recorded server latency with the preceding five minutes. It uses the existing incident and notification workflow. Missing measurements or a zero baseline leave the current state unchanged.

## Instrument another Node service

The [reference SDK](../demo/code_architecture/tracing.js) uses the OpenTelemetry Node provider, W3C trace context and HTTP, pg, MongoDB and amqplib instrumentation. Install the matching dependencies from the [demo package](../demo/code_architecture/package.json). Load the SDK before importing Express or instrumented drivers. Keep credentials in the server environment. Configure `PULSEWATCH_API_KEY`, `PULSEWATCH_URL`, `PULSEWATCH_SERVICE_NAME`, `PULSEWATCH_RELEASE` and `PULSEWATCH_VERSION`. The included demo enables tracing with `PULSEWATCH_TRACING=1`.

```js
const sdk = require('./tracing').start({ express: true });
const monitor = require('./monitoring');
const app = require('express')();
app.use(sdk.middleware);
app.use(monitor());
// Register routes here. Forward exceptions to Express.
app.use(monitor.captureError);
// Register the final application error handler after captureError.
```

Call `sdk.trackPool(pgPool)` for each active PostgreSQL pool. The returned function detaches the pool. Use `sdk.operation('cart.total', calculateTotal)` for custom async spans and `sdk.retry('inventory.lookup', lookup, 1)` for an explicitly retryable operation. The callback receives a zero-based attempt number. Use retries only for operations safe to repeat. Call `await sdk.shutdown()` on process exit. With `express: true`, register the lightweight Express middleware exactly once. The generic mode instruments Node HTTP servers directly. Outgoing tracing covers Node HTTP/HTTPS calls including Axios. The built-in fetch client is outside this integration.

## Data flow and controls

The SDK sends a restricted JSON representation of OpenTelemetry spans to the PulseWatch collector route. It does not require a standalone Collector. Use the PulseWatch batch format with this endpoint. Other OpenTelemetry exporters would need an adapter for OTLP payloads. The API validates the ingest key, derives the tenant, rejects malformed batches, removes extra fields and publishes to a dedicated RabbitMQ queue. The worker uses PostgreSQL for the span store, aggregates, runtime samples and quotas. MongoDB retains existing hits and exception details with trace and span IDs. A single PostgreSQL transaction protects quota checks, deduplication and counters across workers.

| Endpoint | Purpose |
| --- | --- |
| POST `/api/apm/collect` | Ingest-key authentication. At most 50 spans per batch. HTTP 202 confirms queue acceptance. |
| GET `/api/apm/traces` | Search by `id`, `service`, operation or endpoint substring `name`, `status` of ok or failed, minimum `duration` in ms and `page`. Pages contain 25 traces. |
| GET `/api/apm/traces/:id` | Up to 2,000 retained spans and 100 linked errors for the current client. A truncation flag indicates partial results. |
| GET `/api/apm/overview` | Service, dependency, query, release and process measurements. |
| GET or PATCH `/api/apm/policy` | View controls and counters. Administrators can change `days`, `quota` and `slow` together. |

All read routes require a signed-in user with analytics access. Super administrators must select a client. The list and overview support `range` values of 15m, 1h, 24h, 7d or 30d. Retention limits still apply. The explorer reports the root request outcome when present. A handled failure can coexist with a successful request. Incomplete traces use observed failures. Elapsed time spans the earliest start to the latest finish and can include asynchronous activity.

- Sampling uses `PULSEWATCH_SAMPLE_RATE` from 0 through 1 for new root traces. Existing parent decisions propagate. The default is 1 for local troubleshooting. Sampled-out requests still contribute to process throughput. HTTP hit tracking continues independently.
- The SDK buffers 2,048 spans by default, flushes every two seconds or 50 spans, and counts losses instead of blocking the service. Export failure can lose spans. RabbitMQ retries failed database writes up to three times, then parks the batch in a bounded dead-letter queue.
- The default client quota is 100,000 retained spans with seven days of retention. Telemetry settings accept 1–30 days and 100–5,000,000 spans. Runtime samples are capped separately at the smaller of the span quota and 50,000. Expired rows disappear from reads and a worker sweep removes them every ten minutes. Reducing retention can permanently remove data.
- Query fingerprints group similar driver statements. The collector excludes raw SQL, request headers, bodies, messages and arbitrary attributes from trace storage. Use non-sensitive static service, release, operation and queue names. Pattern redaction cannot recognize every secret. JSON export includes only the displayed span set and truncation flag.
- A possible N+1 pattern means at least five matching database calls under one parent. A possible memory leak means six rising heap measurements over at least two minutes with growth exceeding 20% and 5 MiB. Both are investigation signals. Self time subtracts the union of recorded child intervals. Uninstrumented work and clock differences can affect interpretation.
- Dependency success is calculated from recorded operations. Service timing includes all span types. Release comparisons use server spans only and order versions by most recent observation. The overview caps individual lists at 100 services, 100 database groups, 200 dependencies and 100 release groups. Runtime history shows up to 60 samples per process and 1,200 samples overall.

## Local verification by stage

| Stage | Feature numbers | Evidence |
| --- | --- | --- |
| 1. SDK and collection | 1 trace IDs, 2 spans, 3 parent links, 4 propagation, 5 automatic instrumentation | [SDK tests](../demo/code_architecture/tracing.test.js) exercise parallel requests, W3C headers, Express routing and child timing. |
| 2. Persistence and APIs | 7 error links, 8 search, 33 isolation, 34 retention, 37 quotas | [API flow](../server/tests/monitoring-flow.test.js) and [PostgreSQL checks](../server/tests/apm.test.js) cover authenticated reads, duplicate deliveries, cross-client access, filters, concurrent writes and expiry. |
| 3. Investigation | 6 waterfall, 21 bottlenecks, 38 export | [Dashboard tests](../dashboard/tests/apm.test.js) check overlapping intervals, panel rendering, linked errors and the downloaded JSON structure. |
| 4. Dependencies | 9 PostgreSQL, 10 MongoDB, 11 slow queries, 12 N+1, 13 pools, 14 fingerprints, 15 database dashboard, 17 outgoing HTTP, 20 retries | SDK tests run against live drivers. The checkout check confirms repeated and slow operations through the worker and API. |
| 5. Services and runtime | 16 service map, 18 publish and consume, 19 queue time, 22 dependency health, 23 CPU, 24 memory, 25 loop delay, 26 GC, 27 growth, 28 throughput, 29 releases, 30 regression alerts | SDK tests exercise process metrics and broker delivery. Database fixtures compare two releases, simulated growth and two latency windows. The alert test checks opening and resolving with an in-memory incident adapter. |
| 6. Operational controls | 31 sampling, 32 redaction, 35 collector health, 36 batching | SDK and server tests include zero sampling, sensitive markers, overflow, rejected exports, simulated outage and recovery. |

Run the server and dashboard suites from their respective directories with `node --test "tests/*.test.js"`. Run `node --expose-gc --test monitoring.test.js tracing.test.js` under `demo/code_architecture`. For full coverage, supply isolated local `PW_TEST_PG_URL`, `PW_TEST_MONGO_URL` and `PW_TEST_AMQP_URL` values. Database-dependent tests skip when their connection variables are absent.

## Local benchmarks

Run `node server/scripts/benchmark-apm.mjs` with a local test PostgreSQL URL. It uses an isolated temporary schema with 100,000 synthetic spans across 10,000 traces. It measures SQL search and report generation independently from HTTP and browser rendering. After the final request status change, the three search runs took 407, 446 and 494 ms. The three overview queries took 295, 191 and 158 ms. The test dataset used one client and ten spans per trace. The 2-second search target passed for this dataset.

Run `node demo/code_architecture/benchmark-apm.js` to compare Express with and without tracing using eight concurrent clients and a local collection sink. Set `BENCH_RATE=0.1` to test 10% sampling. Each measurement uses 1,600 requests per variant after warmup. The sink counts delivered spans and does not measure broker or persistence throughput.

| Express workload | Sampling | Median plain / traced | p95 plain / traced |
| --- | --- | --- | --- |
| Immediate response | 100% | 5.18 / 6.83 ms | 9.13 / 11.49 ms |
| 10 ms timer | 100% | 15.75 / 16.25 ms | 23.03 / 31.21 ms |
| Immediate response | 10% | 8.75 / 8.19 ms | 23.33 / 17.28 ms |
| 10 ms timer | 10% | 15.89 / 15.88 ms | 31.27 / 31.21 ms |

The full sampling run delivered 3,600 of 3,600 spans including warmup. At 10% sampling the sink received 348. Local scheduling noise was substantial. These results do not establish a universal overhead below 5%. Benchmark representative traffic before selecting a production sample rate.
