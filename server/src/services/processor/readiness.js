// Share the in-flight work so concurrent probes cannot queue unbounded database requests.
function probe(read, timeoutMs) {
    let active;
    return async () => {
        let timer;
        try {
            active ??= Promise.resolve().then(read).finally(() => { active = null; });
            return await Promise.race([active, new Promise(resolve => {
                timer = setTimeout(() => resolve({ ok: false }), timeoutMs);
            })]);
        } catch {
            return { ok: false };
        } finally {
            clearTimeout(timer);
        }
    };
}

export function readiness({ mongodb, postgres, rabbitmq, queue, worker }, timeoutMs = 2000) {
    const mongo = probe(async () => {
        const db = mongodb.getConnection().db;
        await db.admin().ping();
        const oldest = await db.collection('api_hits').findOne({ metricsPendingSince: { $exists: true } },
            { projection: { metricsPendingSince: 1 }, sort: { metricsPendingSince: 1 }, maxTimeMS: 1500 });
        return { ok: true, pendingSummaryAgeMs: oldest ? Math.max(0, Date.now() - oldest.metricsPendingSince) : 0 };
    }, timeoutMs);
    const pg = probe(async () => {
        const { rows: [counts] } = await postgres.query(`
            SELECT count(*) FILTER (WHERE failed_at IS NULL) AS pending,
                   count(*) FILTER (WHERE failed_at IS NOT NULL) AS failed
            FROM alert_outbox WHERE delivered_at IS NULL`);
        return { ok: true, pendingNotifications: Number(counts.pending), failedNotifications: Number(counts.failed) };
    }, timeoutMs);
    const amqp = probe(async () => {
        const channel = rabbitmq.getChannel();
        const [main, retry, dlq] = await Promise.all(['', '.retry', '.dlq'].map(s => channel.checkQueue(queue + s)));
        return { ok: true, depth: main.messageCount, consumers: main.consumerCount,
            retryDepth: retry.messageCount, deadLetters: dlq.messageCount };
    }, timeoutMs);

    return async () => {
        const [mongoDB, postgreSQL, rabbitMQ] = await Promise.all([mongo(), pg(), amqp()]);
        const { heartbeat, subscribed, lastEvaluation, lastDeliveryLagMs } = worker();
        const now = Date.now();
        const processor = {
            ok: Boolean(subscribed && rabbitMQ.consumers && now - heartbeat < 30000 && now - lastEvaluation < 90000),
            heartbeat, lastEvaluation, lastDeliveryLagMs,
        };
        const checks = { mongoDB, postgreSQL, rabbitMQ, processor };
        return { ready: Object.values(checks).every(check => check.ok), checks };
    };
}
