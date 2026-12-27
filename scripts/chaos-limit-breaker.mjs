#!/usr/bin/env node

/**
 * ============================================================================
 * PulseWatch CHAOS LIMIT BREAKER - Unrestricted Out-of-Limit Stress Test
 * ============================================================================
 * Intentionally pushes the server BEYOND its limits to document exact behavior
 * at every pressure level. Server crash is acceptable and documented.
 *
 * Stages (each 10 seconds):
 *   100 → 500 → 1,000 → 2,000 → 5,000 → 10,000 → 25,000 → 50,000 req/s targets
 *
 * All requests go through the REAL client API key pipeline:
 *   POST /api/hit → validateApiKey → RabbitMQ → Consumer → DB
 *
 * No safety breaks. No auto-stop. Documents everything.
 * ============================================================================
 */

import http from 'http';
import https from 'https';
import { createWriteStream, mkdirSync } from 'fs';
import { join } from 'path';

const args = process.argv.slice(2);
function getArg(flag, def = null) {
    const i = args.indexOf(flag);
    return (i !== -1 && i + 1 < args.length) ? args[i + 1] : def;
}

const BASE_URL = (getArg('--url', 'https://api-monitoring-system-production-b5ad.up.railway.app')).replace(/\/$/, '');
const API_KEY = getArg('--api-key', process.env.PULSEWATCH_API_KEY);
const CLIENT_ID = getArg('--client-id', process.env.PULSEWATCH_CLIENT_ID);
const ADMIN_USERNAME = process.env.PULSEWATCH_ADMIN_USERNAME;
const ADMIN_PASSWORD = process.env.PULSEWATCH_ADMIN_PASSWORD;
const STAGE_SEC = parseInt(getArg('--stage-sec', '10'), 10);
const OUT_DIR = getArg('--out', './docs');

// Target ramp stages: each value is the TARGET req/s for that 10-second window
const STAGES = [
    { targetRps: 100,    label: 'Warm-Up',        color: '\x1b[32m' },
    { targetRps: 500,    label: 'Moderate',        color: '\x1b[32m' },
    { targetRps: 1000,   label: 'High Load',       color: '\x1b[33m' },
    { targetRps: 2000,   label: 'Very High Load',  color: '\x1b[33m' },
    { targetRps: 5000,   label: 'Extreme Stress',  color: '\x1b[31m' },
    { targetRps: 10000,  label: 'Breaking Point',  color: '\x1b[31m' },
    { targetRps: 25000,  label: 'Saturation',      color: '\x1b[35m' },
    { targetRps: 50000,  label: 'Destruction',     color: '\x1b[35m' },
];

const C = {
    reset: '\x1b[0m', bold: '\x1b[1m', dim: '\x1b[2m',
    green: '\x1b[32m', red: '\x1b[31m', yellow: '\x1b[33m',
    cyan: '\x1b[36m', magenta: '\x1b[35m', blue: '\x1b[34m',
};

const CLIENT_PAYLOADS = [
    { serviceName: 'order-service',        endpoint: '/api/v1/orders',          method: 'GET',  latencyMs: 65  },
    { serviceName: 'order-service',        endpoint: '/api/v1/orders/checkout', method: 'POST', latencyMs: 140 },
    { serviceName: 'order-service',        endpoint: '/api/v1/orders/track',    method: 'GET',  latencyMs: 45  },
    { serviceName: 'catalog-service',      endpoint: '/api/v1/products',        method: 'GET',  latencyMs: 35  },
    { serviceName: 'catalog-service',      endpoint: '/api/v1/categories',      method: 'GET',  latencyMs: 22  },
    { serviceName: 'auth-service',         endpoint: '/api/v1/auth/login',      method: 'POST', latencyMs: 85  },
    { serviceName: 'auth-service',         endpoint: '/api/v1/auth/verify',     method: 'GET',  latencyMs: 25  },
    { serviceName: 'payment-service',      endpoint: '/api/v1/payments/charge', method: 'POST', latencyMs: 210 },
    { serviceName: 'notification-service', endpoint: '/api/v1/notifications',   method: 'POST', latencyMs: 95  },
    { serviceName: 'search-service',       endpoint: '/api/v1/search/products', method: 'GET',  latencyMs: 55  },
];

