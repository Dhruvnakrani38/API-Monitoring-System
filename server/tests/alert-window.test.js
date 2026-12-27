import test from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import { ApiHitRepository } from '../src/services/processor/repository/ApiHitRepository.js';
import { AlertEvaluator } from '../src/services/alerts/services/AlertEvaluator.js';

const now = new Date('2026-01-01T10:35:00Z');
const clientId = new mongoose.Types.ObjectId();
const rule = { id: 1, client_id: String(clientId), service_name: 'orders', endpoint: '/orders',
    window_minutes: 5, metric: 'error_count', operator: '>=', threshold: 1 };

test('alert query bounds real timestamps and never treats read failure as no data', async () => {
    const repo = new ApiHitRepository({ model: { async aggregate([{ $match }]) {
        assert.deepEqual($match, {
            clientId, serviceName: 'orders', endpoint: '/orders',
            timestamp: { $gte: new Date('2026-01-01T10:30:00Z'), $lte: now },
        });
        throw new Error('storage unavailable');
    } } });
    await assert.rejects(repo.getAlertWindowMetric(rule, now), /storage unavailable/);
});

test('Mongo alert window opens once, resolves on recovery and spans hour boundaries',
    { skip: !process.env.PW_TEST_MONGO_URL }, async t => {
        const conn = await mongoose.createConnection(process.env.PW_TEST_MONGO_URL, { serverSelectionTimeoutMS: 3000 }).asPromise();
        const model = conn.model('window_' + clientId, new mongoose.Schema({}, { strict: false }));
        t.after(() => model.collection.drop().finally(() => conn.close()));
        const hit = (time, extra) => ({ timestamp: new Date('2026-01-01T' + time + 'Z'),
            clientId, serviceName: 'orders', endpoint: '/orders', statusCode: 500, latencyMs: 100, ...extra });
        await model.insertMany([
            hit('10:34:00'), hit('10:30:00', { statusCode: 200, latencyMs: 200 }),
            hit('10:29:59.999'), hit('10:35:00.001'), hit('10:34:00', { endpoint: '/other' }),
            hit('10:34:00', { clientId: new mongoose.Types.ObjectId() }),
            hit('10:34:00', { serviceName: 'other' }), hit('09:59:00'), hit('10:01:00'),
        ]);
        const repo = new ApiHitRepository({ model });
        const row = await repo.getAlertWindowMetric(rule, now);
        assert.deepEqual([row.total_hits, row.error_hits, row.avg_latency], [2, 1, 150]);
        assert.equal((await repo.getAlertWindowMetric(rule, new Date('2026-01-01T10:01:00Z'))).total_hits, 2);
        let open = null, clock = now;
        const notices = [];
        const evaluator = new AlertEvaluator({
            apiHitRepository: { getAlertWindowMetric: r => repo.getAlertWindowMetric(r, clock) },
            alertRepository: {
                findOpenIncident: () => open, openIncident: () => { notices.push('triggered'); open = { id: 1 }; },
                touchIncident: () => {}, resolveIncident: () => { notices.push('resolved'); const previous = open; open = null; return previous; },
            },
        });
        await evaluator.evaluateRule(rule);
        await evaluator.evaluateRule(rule);
        clock = new Date('2026-01-01T10:41:00Z');
        await evaluator.evaluateRule(rule);
        await evaluator.evaluateRule({ ...rule, metric: 'no_data' });
        assert.deepEqual(notices, ['triggered', 'resolved', 'triggered']);
    });
