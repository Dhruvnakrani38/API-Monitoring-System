import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';

// Used only by the opt-in disposable monitoring-flow fixture. No external target argument.
export async function rampIngest({ request, db, sql, origin }) {
    assert.equal(new URL(origin).hostname, '127.0.0.1');
    const ids = new Set();
    let peak = 0, slowStages = 0, expectedErrors = 0, attempts = 0, failed = 0;
    const initial = await sql.query('SELECT event_id FROM processed_metric_events');
    const stageMs = 5000;
    for (const concurrency of [1, 4, 8, 16, 32, 64, 128, 256, 512]) {
        const durations = [];
        const start = performance.now();
        const before = ids.size;
        const workers = Array.from({ length: concurrency }, async () => {
            while (performance.now() - start < stageMs && attempts < 50000 && failed < 10) {
                const sent = performance.now();
                const error = ++attempts % 10 === 0;
                try {
                    const hit = await request('hit', { method: 'GET', endpoint: '/load/' + (attempts % 20),
                        serviceName: 'load', latencyMs: 12, statusCode: error ? 500 : 200 });
                    assert.equal(hit.status, 'queued');
                    assert.ok(hit.eventId && !ids.has(hit.eventId));
                    ids.add(hit.eventId);
                    if (error) expectedErrors++;
                    durations.push(performance.now() - sent);
                } catch { failed++; }
            }
        });
        await Promise.all(workers);
        const elapsed = performance.now() - start;
        durations.sort((a,b) => a-b);
        const p95 = Math.ceil(durations[Math.floor(durations.length * 0.95)] || 0);
        const rps = Math.round(1000 * (ids.size - before) / elapsed);
        const read = performance.now();
        await request('analytics/dashboard');
        const dashboardMs = Math.round(performance.now() - read);
        const status = await (await fetch(origin + '/ready')).json();
        console.log(JSON.stringify({ concurrency, rps, p95, dashboardMs, accepted: ids.size, failed,
            depth: status.checks.rabbitMQ.depth }));
        slowStages = rps < peak * 0.95 ? slowStages + 1 : 0;
        peak = Math.max(peak, rps);
        if (failed || !status.ready || slowStages >= 2 || attempts >= 50000 ||
            p95 > 2500 || status.checks.rabbitMQ.depth > 10000) break;
    }
    const stopped = Date.now();
    const totals = async () => (await sql.query(`
        SELECT COALESCE(sum(total_hits),0)::int AS hits, COALESCE(sum(error_hits),0)::int AS errors
        FROM endpoint_metrics WHERE service_name='load'`)).rows[0];
    while ((await totals()).hits < ids.size && Date.now() - stopped < 120000) await sleep(200);
    const drainMs = Date.now() - stopped;
    const raw = await db.collection('api_hits').find({ serviceName: 'load' }, { projection: { eventId: 1 } }).toArray();
    const ledger = new Set((await sql.query('SELECT event_id FROM processed_metric_events')).rows.map(row => row.event_id));
    const ready = await (await fetch(origin + '/ready')).json();
    assert.equal(raw.length, ids.size);
    assert.equal(ledger.size, ids.size + initial.rowCount);
    assert.ok(raw.every(row => ids.has(row.eventId) && ledger.has(row.eventId)));
    assert.deepEqual(await totals(), { hits: ids.size, errors: expectedErrors });
    assert.equal(ready.checks.rabbitMQ.deadLetters, 0);
    assert.equal(ready.checks.rabbitMQ.depth, 0);
    assert.ok(ready.ready);
    console.log(JSON.stringify({ peak, attempts, failed, reconciled: ids.size, expectedErrors, drainMs }));
    assert.equal(failed, 0);
}