// Big socket pool - no restraint
const httpsAgent = new https.Agent({
    keepAlive: true,
    maxSockets: 5000,
    maxFreeSockets: 1000,
    timeout: 12000,
    scheduling: 'fifo',
});
const httpAgent = new http.Agent({
    keepAlive: true,
    maxSockets: 5000,
    maxFreeSockets: 1000,
    timeout: 12000,
});

function pct(arr, p) {
    if (!arr.length) return 0;
    const i = Math.ceil((p / 100) * arr.length) - 1;
    return arr[Math.max(0, Math.min(i, arr.length - 1))];
}

function sendHit() {
    const isHttps = BASE_URL.startsWith('https:');
    const client = isHttps ? https : http;
    const agent = isHttps ? httpsAgent : httpAgent;
    const url = new URL(`${BASE_URL}/api/hit`);
    const ep = CLIENT_PAYLOADS[Math.floor(Math.random() * CLIENT_PAYLOADS.length)];

    const body = JSON.stringify({
        serviceName: ep.serviceName,
        endpoint: ep.endpoint,
        method: ep.method,
        statusCode: Math.random() < 0.95 ? 200 : 500,
        latencyMs: ep.latencyMs + Math.round((Math.random() - 0.5) * 20),
    });

    const start = performance.now();

    return new Promise((resolve) => {
        const req = client.request({
            hostname: url.hostname,
            port: url.port || (isHttps ? 443 : 80),
            path: url.pathname,
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Accept': 'application/json',
                'x-api-key': API_KEY,
                'Content-Length': Buffer.byteLength(body),
                'User-Agent': 'PulseWatch-ChaosBreaker/3.0',
            },
            agent,
            timeout: 12000,
        }, (res) => {
            res.on('data', () => {});
            res.on('end', () => {
                const latency = Math.round(performance.now() - start);
                resolve({
                    ok: res.statusCode === 202 || res.statusCode === 200,
                    code: res.statusCode,
                    latency,
                    err: null,
                });
            });
        });

        req.on('error', (e) => {
            resolve({ ok: false, code: 0, latency: Math.round(performance.now() - start), err: e.code || e.message });
        });
        req.on('timeout', () => {
            req.destroy();
            resolve({ ok: false, code: 408, latency: Math.round(performance.now() - start), err: 'TIMEOUT' });
        });

        req.write(body);
        req.end();
    });
}

