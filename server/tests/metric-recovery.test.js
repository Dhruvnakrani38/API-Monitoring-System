import test from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import pg from 'pg';
import ApiHit from '../src/shared/models/ApiHits.js';
import { AnalyticsService } from '../src/services/analytics/services/analyticsService.js';
import { ProcessorService } from '../src/services/processor/service/ProcessorService.js';
import { ApiHitRepository } from '../src/services/processor/repository/ApiHitRepository.js';
import { MetricsRepository } from '../src/services/processor/repository/MetricsRepository.js';
import { isRetryable } from '../src/shared/events/producer/RetryStrategy.js';

const hit = { eventId: 'first', timestamp: new Date(), clientId: new mongoose.Types.ObjectId(),
    apiKeyId: new mongoose.Types.ObjectId(), ip: '127.0.0.1', method: 'GET', serviceName: 'shop',
    endpoint: '/items', statusCode: 500, latencyMs: 42 };

test('a failed SQL write rejects the delivery and leaves recovery pending', async () => {
    let applied = false;
    const service = new ProcessorService({
        apiHitRepository: { save: async data => data, markMetricsApplied: () => { applied = true; } },
        metricsRepository: { upsertEndpointMetrics: async () => { throw new Error('SQL offline'); } },
    });
    await assert.rejects(service.processEvent(hit), /SQL offline/);
    assert.equal(applied, false);
    assert.equal(isRetryable({ code: '57P01' }), true);
    assert.equal(isRetryable({ code: 11000 }), false);
});

const integration = { skip: !process.env.PW_TEST_PG_URL || !process.env.PW_TEST_MONGO_URL };
async function stores(t) {
    const name = 'test_' + new mongoose.Types.ObjectId();
    const conn = await mongoose.createConnection(process.env.PW_TEST_MONGO_URL).asPromise();
    const model = conn.model(name, ApiHit.schema, name);
    t.after(() => model.collection.drop().finally(() => conn.close()));
    await model.init();
    const postgres = new pg.Pool({ connectionString: process.env.PW_TEST_PG_URL, options: '-c search_path=' + name });
    await postgres.query('CREATE SCHEMA ' + name);
    t.after(() => postgres.query('DROP SCHEMA ' + name + ' CASCADE').finally(() => postgres.end()));
    const metricsRepository = new MetricsRepository({ postgres, logger: { error() {} } });
    await metricsRepository.ensureSchema();
    const apiHitRepository = new ApiHitRepository({ model });
    return { postgres, model, metricsRepository, apiHitRepository };
}

test('a restarted worker recovers a failed PostgreSQL write from MongoDB', integration, async t => {
    const deps = await stores(t);
    const service = new ProcessorService(deps);
    await deps.postgres.query('ALTER TABLE endpoint_metrics RENAME TO offline');
    await assert.rejects(service.processEvent(hit), { code: '42P01' });
    assert.equal(await deps.model.countDocuments({ metricsPendingSince: { $exists: true } }), 1);
    await deps.postgres.query('ALTER TABLE offline RENAME TO endpoint_metrics');
    const restarted = new ProcessorService(deps);
    await restarted.reconcilePending(new Date());
    assert.deepEqual((await deps.postgres.query('SELECT total_hits, error_hits FROM endpoint_metrics')).rows,
        [{ total_hits: 1, error_hits: 1 }]);
    assert.equal(await deps.model.countDocuments({ metricsPendingSince: { $exists: true } }), 0);
});

test('a duplicate without pending work skips the summary update', async () => {
    const service = new ProcessorService({
        apiHitRepository: { save: async () => null },
        metricsRepository: { upsertEndpointMetrics: () => assert.fail('duplicate increment') },
    });
    await service.processEvent(hit);
});

test('concurrent workers, redelivery and a crash after commit count each ID exactly once', integration, async t => {
    const deps = await stores(t);
    const first = new ProcessorService(deps);
    const second = new ProcessorService(deps);
    await deps.apiHitRepository.save(hit);
    await Promise.all([first.applyMetrics(hit), second.applyMetrics(hit)]);
    await second.processEvent(hit);
    const next = { ...hit, eventId: 'second', statusCode: 200, latencyMs: 10 };
    const interrupted = new ProcessorService({
        ...deps, apiHitRepository: {
            save: data => deps.apiHitRepository.save(data),
            markMetricsApplied: async () => { throw new Error('crash after commit'); },
        },
    });
    await assert.rejects(interrupted.processEvent(next), /crash after commit/);
    await second.processEvent(next);
    await first.reconcilePending(new Date());
    assert.equal(await deps.model.countDocuments(), 2);
    assert.equal(await deps.model.countDocuments({ metricsPendingSince: { $exists: true } }), 0);
    const result = await deps.postgres.query('SELECT total_hits, error_hits, avg_latency FROM endpoint_metrics');
    assert.deepEqual(result.rows, [{ total_hits: 2, error_hits: 1, avg_latency: '26.000' }]);
    assert.equal((await deps.postgres.query('SELECT * FROM processed_metric_events')).rowCount, 2);
});

test('dashboard excludes out-of-range hits even in partial hours and includes exact endpoints', integration, async t => {
    const deps = await stores(t);
    const processor = new ProcessorService(deps);
    const analytics = new AnalyticsService(deps.metricsRepository, deps.apiHitRepository);
    const hour = new Date();
    hour.setMinutes(0, 0, 0);
    hour.setHours(hour.getHours() - 5);
    const at = (minutes, ms = 0) => new Date(hour.getTime() + minutes * 60000 + ms);
    const clientId = String(hit.clientId);
    for (const [id, timestamp, endpoint] of [
        ['before', at(15, -1), '/outside'], ['lower', at(15), '/items'], ['mid', at(82), '/items'],
        ['upper', at(155), '/items'], ['after', at(155, 1), '/outside'],
    ]) {
        await processor.processEvent({ ...hit, eventId: id, timestamp, endpoint });
    }
    await processor.processEvent({ ...hit, eventId: 'other', clientId: new mongoose.Types.ObjectId(), timestamp: at(16) });
    const range = { startTime: at(15), endTime: at(155) };
    const view = await analytics.getDashboard(clientId, range);
    assert.equal(view.stats.totalHits, 3);
    assert.equal(view.stats.errorHits, 3);
    assert.equal(view.stats.avgLatency, 42);
    assert.deepEqual(view.topEndpoints.map(e => [e.endpoint, e.totalHits]), [['/items', 3]]);
    assert.equal(view.recentActivity.length, 3);
    assert.deepEqual(view.recentActivity.map(row => row.timeBucket.getTime()), [at(120), at(60), at(15)].map(d => d.getTime()));
    const all = await analytics.getDashboard(null, range);
    assert.equal(all.stats.totalHits, 4);
    assert.equal(all.topEndpoints[0].totalHits, 4);
    const short = await analytics.getDashboard(clientId, { startTime: at(15), endTime: at(16) });
    assert.equal(short.stats.totalHits, 1);
    assert.equal(short.topEndpoints[0].totalHits, 1);
    const details = await analytics.getEndpointDetails({ ...hit, clientId, ...range });
    assert.equal(details.summary.totalRequests, 3);
});
