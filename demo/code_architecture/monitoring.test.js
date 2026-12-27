const test = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const express = require('express');
const monitor = require('./monitoring');

test('Express forwards one exception with request context, without request body, headers or query', { timeout: 10000 }, async t => {
    const app = express();
    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => { server.close(); server.closeAllConnections(); });
    const origin = 'http://127.0.0.1:' + server.address().port;
    let accept;
    const received = new Promise(resolve => { accept = resolve; });
    app.post('/api/hit', express.json(), (req, res) => { accept(req.body); res.sendStatus(202); });
    app.use(monitor({ endpoint: origin + '/api/hit', apiKey: 'fixture', release: 'local', version: '1.2' }));
    app.post('/fail', (req, res) => {
        req.user = { id: 'customer-1' };
        throw new TypeError('Missing field password=privateMarker');
    });
    app.use(monitor.captureError);
    app.use((err, req, res, next) => res.sendStatus(500));
    const response = await fetch(origin + '/fail?secret=privateMarker', { method: 'POST',
        headers: { 'x-request-id': 'req-01', authorization: 'privateMarker' }, body: 'privateMarker' });
    assert.equal(response.headers.get('x-correlation-id'), 'req-01');
    const data = await received;
    assert.equal(data.error.name, 'TypeError');
    assert.ok(data.error.stack.includes('monitoring.test.js'));
    assert.doesNotMatch(data.error.stack, /[\\/]/);
    assert.equal(data.error.message, 'Missing field [redacted]');
    assert.deepEqual([data.correlationId, data.userId, data.release, data.version], ['req-01','customer-1','local','1.2']);
    assert.doesNotMatch(JSON.stringify(data), /privateMarker/);
});
