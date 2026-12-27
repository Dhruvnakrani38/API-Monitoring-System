import test from 'node:test';
import assert from 'node:assert/strict';
import { readiness } from '../src/services/processor/readiness.js';

test('dependency failures, hangs, stale worker and recovery, without error details', async () => {
    let fault;
    const check = name => { if (fault === name) throw new Error('secret'); };
    const ready = readiness({
        mongodb: { getConnection: () => ({ db: {
            admin: () => ({ ping: () => check('mongo') }),
            collection: () => ({ findOne: () => ({ metricsPendingSince: new Date(Date.now() - 5000) }) }),
        } }) },
        postgres: { query: () => {
            check('pg');
            return fault === 'hang' ? new Promise(() => {}) : { rows: [{ pending: '2', failed: '1' }] };
        } },
        rabbitmq: { getChannel: () => {
            check('mq');
            return { checkQueue: () => ({ consumerCount: 1, messageCount: 2 }) };
        } },
        worker: () => ({ subscribed: fault !== 'cancel', heartbeat: fault === 'heartbeat' ? 0 : Date.now(),
            lastNotificationPoll: fault === 'poll' ? 0 : Date.now(),
            lastEvaluation: fault === 'evaluation' ? 0 : Date.now() }),
    }, 30);
    for (const outage of ['mongo', 'pg', 'mq', 'cancel', 'heartbeat', 'evaluation', 'poll', 'hang']) {
        fault = outage;
        const report = await ready();
        assert.equal(report.ready, false, fault);
        assert.doesNotMatch(JSON.stringify(report), /secret/);
        if (fault === 'hang') break;
        fault = null;
        const recovered = await ready();
        assert.equal(recovered.ready, true);
        assert.ok(recovered.checks.mongoDB.pendingSummaryAgeMs >= 5000);
        assert.equal(recovered.checks.rabbitMQ.deadLetters, 2);
        assert.equal(recovered.checks.postgreSQL.failedNotifications, 1);
    }
});