async function runStage(stageNum, targetRps, label, color) {
    // Scale concurrency via Little's Law: concurrency ≈ targetRps * expected_rtt(~0.35s)
    const concurrency = Math.min(3000, Math.round(targetRps * 0.35));
    const deadline = performance.now() + (STAGE_SEC * 1000);
    const results = [];
    let completed = 0;

    console.log(`\n${C.bold}══════════════════════════════════════════════════════${C.reset}`);
    console.log(`${C.bold}Stage ${stageNum}: ${color}${label}${C.reset} — Target ${C.bold}${targetRps.toLocaleString()} req/s${C.reset} × ${STAGE_SEC}s`);
    console.log(`${C.dim}  Workers: ${concurrency.toLocaleString()} concurrent pipelines${C.reset}`);
    console.log(`${'═'.repeat(56)}`);

    const iv = setInterval(() => {
        const elapsed = (performance.now() - (deadline - STAGE_SEC * 1000)) / 1000;
        const rps = Math.round(completed / Math.max(0.1, elapsed));
        const remaining = Math.max(0, Math.ceil(STAGE_SEC - elapsed));
        const bar = '█'.repeat(Math.floor((elapsed / STAGE_SEC) * 30)).padEnd(30, '░');
        process.stdout.write(`\r  [${bar}] Hits: ${completed.toLocaleString()} | Live RPS: ${rps.toLocaleString()} | Left: ${remaining}s   `);
    }, 300);

    async function worker() {
        while (performance.now() < deadline) {
            const r = await sendHit();
            results.push(r);
            completed++;
        }
    }

    const workers = Array.from({ length: concurrency }, () => worker());
    await Promise.all(workers);
    clearInterval(iv);
    process.stdout.write('\n');

    const duration = STAGE_SEC;
    const total = results.length;
    const ok = results.filter(r => r.ok).length;
    const failed = total - ok;
    const timeouts = results.filter(r => r.err === 'TIMEOUT').length;
    const connErrors = results.filter(r => r.code === 0 && r.err !== 'TIMEOUT').length;
    const rate429 = results.filter(r => r.code === 429).length;
    const achieved = Math.round((total / duration) * 10) / 10;
    const successRate = total > 0 ? ((ok / total) * 100).toFixed(1) : '0.0';
    const latencies = results.map(r => r.latency).sort((a, b) => a - b);
    const min = latencies[0] || 0;
    const avg = Math.round(latencies.reduce((s, v) => s + v, 0) / (latencies.length || 1));
    const p50 = pct(latencies, 50);
    const p90 = pct(latencies, 90);
    const p95 = pct(latencies, 95);
    const p99 = pct(latencies, 99);
    const max = latencies[latencies.length - 1] || 0;
    const statusCounts = {};
    for (const r of results) statusCounts[r.code] = (statusCounts[r.code] || 0) + 1;

    // Determine server state
    let state = '🟢 HEALTHY';
    if (parseFloat(successRate) < 90 && parseFloat(successRate) >= 70) state = '🟡 DEGRADED';
    if (parseFloat(successRate) < 70 && parseFloat(successRate) >= 40) state = '🟠 SATURATED';
    if (parseFloat(successRate) < 40) state = '🔴 OVERLOADED';
    if (total === 0 || connErrors > total * 0.9) state = '💀 CRASHED/UNRESPONSIVE';

    console.log(`  ✅ Completed:     ${C.bold}${total.toLocaleString()}${C.reset} requests in ${duration}s`);
    console.log(`  ⚡ Achieved RPS:  ${C.bold}${color}${achieved.toLocaleString()} req/s${C.reset} (${Math.round((achieved / targetRps) * 100)}% of target)`);
    console.log(`  📊 Success/Fail:  ${C.green}${ok.toLocaleString()}${C.reset} ok | ${C.red}${failed.toLocaleString()}${C.reset} fail | Timeouts: ${timeouts.toLocaleString()} | 429: ${rate429.toLocaleString()} | Conn Err: ${connErrors.toLocaleString()}`);
    console.log(`  📈 Latency:       min: ${min}ms | avg: ${avg}ms | p50: ${p50}ms | p90: ${p90}ms | p95: ${p95}ms | p99: ${p99}ms | max: ${max}ms`);
    console.log(`  🏷️  Status Codes:  ${Object.entries(statusCounts).map(([k, v]) => `${k}:${v}`).join(', ')}`);
    console.log(`  🩺 Server State:  ${state}`);

    return {
        stageNum, targetRps, label, concurrency, duration,
        total, ok, failed, timeouts, connErrors, rate429,
        achieved, successRate, state,
        min, avg, max, p50, p90, p95, p99,
        statusCounts,
    };
}

async function verifyDb(token) {
    try {
        await new Promise(r => setTimeout(r, 3000));
        const res = await fetch(`${BASE_URL}/api/analytics/dashboard?clientId=${CLIENT_ID}`, {
            headers: { Authorization: `Bearer ${token}` }
        });
        const d = await res.json();
        return d?.data?.stats;
    } catch { return null; }
}

