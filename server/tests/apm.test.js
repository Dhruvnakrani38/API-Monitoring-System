import test from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { randomUUID } from 'node:crypto';
import { TraceStore } from '../src/services/apm/repository.js';
import { sanitize } from '../src/services/apm/contracts.js';
const id = '1'.repeat(32);
const row = (n, extra = {}) => ({
    traceId: id,
    spanId: n.toString(16).padStart(16, '0'),
    start: Date.now() - 500,
    duration: 300,
    type: 'server',
    name: '/orders/:id',
    ...extra,
});
const batch = (spans) => sanitize({ service: 'orders', spans });

test('32: allowlist strips credentials, headers, raw queries and arbitrary metadata', () => {
    const safe = batch([
        row(1, {
            name: '/orders?secret=privateMarker',
            query: 'select privateMarker',
            password: 'privateMarker',
            headers: { cookie: 'privateMarker' },
            target: 'https://privateMarker@example.org',
        }),
    ]);
    assert.doesNotMatch(JSON.stringify(safe), /privateMarker/);
    assert.throws(() => batch([row(2, { traceId: '0'.repeat(32) })]), { statusCode: 400 });
    assert.throws(() => batch([row(2, { parentId: row(2).spanId })]), { statusCode: 400 });
    assert.throws(() => batch(Array(51).fill(row(1))), { statusCode: 400 });
});

async function database(t) {
    const name = 'apm_' + randomUUID().replaceAll('-', '');
    const pool = new pg.Pool({ connectionString: process.env.PW_TEST_PG_URL, options: '-c search_path=' + name });
    await pool.query('CREATE SCHEMA ' + name);
    t.after(async () => {
        await pool.query('DROP SCHEMA ' + name + ' CASCADE');
        await pool.end();
    });
    const repo = new TraceStore(pool);
    await repo.init();
    return repo;
}
const local = { skip: !process.env.PW_TEST_PG_URL };
test(
    '8,33-35,37: concurrent retries, filtered search, isolation, retention and tenant quotas',
    local,
    async (t) => {
        const repo = await database(t);
        const save = (spans, tenant = 'a') => repo.save({ tenant, batch: batch(spans), queued: Date.now() - 300 });
        const rows = [row(1, { failed: true }), row(2, { failed: true, parentId: row(1).spanId, name: 'task' })];
        await Promise.all([save(rows), save(rows), save(rows, 'b')]);
        assert.equal((await repo.detail('a', id)).spans.length, 2);
        assert.equal((await repo.policy('a')).duplicates, 2);
        assert.equal((await repo.policy('b')).used, 2);
        await save([row(1), row(2, { type: 'internal', parentId: row(1).spanId, failed: true })], 'handled');
        const recovered = (await repo.list('handled', { status: 'ok' }))[0];
        assert.equal(recovered.failed, false);
        assert.equal(recovered.failed_spans, 1);
        await assert.rejects(repo.detail('other', id), { statusCode: 404 });
        const search = { id, service: 'orders', name: 'task', status: 'failed', duration: '299' };
        assert.equal((await repo.list('a', search)).length, 1);
        for (const f of [{ service: 'other' }, { name: 'absent' }, { status: 'ok' }, { duration: '5000' }]) {
            assert.equal((await repo.list('a', { ...search, ...f })).length, 0);
        }
        await assert.rejects(repo.list('a', { range: 'bad' }), { statusCode: 400 });
        await repo.policy('a', { days: 1, quota: 100, slow: 80 });
        await save([row(3, { start: Date.now() - 2 * 86400000 })]);
        await Promise.all([10, 80].map((i) => save(Array.from({ length: 50 }, (_, j) => row(i + j)))));
        const policy = await repo.policy('a');
        assert.equal(policy.used, 100);
        assert.equal(policy.dropped, 3);
        assert.ok(policy.delay_ms >= 300);
        await repo.pool.query('UPDATE apm_spans SET start_ms=0 WHERE tenant=$1', ['a']);
        assert.equal((await repo.list('a')).length, 0);
        await repo.purge();
        assert.equal((await repo.pool.query('SELECT * FROM apm_spans')).rows.length, 4);
    }
);

