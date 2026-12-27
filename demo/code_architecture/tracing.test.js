const test = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { start } = require('./tracing');

test('1-5: W3C context, automatic HTTP spans, nesting, timings, failures and isolation', async (t) => {
    const batches = [];
    const sdk = start({ send: async (b) => batches.push(b), interval: 60000 });
    t.after(() => sdk.shutdown());
    const http = require('node:http');
    const express = require('express');
    const app = express();
    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => {
        server.closeAllConnections();
        server.close();
    });
    const origin = 'http://127.0.0.1:' + server.address().port;
    app.get('/orders/:id', (req, res) => {
        res.status(500).json({ ...req.pulseTrace, active: sdk.activeIds(), received: req.get('traceparent') });
    });
    let root;
    const response = await sdk.operation(
        'root',
        () =>
            new Promise((resolve, reject) => {
                root = sdk.activeIds();
                http.get(origin + '/orders/99?password=privateMarker', (res) => {
                    let body = '';
                    res.on('data', (chunk) => (body += chunk));
                    res.on('end', () => resolve(JSON.parse(body)));
                }).on('error', reject);
            })
    );
    await sdk.flush();
    const rows = batches.flatMap((b) => b.spans);
    const serverSpan = rows.find((s) => s.type === 'server');
    const httpSpan = rows.find((s) => s.type === 'http');
    assert.match(root.traceId, /^[a-f0-9]{32}$/);
    assert.match(root.spanId, /^[a-f0-9]{16}$/);
    assert.equal(response.received, '00-' + root.traceId + '-' + httpSpan.spanId + '-01');
    assert.equal(response.active.traceId, root.traceId);
    assert.equal(response.spanId, serverSpan.spanId);
    assert.equal(httpSpan.parentId, root.spanId);
    assert.equal(serverSpan.parentId, httpSpan.spanId);
    assert.equal(serverSpan.name, '/orders/:id');
    assert.equal(serverSpan.failed, true);
    assert.ok(serverSpan.duration > 0);
    assert.doesNotMatch(JSON.stringify(rows), /privateMarker/);
    const ids = await Promise.all(
        [1, 2].map(() => sdk.operation('parallel', async () => sdk.activeIds().traceId))
    );
    assert.notEqual(ids[0], ids[1]);
});

test(
    '9-14,17-20: live PostgreSQL, MongoDB, RabbitMQ and retried operations',
    {
        skip: !process.env.PW_TEST_AMQP_URL,
        timeout: 15000,
    },
    async (t) => {
        const spans = [];
        const sdk = start({ send: async (batch) => spans.push(...batch.spans) });
        t.after(() => sdk.shutdown());
        const pg = new (require('pg').Pool)({ connectionString: process.env.PW_TEST_PG_URL });
        const detach = sdk.trackPool(pg);
        const checkout = await pg.connect();
        assert.equal(sdk.measure().active, 1);
        checkout.release();
        assert.equal(sdk.measure().idle, 1);
        detach();
        const mongo = new (require('mongodb').MongoClient)(process.env.PW_TEST_MONGO_URL);
        const mq = await require('amqplib').connect(process.env.PW_TEST_AMQP_URL);
        t.after(async () => {
            await pg.end();
            await mongo.close();
            await mq.close();
        });
        const ch = await mq.createChannel();
        const { queue } = await ch.assertQueue('', { exclusive: true });
        let root;
        await sdk.operation('checkout', async () => {
            root = sdk.activeIds();
            await pg.query("SELECT 'privateMarker', 123, pg_sleep(0.03)");
            await pg.query("SELECT 'otherMarker', 432, pg_sleep(0.03)");
            await assert.rejects(pg.query('SELECT 1/0'));
            await mongo.db('apm_fixture').collection('orders').findOne({ key: 'privateMarker' });
            await sdk.retry('inventory', async (attempt) => {
                if (!attempt) throw new Error('privateMarker');
            });
            ch.sendToQueue(queue, Buffer.from('privateMarker'));
        });
        await new Promise((r) => setTimeout(r, 50));
        await new Promise((resolve, reject) =>
            ch
                .consume(queue, (msg) => {
                    if (!msg) return;
                    ch.ack(msg);
                    resolve();
                })
                .catch(reject)
        );
        await sdk.flush();
        const database = spans.filter((s) => s.type === 'postgres');
        assert.equal(database.length, 3, JSON.stringify(spans.map((s) => [s.type, s.name])));
        assert.equal(database[0].fingerprint, database[1].fingerprint);
        assert.notEqual(database[0].fingerprint, database[2].fingerprint);
        assert.ok(database[0].duration >= 25);
        assert.equal(database[2].failed, true);
        assert.equal(spans.find((s) => s.type === 'mongo')?.target, 'orders');
        assert.ok(spans.some((s) => s.retry === 1 && !s.failed));
        const publish = spans.find((s) => s.type === 'publish'),
            consume = spans.find((s) => s.type === 'consume');
        assert.equal(publish.traceId, root.traceId);
        assert.equal(consume.parentId, publish.spanId);
        assert.equal(consume.traceId, root.traceId);
        assert.ok(consume.queueMs >= 40);
        assert.doesNotMatch(JSON.stringify(spans), /privateMarker|otherMarker/);
    }
);

