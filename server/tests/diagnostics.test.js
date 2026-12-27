import test from 'node:test';
import assert from 'node:assert/strict';
import { IngestService } from '../src/services/ingest/services/ingestServices.js';
import ApiHit from '../src/shared/models/ApiHits.js';
const base = { clientId: 'a'.repeat(24), apiKeyId: 'b'.repeat(24), serviceName: 'orders',
    method: 'GET', statusCode: 500, latencyMs: 5, endpoint: '/orders/12' };
async function hit(input) {
    let event;
    const service = new IngestService({ eventProducer: { publishApiHit: async e => { event = e; return true; } } });
    const result = await service.ingestApiHit({ ...base, ...input });
    assert.equal(result.correlationId, event.correlationId);
    return event;
}

test('exception and stack survive the Mongo schema without local paths or arbitrary properties', async () => {
    const event = await hit({ error: { name: 'PaymentError', message: 'Timeout', code: 'E_TIMEOUT',
        stack: 'Error: privateMarker\n at charge (/privateMarker/pay.js:12:8)\n at C:\\privateMarker\\pay.js:27:4',
        headers: { secret: 'privateMarker' } } });
    assert.doesNotMatch(JSON.stringify(event), /privateMarker/);
    const doc = new ApiHit(event);
    await doc.validate();
    assert.equal(doc.diagnostic.frames[0].function, 'charge');
    assert.equal(doc.diagnostic.frames[1].file, 'pay.js');
    assert.equal(doc.diagnostic.code, 'E_TIMEOUT');
    assert.equal(doc.diagnostic.message, 'Timeout');
});

test('correlation, release and version survive success and failure, with event ID fallback', async () => {
    const ok = await hit({ statusCode: 200, correlationId: 'request-42', release: 'deploy-14', version: '2.1.0' });
    assert.equal(ok.diagnostic, undefined);
    assert.deepEqual([ok.correlationId, ok.release, ok.version], ['request-42','deploy-14','2.1.0']);
    const caught = await hit({ statusCode: 200, error: { message: 'Recoverable error' } });
    assert.equal(caught.diagnostic.name, 'Error');
    assert.equal(caught.diagnostic.category, 'Exception');
    const http = await hit({});
    assert.equal(http.correlationId, http.eventId);
    assert.equal(http.diagnostic.name, 'HTTP 500');
    await assert.rejects(hit({ error: 'raw dump' }), { statusCode: 400 });
});

test('sensitive data is redacted before publication and user references are client scoped', async () => {
    for (const message of ['timeout password=privateMarker', 'Authorization: Bearer privateMarker',
        'Cookie: sid=privateMarker', 'privateMarker@example.com', 'postgres://admin:privateMarker@db',
        'SELECT privateMarker FROM users', 'failed {"access_token":"privateMarker"}']) {
        const event = await hit({ endpoint: '/orders?token=privateMarker', userId: 'privateMarker',
            error: { message }, headers: { authorization: 'privateMarker' } });
        assert.doesNotMatch(JSON.stringify(event), /privateMarker/);
        assert.equal(event.endpoint, '/orders');
    }
    const a = await hit({ userId: 0 });
    assert.equal(a.diagnostic.userKey, (await hit({ userId: '0' })).diagnostic.userKey);
    assert.notEqual(a.diagnostic.userKey, (await hit({ clientId: 'f'.repeat(24), userId: 0 })).diagnostic.userKey);
});

test('group identity tolerates changing route IDs, line numbers and releases but separates clients and causes', async () => {
    const error = { name: 'ChargeError', stack: ' at pay (/app/pay.js:8:4)' };
    const original = (await hit({ error })).diagnostic;
    const similar = await hit({ endpoint: '/orders/99', release: 'new', error: { ...error, stack: ' at pay (/app/pay.js:18:4)' } });
    assert.equal(original.groupId, similar.diagnostic.groupId);
    assert.equal(original.route, '/orders/:id');
    for (const change of [{ clientId: 'c'.repeat(24) }, { serviceName: 'other' }, { method: 'POST' },
        { error: { ...error, name: 'OtherError' } }, { error: { name: 'ChargeError', stack: ' at tax (/app/pay.js:8:4)' } }]) {
        assert.notEqual(original.groupId, (await hit({ error, ...change })).diagnostic.groupId);
    }
});

test('database errors distinguish driver and reason, without guessing from HTTP status alone', async () => {
    for (const [name, code, db, reason] of [
        ['Error','23505','PostgreSQL','Duplicate key'], ['MongoServerError',11000,'MongoDB','Duplicate key'],
        ['DatabaseTimeoutError','ETIMEDOUT','Database','Timeout'], ['Error','40P01','PostgreSQL','Deadlock'],
        ['Error','ER_DUP_ENTRY','MySQL','Duplicate key'], ['Error','08006','PostgreSQL','Connection'],
        ['RedisError','ECONNRESET','Redis','Connection']]) {
        const d = (await hit({ error: { name, code } })).diagnostic;
        assert.deepEqual([d.category, d.database, d.reason], ['Database', db, reason]);
    }
    assert.equal((await hit({ statusCode: 404 })).diagnostic.category, 'Client HTTP');
    assert.equal((await hit({})).diagnostic.category, 'Server HTTP');
});

test('exact alert keys survive sanitization and dynamic route IDs stay grouped', async () => {
    const serviceName = 'local-probe-1376d4da-3513-4106-b7c9-3dea9cb66f38';
    const original = await hit({ serviceName });
    assert.equal(original.serviceName, serviceName);
    for (const id of ['1234567', '1376d4da-3513-4106-b7c9-3dea9cb66f38', 'a'.repeat(24)]) {
        const event = await hit({ serviceName, endpoint: '/orders/' + id });
        assert.equal(event.diagnostic.groupId, original.diagnostic.groupId);
        assert.equal(event.diagnostic.route, '/orders/:id');
    }
    for (const path of ['/token/privateMarker', '/privateMarker%40example.com', 'https://privateMarker@db/path']) {
        const event = await hit({ endpoint: path, correlationId: 'password:privateMarker', release: 'github_pat_privateMarker' });
        assert.doesNotMatch(JSON.stringify(event), /privateMarker/);
    }
});