import { overview, regression, heapGrowth } from '../src/services/apm/analytics.js';
import { AlertEvaluator } from '../src/services/alerts/services/AlertEvaluator.js';

test(
    '15-22,27-30: operation trends, edges, retries, pool and release comparisons, regression alerts',
    local,
    async (t) => {
        const repo = await database(t);
        const now = Date.now();
        const save = (service, release, spans, runtime) =>
            repo.save({ tenant: 'client', batch: sanitize({ service, release, spans, runtime }), queued: now });
        const parentId = row(1).spanId;
        await save('orders', 'r1', [row(10, { duration: 100, start: now - 80000, traceId: 'a'.repeat(32) })]);
        await save('orders', 'r2', [
            row(1, { duration: 200, start: now - 500 }),
            row(2, { type: 'http', name: 'GET', target: 'local', parentId, retry: 1 }),
            row(3, { type: 'consume', name: 'consume', target: 'mail', parentId, queueMs: 250 }),
            ...Array.from({ length: 5 }, (_, i) =>
                row(15 + i, {
                    type: 'postgres',
                    name: 'SELECT',
                    target: 'PostgreSQL',
                    fingerprint: 'abcdef0123456789',
                    parentId,
                    failed: i === 0,
                })
            ),
        ]);
        await save('inventory', 'r1', [row(9, { parentId: row(2).spanId })]);
        const instance = randomUUID();
        const series = Array.from({ length: 6 }, (_, i) => ({
            id: randomUUID(),
            instance,
            start: now - 200000 + 30000 * i,
            heap: 2e6 + i * 2e6,
            rss: 10e7,
            cpu: 44,
            eventLoop: 10,
            gcMs: 9,
            gcCount: 2,
            intervalMs: 30000,
            requests: 50,
            active: 2,
            idle: 3,
            waiting: 1,
        }));
        for (const sample of series) await save('orders', 'r2', [], sample);
        assert.equal(heapGrowth([...series].reverse()), false);
        const view = await overview(repo.pool, 'client', { service: 'orders' });
        assert.equal(view.runtime[0].growth, true);
        assert.equal(view.runtime[0].latest.waiting, 1);
        assert.equal(view.services[0].requests, 2);
        assert.equal(view.databases[0].repeated, 1);
        assert.equal(view.databases[0].failures, 1);
        assert.equal(view.databases[0].slow, 5);
        assert.equal(view.dependencies.find((e) => e.target === 'inventory').retries, 1);
        assert.equal(view.dependencies.find((e) => e.kind === 'consume').delay, 250);
        assert.equal(view.releases.length, 2);
        assert.equal(
            view.history.filter((h) => h.kind === 'postgres').reduce((n, h) => n + h.calls, 0),
            5
        );
        assert.deepEqual((await overview(repo.pool, 'other', {})).services, []);
        const rule = {
            id: 1,
            client_id: 'client',
            service_name: 'orders',
            window_minutes: 1,
            metric: 'apm_regression',
            name: 'Regression',
            threshold: 40,
            operator: '>',
        };
        assert.equal(await regression(repo.pool, rule, now), 100);
        assert.equal(await regression(repo.pool, { ...rule, service_name: 'missing' }, now), null);
        const actions = [];
        const evaluator = new AlertEvaluator({
            regression: (r) => regression(repo.pool, r, now),
            alertRepository: {
                findOpenIncident: async () => (actions.length ? { id: 1 } : null),
                openIncident: async () => actions.push('open'),
                resolveIncident: async () => actions.push('resolve'),
            },
        });
        await evaluator.evaluateRule(rule);
        await evaluator.evaluateRule({ ...rule, service_name: 'missing' });
        await evaluator.evaluateRule({ ...rule, threshold: 200 });
        assert.deepEqual(actions, ['open', 'resolve']);
    }
);
