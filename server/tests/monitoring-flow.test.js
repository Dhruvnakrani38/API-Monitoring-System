import test from 'node:test';
import { rampIngest } from './local-capacity.js';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import amqp from 'amqplib';
import bcrypt from 'bcryptjs';
import mongoose from 'mongoose';
import pg from 'pg';

const { PW_TEST_MONGO_URL, PW_TEST_PG_URL, PW_TEST_AMQP_URL } = process.env;
const skip = !PW_TEST_MONGO_URL || !PW_TEST_PG_URL || !PW_TEST_AMQP_URL;

test('live API login, ingest, queue, databases, dashboard, journeys and verification gate',
    { skip, timeout: process.env.PW_LOCAL_MAX === '1' ? 300000 : 60000 }, async t => {
        const loadTest = process.env.PW_LOCAL_MAX === '1';
        if (loadTest) {
            for (const url of [PW_TEST_MONGO_URL, PW_TEST_PG_URL, PW_TEST_AMQP_URL]) {
                assert.equal(new URL(url).hostname, '127.0.0.1');
            }
        }
        const name = 'test_' + randomUUID().replaceAll('-', '');
        const cleanup = [];
        t.after(async () => {
            for (const release of cleanup.reverse()) await release();
        });
        const db = await mongoose.createConnection(PW_TEST_MONGO_URL, { dbName: name, serverSelectionTimeoutMS: 5000 }).asPromise();
        cleanup.push(() => db.dropDatabase().finally(() => db.close()));
        const pgUrl = new URL(PW_TEST_PG_URL);
        pgUrl.searchParams.set('options', '-c search_path=' + name);
        const sql = new pg.Pool({ connectionString: pgUrl.href });
        await sql.query('CREATE SCHEMA ' + name);
        cleanup.push(() => sql.query('DROP SCHEMA ' + name + ' CASCADE').finally(() => sql.end()));
        const broker = await amqp.connect(PW_TEST_AMQP_URL);
        cleanup.push(() => broker.close());
        const admin = await broker.createChannel();
        cleanup.push(async () => {
            for (const suffix of ['.apm.retry', '.apm.dlq', '.apm', '.retry', '.dlq', '']) await admin.deleteQueue(name + suffix);
        });
        const server = createServer().listen(0, '127.0.0.1');
        await once(server, 'listening');
        const port = server.address().port;
        server.close();
        const origin = 'http://127.0.0.1:' + port;
        const revision = process.env.GITHUB_SHA || '1'.repeat(40);
        const child = spawn(process.execPath, ['src/server.js'], {
            cwd: fileURLToPath(new URL('../', import.meta.url)),
            env: {
                ...process.env, PW_REVISION: revision, NODE_ENV: 'test', PORT: String(port), JWT_SECRET: randomUUID(),
                MONGO_URI: PW_TEST_MONGO_URL, MONGO_DB_NAME: name, DATABASE_URL: pgUrl.href, PG_SSL: 'false',
                ...(loadTest && { RATE_LIMIT_MAX_REQUESTS: '100000', RATE_LIMIT_WINDOW_MS: '60000' }),
                RABBITMQ_URL: PW_TEST_AMQP_URL, RABBITMQ_QUEUE: name,
            },
            stdio: ['ignore', 'pipe', 'pipe'],
        });
        let logs = '';
        const capture = data => { logs = (logs + data).slice(-3000); };
        child.stdout.on('data', capture);
        child.stderr.on('data', capture);
        cleanup.push(async () => {
            if (child.exitCode === null && child.signalCode === null) {
                const exited = once(child, 'exit');
                child.kill();
                await exited;
            }
        });
        async function until(predicate) {
            for (let i = 0; i < 120 && child.exitCode === null; i++) {
                if (await predicate()) return;
                await sleep(100);
            }
            assert.fail('Worker did not reach expected state. ' + logs.replaceAll(PW_TEST_MONGO_URL, '[database]'));
        }
        await until(() => logs.includes('Event consumer is running'));
        await until(async () => (await fetch(origin + '/ready')).ok);
        const { checks } = await (await fetch(origin + '/ready')).json();
        assert.ok(checks.processor.lastEvaluation && checks.processor.heartbeat && checks.processor.lastNotificationPoll);
        assert.equal(checks.rabbitMQ.deadLetters, 0);
        assert.equal(checks.postgreSQL.failedNotifications, 0);
        const clientId = new mongoose.Types.ObjectId();
        const username = 'testuser';
        const password = 'ExampleA1!' + randomUUID();
        const key = randomUUID();
        await db.collection('clients').insertOne({ _id: clientId, name: 'Test', slug: 'test', isActive: true });
        await db.collection('users').insertOne({ username, email: 'testuser@example.invalid', password: await bcrypt.hash(password, 4),
            role: 'client_admin', clientId, isActive: true, isApproved: true, approvalStatus: 'approved',
            permissions: { canViewAnalytics: true } });
        await db.collection('api_keys').insertOne({ keyValue: key, clientId, isActive: true, permissions: { canIngest: true } });
        let token;
        async function request(path, body) {
            const response = await fetch(origin + '/api/' + path, {
                method: body ? 'POST' : 'GET', body: JSON.stringify(body),
                headers: { 'content-type': 'application/json', ...(token && { authorization: 'Bearer ' + token }),
                    ...(['hit','apm/collect'].includes(path) && { 'x-api-key': key }) },
            });
            const json = await response.json();
            assert.equal(response.ok, true, path + ': ' + json.message);
            return json.data;
        }
        token = (await request('auth/login', { username, password })).token;
        assert.equal((await request('analytics/dashboard')).stats.sla.status, 'no_data');
        assert.equal((await request('synthetics/trigger-all', {})).status, 'skipped');
        const traceId = '1'.repeat(32), spanId = 'a'.repeat(16);
        const result = await request('hit', { traceId, spanId, method: 'GET', endpoint: '/test', serviceName: 'probe', statusCode: 500, latencyMs: 0 });
        assert.equal(result.status, 'queued');
        await until(async () => (await sql.query('SELECT total_hits FROM endpoint_metrics')).rows[0]?.total_hits === 1);
        const view = await request('analytics/dashboard');
        assert.equal(view.stats.sla.status, 'breached');
        assert.equal(view.stats.percentiles.p95, 0);
        assert.equal(view.stats.errorHits, 1);
        assert.equal(view.topEndpoints[0].totalHits, 1);
        assert.equal(view.recentActivity[0].totalHits, 1);
        const url = origin + '/health';
        const journey = await request('journeys', { name: 'scheduled', steps: [{ name: 'health', url }] });
        await until(async () => (await request('journeys/' + journey.id + '/runs'))[0]?.success);
        await request('synthetics', { name: 'local', url });
        assert.equal((await request('synthetics/trigger-all', {})).status, 'passed');

        const verify = async expected => {
            const cli = spawn(process.execPath, [fileURLToPath(new URL('../../scripts/pulsewatch-ci.js', import.meta.url))],
                { env: { ...process.env, PULSEWATCH_URL: origin, PULSEWATCH_TOKEN: token,
                    PULSEWATCH_CLIENT_ID: '', PW_EXPECTED_REVISION: expected }, stdio: 'ignore' });
            return (await once(cli, 'exit'))[0];
        };
        assert.equal(await verify('0'.repeat(40)), 1);
        assert.equal(await verify(revision), 0);

        await request('alerts/rules', { name: 'private', metric: 'error_count', operator: '>', threshold: 10, windowMinutes: 5 });
        assert.equal((await fetch(origin + '/api/errors')).status, 401);
        assert.equal((await fetch(origin + '/api/apm/traces')).status, 401);
        // A second worker must be able to declare the existing durable queues with identical arguments.
        await admin.assertQueue(name + '.apm', { durable:true, maxLength:10000, overflow:'reject-publish' });
        await admin.assertQueue(name + '.apm.retry', { durable:true, maxLength:10000, overflow:'reject-publish',
            messageTtl:5000, deadLetterExchange:'', deadLetterRoutingKey:name+'.apm' });
        const invalid = await fetch(origin + '/api/apm/collect', {
            method:'POST', headers:{ 'x-api-key':key, 'content-type':'application/json' },
            body:JSON.stringify({service:'probe',spans:[{traceId:'bad'}]})
        });
        assert.equal(invalid.status,400);
        assert.equal((await request('apm/policy')).rejected,1);
        const telemetry = { service:'probe', tenant:'forged', spans:[{ traceId, spanId, start:Date.now(),
            type:'server', name:'/test?token=privateMarker', failed:true, duration:350, status:500 }] };
        await request('apm/collect',telemetry);
        await request('apm/collect',telemetry);
        await until(async () => (await request('apm/policy')).duplicates === 1);
        const traces = await request('apm/traces?status=failed');
        assert.equal(traces.items.length,1);
        const trace = await request('apm/traces/'+traceId);
        assert.equal(trace.spans.length,1);
        assert.equal(trace.errors[0].spanId,spanId);
        assert.doesNotMatch(JSON.stringify(trace),/privateMarker|forged/);
        const setPolicy = () => fetch(origin + '/api/apm/policy',{ method:'PATCH',
            headers:{'content-type':'application/json',authorization:'Bearer '+token},
            body:JSON.stringify({days:3,quota:5000,slow:80}) });
        assert.equal((await setPolicy()).status,200);
        const { items: [group] } = await request('errors');
        assert.equal(group.latest.name, 'HTTP 500');
        assert.equal(group.occurrences, 1);
        const detail = await request('errors/' + group.groupId);
        assert.equal(detail.samples[0].traceId,traceId);
        assert.equal(detail.samples[0].correlationId, result.eventId);
        assert.equal((await request('errors/requests/' + result.eventId)).length, 1);
        const other = new mongoose.Types.ObjectId();
        await db.collection('clients').insertOne({ _id: other, name: 'Other', slug: 'other', isActive: true });
        await db.collection('users').insertOne({ username: 'otheruser', email: 'otheruser@example.invalid', password: await bcrypt.hash(password, 4),
            role: 'client_admin', clientId: other, isActive: true, isApproved: true, approvalStatus: 'approved',
            permissions: { canViewAnalytics: true } });
        const viewer = await db.collection('users').insertOne({ username: 'devuser', email: 'dev@example.invalid',
            password: await bcrypt.hash(password, 4), role: 'client_viewer', clientId, isActive: true,
            isApproved: true, approvalStatus: 'approved', permissions: { canViewAnalytics: true } });
        const patch = body => fetch(origin + '/api/errors/' + group.groupId, {
            method: 'PATCH', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token },
            body: JSON.stringify(body),
        });
        assert.equal((await patch({ status: 'unknown' })).status, 400);
        assert.equal((await patch({})).status, 400);
        const assigneeId = String(viewer.insertedId);
        const outsider = await db.collection('users').findOne({ username: 'otheruser' });
        assert.equal((await patch({ assigneeId: String(outsider._id) })).status, 400);
        assert.equal((await patch({ assigneeId, status: 'investigating' })).status, 200);
        const assigned = (await request('errors')).items[0];
        assert.equal(assigned.assigneeId, assigneeId);
        assert.equal(assigned.status, 'investigating');
        assert.equal((await patch({ status: 'resolved', assigneeId: null })).status, 200);
        assert.equal((await request('errors')).items[0].status, 'resolved');
        token = (await request('auth/login', { username: 'devuser', password })).token;
        assert.equal((await request('errors')).canManage, false);
        assert.equal((await setPolicy()).status,403);
        assert.equal((await patch({ status: 'open' })).status, 403);
        await db.collection('users').updateOne({ _id: viewer.insertedId }, { $set: { 'permissions.canViewAnalytics': false } });
        assert.equal((await fetch(origin + '/api/errors', { headers: { authorization: 'Bearer ' + token } })).status, 403);
        token = (await request('auth/login', { username: 'otheruser', password })).token;
        assert.deepEqual((await request('errors')).items, []);
        assert.deepEqual((await request('apm/traces')).items, []);
        assert.equal((await fetch(origin+'/api/apm/traces/'+traceId,{ headers:{authorization:'Bearer '+token} })).status,404);
        assert.deepEqual(await request('errors/requests/' + result.eventId), []);
        assert.equal((await patch({ status: 'open' })).status, 404);
        assert.equal((await fetch(origin + '/api/errors?clientId=' + clientId, {
            headers: { authorization: 'Bearer ' + token },
        })).status, 403);
        for (const path of ['alerts/rules', 'alerts/incidents', 'synthetics', 'journeys', 'journeys/' + journey.id + '/runs']) {
            assert.deepEqual(await request(path + '?clientId=' + clientId), [], path);
        }
        assert.equal((await request('synthetics/trigger-all', { clientId: String(clientId) })).status, 'skipped');
        assert.equal((await request('analytics/dashboard')).stats.sla.status, 'no_data');
        assert.ok(!logs.includes(key) && !logs.includes(password) && !logs.includes(token));

        if (loadTest) {
            token = (await request('auth/login', { username, password })).token;
            await rampIngest({ request, db, sql, origin });
        }

        const probe = async () => {
            const monitor = spawn(process.execPath, [fileURLToPath(new URL('../scripts/check-ready.mjs', import.meta.url)), origin]);
            return (await once(monitor, 'exit'))[0];
        };
        assert.equal(await probe(), 0);
        await admin.deleteQueue(name);
        await until(async () => (await fetch(origin + '/ready')).status === 503);
        assert.ok((await fetch(origin + '/health')).ok);
        assert.equal(await probe(), 1);
        await until(async () => (await fetch(origin + '/ready')).ok);
        assert.equal(await probe(), 0);
        admin.sendToQueue(name + '.dlq', Buffer.from('test'));
        assert.equal(await probe(), 2);
    });