function generateReport(stages, startHits, endStats, elapsedMin) {
    const date = new Date().toISOString().slice(0, 10);
    const peak = stages.reduce((best, s) => s.achieved > best.achieved ? s : best, stages[0]);

    let md = `# 📋 PulseWatch — Out-of-Limit Chaos Stress Test Report\n\n`;
    md += `**Test Date:** ${date} | **Client:** \`dhruv_nakrani's Client\` (\`${CLIENT_ID}\`)\n`;
    md += `**Total Duration:** ${elapsedMin.toFixed(1)} minutes | **Total Hits Sent:** ${stages.reduce((s, r) => s + r.total, 0).toLocaleString()}\n`;
    md += `**Live Dashboard Hits Before Test:** ${startHits?.totalHits?.toLocaleString() ?? 'N/A'} | **After Test:** ${endStats?.totalHits?.toLocaleString() ?? 'N/A'}\n\n`;
    md += `> ⚠️ **This was an intentional out-of-limit chaos test.** The goal was to observe and document the server's behavior under extreme overload without any safety stops.\n\n---\n\n`;

    md += `## 1. Executive Summary\n\n`;
    md += `| Metric | Value |\n|---|---|\n`;
    md += `| Peak Achieved RPS | **${peak.achieved.toLocaleString()} req/s** (Stage ${peak.stageNum} — ${peak.label}) |\n`;
    md += `| Total Requests Sent | ${stages.reduce((s, r) => s + r.total, 0).toLocaleString()} |\n`;
    md += `| Overall Success Rate | ${((stages.reduce((s, r) => s + r.ok, 0) / stages.reduce((s, r) => s + r.total, 0)) * 100).toFixed(1)}% |\n`;
    md += `| Total Timeouts | ${stages.reduce((s, r) => s + r.timeouts, 0).toLocaleString()} |\n`;
    md += `| Total Connection Errors | ${stages.reduce((s, r) => s + r.connErrors, 0).toLocaleString()} |\n`;
    md += `| Min Latency Observed | ${Math.min(...stages.map(s => s.min))} ms |\n`;
    md += `| Max Latency Observed | ${Math.max(...stages.map(s => s.max)).toLocaleString()} ms |\n\n`;

    md += `## 2. Stage-by-Stage Behavior Matrix\n\n`;
    md += `| Stage | Label | Target RPS | Workers | Total Hits | Achieved RPS | Avg Lat | p50 | p90 | p95 | p99 | Success % | Server State |\n`;
    md += `|---|---|:---:|:---:|:---:|:---:|:---:|:---:|:---:|:---:|:---:|:---:|:---:|\n`;
    for (const s of stages) {
        md += `| Stage ${s.stageNum} | **${s.label}** | ${s.targetRps.toLocaleString()} | ${s.concurrency.toLocaleString()} | ${s.total.toLocaleString()} | **${s.achieved.toLocaleString()} req/s** | ${s.avg}ms | ${s.p50}ms | ${s.p90}ms | ${s.p95}ms | ${s.p99}ms | **${s.successRate}%** | ${s.state} |\n`;
    }
    md += `\n`;

    md += `## 3. Detailed Behavior at Each Load Level\n\n`;
    for (const s of stages) {
        md += `### Stage ${s.stageNum}: ${s.label} (Target: ${s.targetRps.toLocaleString()} req/s)\n\n`;
        md += `- **Concurrency Workers:** ${s.concurrency.toLocaleString()}\n`;
        md += `- **Total Requests Sent:** ${s.total.toLocaleString()} in ${s.duration}s\n`;
        md += `- **Achieved Throughput:** ${s.achieved.toLocaleString()} req/s (${Math.round((s.achieved / s.targetRps) * 100)}% of target achieved)\n`;
        md += `- **Successful Ingestion:** ${s.ok.toLocaleString()} (${s.successRate}%)\n`;
        md += `- **Failed Requests:** ${s.failed.toLocaleString()} (Timeouts: ${s.timeouts.toLocaleString()} | 429 Rate-Limited: ${s.rate429.toLocaleString()} | Connection Errors: ${s.connErrors.toLocaleString()})\n`;
        md += `- **Latency Profile:** Min ${s.min}ms | Avg ${s.avg}ms | p50 ${s.p50}ms | p90 ${s.p90}ms | p95 ${s.p95}ms | p99 ${s.p99}ms | Max ${s.max.toLocaleString()}ms\n`;
        md += `- **HTTP Status Codes:** ${Object.entries(s.statusCounts).map(([k, v]) => `\`${k}\`: ${v.toLocaleString()}`).join(', ')}\n`;
        md += `- **Server Health State:** ${s.state}\n\n`;
    }

    md += `## 4. Infrastructure Breaking Point Analysis\n\n`;
    const firstDegraded = stages.find(s => parseFloat(s.successRate) < 90);
    const firstSaturated = stages.find(s => parseFloat(s.successRate) < 70);
    const firstOverloaded = stages.find(s => parseFloat(s.successRate) < 40);
    md += `| Threshold | First Reached At | Target RPS |\n|---|---|---|\n`;
    md += `| 🟡 Degraded (<90% success) | ${firstDegraded ? `Stage ${firstDegraded.stageNum} — ${firstDegraded.label}` : 'Not reached'} | ${firstDegraded?.targetRps?.toLocaleString() ?? '—'} |\n`;
    md += `| 🟠 Saturated (<70% success) | ${firstSaturated ? `Stage ${firstSaturated.stageNum} — ${firstSaturated.label}` : 'Not reached'} | ${firstSaturated?.targetRps?.toLocaleString() ?? '—'} |\n`;
    md += `| 🔴 Overloaded (<40% success) | ${firstOverloaded ? `Stage ${firstOverloaded.stageNum} — ${firstOverloaded.label}` : 'Not reached'} | ${firstOverloaded?.targetRps?.toLocaleString() ?? '—'} |\n\n`;

    md += `## 5. Live Dashboard Verification\n\n`;
    if (endStats) {
        md += `After the test, the Railway backend was queried directly for the client analytics:\n\n`;
        md += `| Metric | Value |\n|---|---|\n`;
        md += `| Total Hits in DB | **${endStats.totalHits?.toLocaleString()}** |\n`;
        md += `| Unique Services | ${endStats.uniqueServices} |\n`;
        md += `| Unique Endpoints | ${endStats.uniqueEndpoints} |\n`;
        md += `| Average Latency | ${endStats.avgLatency?.toFixed(2)} ms |\n`;
        md += `| Error Rate | ${endStats.errorRate}% |\n`;
        md += `| Uptime SLA | ${endStats.sla?.uptimePercentage}% |\n\n`;
    }

    md += `## 6. How to Re-Run This Test\n\n`;
    md += `Set \`PULSEWATCH_API_KEY\` and \`PULSEWATCH_CLIENT_ID\`, or pass them with \`--api-key\` and \`--client-id\`. Optional dashboard verification requires \`PULSEWATCH_ADMIN_USERNAME\` and \`PULSEWATCH_ADMIN_PASSWORD\`.\n\n`;
    md += `\`\`\`bash\nnode scripts/chaos-limit-breaker.mjs\n\`\`\`\n\n`;
    md += `\`\`\`bash\n# Custom stages, duration and API key\nnode scripts/chaos-limit-breaker.mjs --stage-sec 10 --api-key <YOUR_KEY> --client-id <CLIENT_ID>\n\`\`\`\n`;

    return md;
}