test('13,23-28: process CPU, heap, RSS, event loop, GC and pool pressure', async (t) => {
    const output = [];
    const sdk = start({ send: async (b) => output.push(b) });
    t.after(() => sdk.shutdown());
    const pool = { totalCount: 10, idleCount: 4, waitingCount: 3 };
    const stop = sdk.trackPool(pool);
    await new Promise((r) => setTimeout(r, 60));
    const begin = Date.now();
    while (Date.now() - begin < 90) {
        Array.from({ length: 1000 }, (_, i) => i * i);
    }
    global.gc?.();
    await new Promise((r) => setTimeout(r, 80));
    const data = sdk.measure();
    await sdk.flush();
    assert.ok(data.eventLoop > 30);
    assert.ok(data.cpu > 0 && data.rss > 0 && data.heap > 0);
    assert.ok(data.gcCount >= 0 && data.gcMs >= 0);
    if (global.gc) assert.ok(data.gcCount >= 1 && data.gcMs > 0);
    assert.deepEqual([data.active, data.idle, data.waiting], [6, 4, 3]);
    assert.equal(output.at(-1).runtime.id, data.id);
    stop();
    assert.equal(sdk.measure().active, undefined);
});

test('31: sampling rejects new traces at zero, preserving application results', async (t) => {
    const sent = [];
    const sdk = start({ sampleRate: 0, send: async (b) => sent.push(b), runtime: false });
    t.after(() => sdk.shutdown());
    assert.equal(
        await sdk.operation('request', async () => {
            assert.deepEqual(sdk.activeIds(), {});
            return 42;
        }),
        42
    );
    await sdk.flush();
    assert.equal(sdk.stats.sampledOut, 1);
    assert.equal(sent.length, 0);
});

test('35-36: bounded batches, queue pressure, rejection, exporter outage and recovery', async (t) => {
    const sent = [];
    let failure;
    const sdk = start({
        batchSize: 3,
        maxQueue: 7,
        interval: 60000,
        runtime: false,
        send: async (b) => {
            if (failure) throw failure;
            sent.push(b.spans.length);
        },
    });
    t.after(() => sdk.shutdown());
    for (let i = 0; i < 12; i++) await sdk.operation('request', () => i);
    await sdk.flush();
    assert.deepEqual(sent, [3, 3, 1]);
    assert.equal(sdk.stats.dropped, 5);
    failure = new Error('simulated outage');
    assert.equal(await sdk.operation('unaffected', () => 42), 42);
    await sdk.flush();
    assert.equal(sdk.stats.failed, 1);
    failure = { rejected: true };
    await sdk.operation('rejected', () => true);
    await sdk.flush();
    assert.equal(sdk.stats.rejected, 1);
    failure = null;
    await sdk.operation('healthy', () => true);
    await sdk.flush();
    assert.equal(sdk.stats.sent, 8);
    assert.equal(sdk.stats.dropped, 7);
});

test('Express adapter preserves traceparent, final route, status, IDs and unsampled throughput', async (t) => {
    const data = [];
    const sdk = start({ express: true, send: async (b) => data.push(b) });
    t.after(() => sdk.shutdown());
    const http = require('node:http');
    const app = require('express')();
    app.use(sdk.middleware);
    app.get('/check/:id', (req, res) => res.status(403).json(sdk.activeIds()));
    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => {
        server.closeAllConnections();
        server.close();
    });
    const traceId = '2'.repeat(32),
        parent = '3'.repeat(16);
    for (const flag of ['01', '00']) {
        const res = await fetch('http://127.0.0.1:' + server.address().port + '/check/111?secret=privateMarker', {
            headers: { traceparent: '00-' + traceId + '-' + parent + '-' + flag },
        });
        assert.equal((await res.json()).traceId, flag === '01' ? traceId : undefined);
    }
    const stats = sdk.measure();
    await sdk.flush();
    const spans = data.flatMap((b) => b.spans);
    assert.equal(spans.length, 1);
    assert.equal(spans[0].name, '/check/:id');
    assert.equal(spans[0].parentId, parent);
    assert.equal(spans[0].failed, true);
    assert.equal(stats.requests, 2);
});
