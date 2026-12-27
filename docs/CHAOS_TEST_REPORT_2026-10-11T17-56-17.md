# 📋 PulseWatch — Out-of-Limit Chaos Stress Test Report

**Test Date:** 2026-10-11 | **Client:** `dhruv_nakrani's Client` (`6acb608cafe9346918f9a752`)
**API Key Used:** `[REDACTED]`
**Total Duration:** 2.0 minutes | **Total Hits Sent:** 25,628
**Live Dashboard Hits Before Test:** 3,928 | **After Test:** 18,907

> ⚠️ **This was an intentional out-of-limit chaos test.** The goal was to observe and document the server's behavior under extreme overload without any safety stops.

---

## 1. Executive Summary

| Metric | Value |
|---|---|
| Peak Achieved RPS | **459.6 req/s** (Stage 8 — Destruction) |
| Total Requests Sent | 25,628 |
| Overall Success Rate | 58.4% |
| Total Timeouts | 10,649 |
| Total Connection Errors | 0 |
| Min Latency Observed | 271 ms |
| Max Latency Observed | 14,617 ms |

## 2. Stage-by-Stage Behavior Matrix

| Stage | Label | Target RPS | Workers | Total Hits | Achieved RPS | Avg Lat | p50 | p90 | p95 | p99 | Success % | Server State |
|---|---|:---:|:---:|:---:|:---:|:---:|:---:|:---:|:---:|:---:|:---:|:---:|
| Stage 1 | **Warm-Up** | 100 | 35 | 755 | **75.5 req/s** | 472ms | 371ms | 672ms | 803ms | 2696ms | **100.0%** | 🟢 HEALTHY |
| Stage 2 | **Moderate** | 500 | 175 | 2,033 | **203.3 req/s** | 880ms | 726ms | 944ms | 1462ms | 4840ms | **100.0%** | 🟢 HEALTHY |
| Stage 3 | **High Load** | 1,000 | 350 | 2,607 | **260.7 req/s** | 1504ms | 806ms | 1225ms | 12117ms | 12223ms | **93.9%** | 🟢 HEALTHY |
| Stage 4 | **Very High Load** | 2,000 | 700 | 2,690 | **269 req/s** | 3064ms | 987ms | 12192ms | 12268ms | 12335ms | **81.1%** | 🟡 DEGRADED |
| Stage 5 | **Extreme Stress** | 5,000 | 1,750 | 3,790 | **379 req/s** | 5703ms | 983ms | 12808ms | 12971ms | 13143ms | **58.9%** | 🟠 SATURATED |
| Stage 6 | **Breaking Point** | 10,000 | 3,000 | 4,564 | **456.4 req/s** | 8627ms | 12994ms | 13634ms | 13743ms | 13838ms | **38.5%** | 🔴 OVERLOADED |
| Stage 7 | **Saturation** | 25,000 | 3,000 | 4,593 | **459.3 req/s** | 8615ms | 12600ms | 14158ms | 14374ms | 14580ms | **38.9%** | 🔴 OVERLOADED |
| Stage 8 | **Destruction** | 50,000 | 3,000 | 4,596 | **459.6 req/s** | 8410ms | 12572ms | 13571ms | 13697ms | 13796ms | **38.9%** | 🔴 OVERLOADED |

## 3. Detailed Behavior at Each Load Level

### Stage 1: Warm-Up (Target: 100 req/s)

- **Concurrency Workers:** 35
- **Total Requests Sent:** 755 in 10s
- **Achieved Throughput:** 75.5 req/s (76% of target achieved)
- **Successful Ingestion:** 755 (100.0%)
- **Failed Requests:** 0 (Timeouts: 0 | 429 Rate-Limited: 0 | Connection Errors: 0)
- **Latency Profile:** Min 271ms | Avg 472ms | p50 371ms | p90 672ms | p95 803ms | p99 2696ms | Max 10,146ms
- **HTTP Status Codes:** `202`: 755
- **Server Health State:** 🟢 HEALTHY

### Stage 2: Moderate (Target: 500 req/s)

- **Concurrency Workers:** 175
- **Total Requests Sent:** 2,033 in 10s
- **Achieved Throughput:** 203.3 req/s (41% of target achieved)
- **Successful Ingestion:** 2,033 (100.0%)
- **Failed Requests:** 0 (Timeouts: 0 | 429 Rate-Limited: 0 | Connection Errors: 0)
- **Latency Profile:** Min 397ms | Avg 880ms | p50 726ms | p90 944ms | p95 1462ms | p99 4840ms | Max 8,333ms
- **HTTP Status Codes:** `202`: 2,033
- **Server Health State:** 🟢 HEALTHY

### Stage 3: High Load (Target: 1,000 req/s)

