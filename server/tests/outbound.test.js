import test from 'node:test';
import assert from 'node:assert/strict';
import { SyntheticService } from '../src/services/synthetics/services/SyntheticService.js';
import { JourneyService } from '../src/services/synthetics/services/JourneyService.js';
import { NotificationDispatcher } from '../src/services/alerts/services/NotificationDispatcher.js';

test('production checks enforce HTTPS, approved origins and explicit write permission on save and run', async t => {
    process.env.NODE_ENV = 'production';
    process.env.PW_CHECK_ORIGINS = 'https://checks.example';
    process.env.PW_WRITE_ORIGINS = '';
    process.env.PW_WEBHOOK_ORIGINS = 'https://hooks.example';
    const url = 'https://checks.example/ping';
    const calls = [];
    t.mock.method(globalThis, 'fetch', async (target, options) => {
        calls.push({ target, options });
        return new Response(JSON.stringify({ id: 'privateMarker' }), { status: 200 });
    });
    const repository = { recordRun() {} };
    const synthetic = new SyntheticService({ repository });
    for (const target of [url + '.json', 'http://checks.example', 'https://checks.example.other', 'https://secret@checks.example']) {
        assert.throws(() => synthetic.validate({ url: target, name: 'probe', method: target.endsWith('.json') ? 'POST' : 'GET' }),
            { statusCode: target.includes('@') ? 400 : 403 });
    }
    const check = { url, method: 'POST', timeout_ms: 5000, expected_status: 200 };
    assert.equal((await synthetic.run(check)).success, false);
    assert.equal(calls.length, 0);
    process.env.PW_WRITE_ORIGINS = 'https://checks.example';
    assert.equal((await synthetic.run(check)).success, true);
    assert.equal(calls[0].options.redirect, 'manual');
    const journey = new JourneyService({ repository });
    const steps = [{ name: 'extract', method: 'GET', url, extract_variables: [{ varName: 'id', jsonPath: '$.id' }] },
        { name: 'use', method: 'GET', url: url + '/{{id}}' }];
    const result = await journey._executeJourney({ steps });
    assert.ok(result.success);
    assert.equal(calls[2].target, url + '/privateMarker');
    assert.doesNotMatch(JSON.stringify(result), /privateMarker/);
    steps[1].url = 'https://{{id}}.example';
    assert.equal((await journey._executeJourney({ steps })).success, false);
    assert.equal(calls.length, 4);
    const dispatcher = new NotificationDispatcher();
    assert.equal((await dispatcher.postJson(url, {})).success, false);
    assert.ok((await dispatcher.postJson('https://hooks.example/approved', {})).success);
    assert.equal(calls.length, 5);
    assert.equal(calls[4].options.redirect, 'manual');
});

test('local mode keeps monitoring and notification requests on the demo network', async t => {
    process.env.NODE_ENV = 'development';
    process.env.PW_LOCAL_ONLY = '1';
    const calls = [];
    t.mock.method(globalThis, 'fetch', async target => {
        calls.push(target);
        return new Response('ok');
    });
    const dispatcher = new NotificationDispatcher();
    assert.equal((await dispatcher.postJson('https://hooks.example/demo', {})).statusCode, 403);
    assert.equal((await dispatcher.postJson('http://inbox:5070/slack', {})).success, true);
    const service = new SyntheticService({ repository: { recordRun() {} } });
    assert.throws(() => service.validate({ name: 'blocked', url: 'https://outside.example' }), { statusCode: 403 });
    const allowed = { method: 'GET', url: 'http://demo:3002/api/demo/endpoint-1', expected_status: 200, timeout_ms: 3000 };
    assert.ok((await service.run(allowed)).success);
    assert.deepEqual(calls, ['http://inbox:5070/slack', allowed.url]);
});
