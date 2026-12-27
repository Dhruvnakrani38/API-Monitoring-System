import test from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import ApiHit from '../src/shared/models/ApiHits.js';
import ErrorIssue from '../src/services/errors/ErrorIssue.js';
import { ErrorRepository } from '../src/services/errors/ErrorRepository.js';
import { capture } from '../src/services/errors/diagnostics.js';

test('real Mongo groups, first and last seen, frequency, impact, release filters and correlation isolation',
    { skip: !process.env.PW_TEST_MONGO_URL }, async t => {
        const db = await mongoose.createConnection(process.env.PW_TEST_MONGO_URL,
            { dbName: 'test_errors_' + new mongoose.Types.ObjectId() }).asPromise();
        t.after(() => db.dropDatabase().finally(() => db.close()));
        const hits = db.model('Hit', ApiHit.schema);
        const issues = db.model('Issue', ErrorIssue.schema);
        const repo = new ErrorRepository(hits, issues);
        await Promise.all([hits.init(), issues.init()]);
        const clientId = new mongoose.Types.ObjectId();
        const now = new Date();
        const hour = 3600000;
        const add = async (id, age, userId, overrides = {}) => {
            const row = { clientId, ip: 'local', serviceName: 'orders', endpoint: '/orders/22',
                method: 'GET', apiKeyId: new mongoose.Types.ObjectId(), eventId: id, latencyMs: 10,
                timestamp: new Date(+now - age * hour), statusCode: 500, correlationId: 'test-1',
                version: '1.0', release: 'r1', userId, ...overrides };
            return hits.create({ ...row, ...capture(row, row.statusCode, id) });
        };
        await add('a', 24, 'first');
        await add('b', 2, 'first');
        await add('c', 2, 'second');
        await add('d', 0, undefined, { release: 'r2' });
        await add('e', 26, 'old');
        await add('f', 1, 'other-client', { clientId: new mongoose.Types.ObjectId() });
        await add('g', 1, undefined, { statusCode: 200 });
        const result = await repo.list(clientId, {}, now);
        const [group] = result.items;
        assert.equal(result.groups, 1);
        assert.equal(group.occurrences, 4);
        assert.equal(group.affectedUsers, 2);
        assert.equal(group.unidentified, 1);
        assert.equal(+group.firstSeen, +now - 24 * hour);
        assert.equal(+group.lastSeen, +now);
        assert.equal(group.latest.release, 'r2');
        const details = await repo.detail(clientId, group.groupId, {}, now);
        assert.equal(details.frequency[0], 1);
        assert.equal(details.frequency[22], 2);
        assert.equal(details.frequency[23], 1);
        assert.equal(details.releases.length, 2);
        assert.doesNotMatch(JSON.stringify(details), /userKey|first|second|apiKeyId/);
        assert.equal((await repo.list(clientId, { release: 'r1' }, now)).occurrences, 3);
        assert.equal((await repo.list(clientId, { range: '7d' }, now)).occurrences, 5);
        assert.equal((await repo.related(clientId, 'test-1')).length, 6);
        await assert.rejects(repo.detail(new mongoose.Types.ObjectId(), group.groupId), { statusCode: 404 });
        await assert.rejects(repo.list(clientId, { release: { $ne: null } }), { statusCode: 400 });
    });