- **Concurrency Workers:** 350
- **Total Requests Sent:** 2,607 in 10s
- **Achieved Throughput:** 260.7 req/s (26% of target achieved)
- **Successful Ingestion:** 2,448 (93.9%)
- **Failed Requests:** 159 (Timeouts: 159 | 429 Rate-Limited: 0 | Connection Errors: 0)
- **Latency Profile:** Min 351ms | Avg 1504ms | p50 806ms | p90 1225ms | p95 12117ms | p99 12223ms | Max 12,242ms
- **HTTP Status Codes:** `202`: 2,448, `408`: 159
- **Server Health State:** 🟢 HEALTHY

### Stage 4: Very High Load (Target: 2,000 req/s)

- **Concurrency Workers:** 700
- **Total Requests Sent:** 2,690 in 10s
- **Achieved Throughput:** 269 req/s (13% of target achieved)
- **Successful Ingestion:** 2,182 (81.1%)
- **Failed Requests:** 508 (Timeouts: 508 | 429 Rate-Limited: 0 | Connection Errors: 0)
- **Latency Profile:** Min 278ms | Avg 3064ms | p50 987ms | p90 12192ms | p95 12268ms | p99 12335ms | Max 12,356ms
- **HTTP Status Codes:** `202`: 2,182, `408`: 508
- **Server Health State:** 🟡 DEGRADED

### Stage 5: Extreme Stress (Target: 5,000 req/s)

- **Concurrency Workers:** 1,750
- **Total Requests Sent:** 3,790 in 10s
- **Achieved Throughput:** 379 req/s (8% of target achieved)
- **Successful Ingestion:** 2,232 (58.9%)
- **Failed Requests:** 1,558 (Timeouts: 1,558 | 429 Rate-Limited: 0 | Connection Errors: 0)
- **Latency Profile:** Min 279ms | Avg 5703ms | p50 983ms | p90 12808ms | p95 12971ms | p99 13143ms | Max 13,193ms
- **HTTP Status Codes:** `202`: 2,232, `408`: 1,558
- **Server Health State:** 🟠 SATURATED

### Stage 6: Breaking Point (Target: 10,000 req/s)

- **Concurrency Workers:** 3,000
- **Total Requests Sent:** 4,564 in 10s
- **Achieved Throughput:** 456.4 req/s (5% of target achieved)
- **Successful Ingestion:** 1,756 (38.5%)
- **Failed Requests:** 2,808 (Timeouts: 2,808 | 429 Rate-Limited: 0 | Connection Errors: 0)
- **Latency Profile:** Min 345ms | Avg 8627ms | p50 12994ms | p90 13634ms | p95 13743ms | p99 13838ms | Max 13,865ms
- **HTTP Status Codes:** `202`: 1,756, `408`: 2,808
- **Server Health State:** 🔴 OVERLOADED

### Stage 7: Saturation (Target: 25,000 req/s)

- **Concurrency Workers:** 3,000
- **Total Requests Sent:** 4,593 in 10s
- **Achieved Throughput:** 459.3 req/s (2% of target achieved)
- **Successful Ingestion:** 1,785 (38.9%)
- **Failed Requests:** 2,808 (Timeouts: 2,808 | 429 Rate-Limited: 0 | Connection Errors: 0)
- **Latency Profile:** Min 314ms | Avg 8615ms | p50 12600ms | p90 14158ms | p95 14374ms | p99 14580ms | Max 14,617ms
- **HTTP Status Codes:** `202`: 1,785, `408`: 2,808
- **Server Health State:** 🔴 OVERLOADED

### Stage 8: Destruction (Target: 50,000 req/s)

- **Concurrency Workers:** 3,000
- **Total Requests Sent:** 4,596 in 10s
- **Achieved Throughput:** 459.6 req/s (1% of target achieved)
- **Successful Ingestion:** 1,788 (38.9%)
- **Failed Requests:** 2,808 (Timeouts: 2,808 | 429 Rate-Limited: 0 | Connection Errors: 0)
- **Latency Profile:** Min 301ms | Avg 8410ms | p50 12572ms | p90 13571ms | p95 13697ms | p99 13796ms | Max 13,835ms
- **HTTP Status Codes:** `202`: 1,788, `408`: 2,808
- **Server Health State:** 🔴 OVERLOADED

## 4. Infrastructure Breaking Point Analysis

| Threshold | First Reached At | Target RPS |
|---|---|---|
| 🟡 Degraded (<90% success) | Stage 4 — Very High Load | 2,000 |
| 🟠 Saturated (<70% success) | Stage 5 — Extreme Stress | 5,000 |
| 🔴 Overloaded (<40% success) | Stage 6 — Breaking Point | 10,000 |

## 5. Live Dashboard Verification

After the test, the Railway backend was queried directly for the client analytics:

| Metric | Value |
|---|---|
| Total Hits in DB | **18,907** |
| Unique Services | 7 |
| Unique Endpoints | 196 |
| Average Latency | 79.93 ms |
| Error Rate | 3.91% |
| Uptime SLA | 96.086% |

## 6. How to Re-Run This Test

```bash
node scripts/chaos-limit-breaker.mjs
```

```bash
# Custom stages, duration and API key
node scripts/chaos-limit-breaker.mjs --stage-sec 10 --api-key <YOUR_KEY> --client-id <CLIENT_ID>
```