async function run() {
    if (!API_KEY) throw new Error('Set PULSEWATCH_API_KEY or pass --api-key.');
    if (!CLIENT_ID) throw new Error('Set PULSEWATCH_CLIENT_ID or pass --client-id.');
    if (Boolean(ADMIN_USERNAME) !== Boolean(ADMIN_PASSWORD)) {
        throw new Error('Set both PULSEWATCH_ADMIN_USERNAME and PULSEWATCH_ADMIN_PASSWORD for dashboard verification.');
    }

    console.log(`\n${C.bold}╔══════════════════════════════════════════════════════╗${C.reset}`);
    console.log(`${C.bold}║  🔥 PulseWatch CHAOS LIMIT BREAKER — UNRESTRICTED   ║${C.reset}`);
    console.log(`${C.bold}╚══════════════════════════════════════════════════════╝${C.reset}`);
    console.log(`  📍 Target:        ${C.cyan}${BASE_URL}/api/hit${C.reset}`);
    console.log(`  🏢 Client ID:     ${CLIENT_ID}`);
    console.log(`  ⚡ Stages:        ${STAGES.map(s => s.targetRps.toLocaleString()).join(' → ')} req/s`);
    console.log(`  ⚠️  Safety stops:  DISABLED — will push to destruction\n`);

    // Get auth token for verification
    let token = null;
    let startStats = null;
    if (ADMIN_USERNAME) {
        try {
            const r = await fetch(`${BASE_URL}/api/auth/login`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ username: ADMIN_USERNAME, password: ADMIN_PASSWORD })
            });
            token = (await r.json())?.data?.token;
            if (token) {
                const ds = await fetch(`${BASE_URL}/api/analytics/dashboard?clientId=${CLIENT_ID}`, {
                    headers: { Authorization: `Bearer ${token}` }
                });
                startStats = (await ds.json())?.data?.stats;
                console.log(`  📊 Pre-Test Hits in DB: ${C.bold}${startStats?.totalHits?.toLocaleString() ?? 'N/A'}${C.reset}\n`);
            }
        } catch { /* auth failure - continue without */ }
    } else {
        console.log('  📊 Dashboard verification skipped (admin credentials not configured).');
    }

    const testStart = performance.now();
    const allReports = [];

    for (let i = 0; i < STAGES.length; i++) {
        const { targetRps, label, color } = STAGES[i];
        const report = await runStage(i + 1, targetRps, label, color);
        allReports.push(report);

        // Only 2s cooldown between stages (no safety breaks)
        if (i < STAGES.length - 1) {
            process.stdout.write(`${C.dim}  ⏳ 2s cooldown...\n${C.reset}`);
            await new Promise(r => setTimeout(r, 2000));
        }
    }

    const elapsedMin = (performance.now() - testStart) / 60000;

    // =========================================================================
    // FINAL SUMMARY TABLE
    // =========================================================================
    console.log(`\n\n${C.bold}╔══════════════════════════════════════════════════════════════════╗${C.reset}`);
    console.log(`${C.bold}║           🔥 CHAOS STRESS TEST — FINAL MATRIX                  ║${C.reset}`);
    console.log(`${C.bold}╚══════════════════════════════════════════════════════════════════╝${C.reset}\n`);

    console.log(
        'Stage'.padEnd(8) + ' | ' +
        'Target RPS'.padStart(10) + ' | ' +
        'Achieved'.padStart(10) + ' | ' +
        'p50'.padStart(7) + ' | ' +
        'p99'.padStart(8) + ' | ' +
        'Success%'.padStart(9) + ' | State'
    );
    console.log('-'.repeat(78));

    for (const r of allReports) {
        const stateIcon = r.state.split(' ')[0];
        console.log(
            `Stage ${r.stageNum}`.padEnd(8) + ' | ' +
            r.targetRps.toLocaleString().padStart(10) + ' | ' +
            `${r.achieved.toLocaleString()} r/s`.padStart(10) + ' | ' +
            `${r.p50}ms`.padStart(7) + ' | ' +
            `${r.p99}ms`.padStart(8) + ' | ' +
            `${r.successRate}%`.padStart(9) + ' | ' + stateIcon
        );
    }
    console.log('-'.repeat(78));

    // Verify database
    let endStats = null;
    if (token) {
        console.log(`\n${C.cyan}🔍 Verifying live database state...${C.reset}`);
        endStats = await verifyDb(token);
        if (endStats) {
            console.log(`  📦 Total Hits in DB after test: ${C.bold}${endStats.totalHits?.toLocaleString()}${C.reset}`);
            console.log(`  🌐 Unique Services: ${endStats.uniqueServices} | Endpoints: ${endStats.uniqueEndpoints}`);
        }
    }

    // Generate and write the markdown report
    const md = generateReport(allReports, startStats, endStats, elapsedMin);
    try {
        mkdirSync(OUT_DIR, { recursive: true });
        const ts = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
        const outPath = join(OUT_DIR, `CHAOS_TEST_REPORT_${ts}.md`);
        const stream = createWriteStream(outPath);
        stream.write(md);
        stream.end();
        console.log(`\n${C.green}${C.bold}📄 Chaos Test Report saved → ${outPath}${C.reset}`);
    } catch (e) {
        console.error('Failed to write report:', e.message);
    }

    const peak = allReports.reduce((best, s) => s.achieved > best.achieved ? s : best, allReports[0]);
    console.log(`\n${C.bold}🏆 PEAK THROUGHPUT: ${C.green}${peak.achieved.toLocaleString()} req/s${C.reset}${C.bold} at Stage ${peak.stageNum} (${peak.label})${C.reset}`);
    console.log(`${C.bold}📦 Total Aggregate Hits: ${allReports.reduce((s, r) => s + r.total, 0).toLocaleString()}${C.reset}\n`);
}

run().catch(err => {
    console.error(`${C.red}Fatal chaos test error: ${err.message}${C.reset}`);
    process.exit(1);
});
