// Run only with disposable loopback containers. All writes use fresh, randomly named databases.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { join, basename, dirname } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import bcrypt from 'bcryptjs';
import mongoose from 'mongoose';
import pg from 'pg';
import ApiHit from '../src/shared/models/ApiHits.js';
import { ProcessorService } from '../src/services/processor/service/ProcessorService.js';
import { ApiHitRepository } from '../src/services/processor/repository/ApiHitRepository.js';
import { MetricsRepository } from '../src/services/processor/repository/MetricsRepository.js';
import { AlertRepository } from '../src/services/alerts/repository/AlertRepository.js';

const server = fileURLToPath(new URL('../', import.meta.url));
const docker = (...args) => execFileSync('docker', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const pgContainer = 'pw-critical-pg';
const mongoContainer = 'pw-critical-mongo';
function testUrl(key, container, port) {
    const url = new URL(process.env[key]);
    assert.equal(url.hostname, '127.0.0.1');
    assert.equal(docker('port', container, String(port)).trim(), url.host);
    return url;
}
const pgUrl = testUrl('PW_TEST_PG_URL', pgContainer, 5432);
const mongo = testUrl('PW_TEST_MONGO_URL', mongoContainer, 27017);
const broker = testUrl('PW_TEST_AMQP_URL', 'pw-critical-mq', 5672);
const source = 'drill_' + randomUUID().replaceAll('-', '');
const target = source + '_restored';
const password = randomUUID();
const clientId = new mongoose.Types.ObjectId();
const username = 'drilluser';
const archive = '/tmp/' + source;
const previous = 'd46699b';
const records = Number(process.env.PW_RECOVERY_RECORDS || 2);
assert.ok(Number.isInteger(records) && records >= 2 && records <= 250000, 'Use 2 to 250000 fixture records');
const scratch = mkdtempSync(join(server, 'node_modules', 'pw-drill-'));
const old = join(scratch, 'server');
const close = [];
const start = Date.now();
const dbUrl = name => new URL('/' + name, pgUrl).href;

async function stores(name) {
    const postgres = new pg.Pool({ connectionString: dbUrl(name) });
    close.push(() => postgres.end());
    const db = await mongoose.createConnection(mongo.href, { dbName: name }).asPromise();
    close.push(() => db.close());
    const model = db.model('ApiHit', ApiHit.schema, 'api_hits');
    await model.init();
    const metricsRepository = new MetricsRepository({ postgres, logger: { error() {} } });
    const processor = new ProcessorService({ metricsRepository, apiHitRepository: new ApiHitRepository({ model }) });
    return { db, postgres, processor, alerts: new AlertRepository({ postgres }), metricsRepository };
}

async function smoke(dir, db, expectedRules, workerOnly = false) {
    const serverSocket = createServer().listen(0, '127.0.0.1');
    await once(serverSocket, 'listening');
    const port = serverSocket.address().port;
    serverSocket.close();
    const origin = 'http://127.0.0.1:' + port;
    const entry = workerOnly ? 'src/services/processor/consumer.js' : 'src/server.js';
    const child = spawn(process.execPath, [entry], {
        cwd: dir, env: { ...process.env, NODE_ENV: workerOnly ? 'production' : 'test',
            PORT: String(port), PW_WORKER_HEALTH_PORT: String(port), JWT_SECRET: randomUUID(),
            MONGO_URI: mongo.href, MONGO_DB_NAME: db, DATABASE_URL: dbUrl(db), PG_SSL: 'false',
            RABBITMQ_URL: broker.href, RABBITMQ_QUEUE: db },
        stdio: ['ignore', 'pipe', 'pipe'],
    });
    let running = false;
    child.stdout.on('data', data => { if (data.toString().includes('Event consumer is running')) running = true; });
    child.stderr.resume();
    try {
        if (workerOnly) {
            for (let i = 0; i < 200 && child.exitCode === null; i++) {
                const probe = await fetch(origin + '/ready').catch(() => null);
                if (probe?.ok && (await probe.json()).ready) {
                    console.log('Production-mode standalone worker ready');
                    return;
                }
                await sleep(100);
            }
            assert.fail('Standalone worker unavailable');
        }
        for (let i = 0; i < 200 && !running && child.exitCode === null; i++) await sleep(100);
        assert.ok(running, 'Worker startup failed');
        assert.ok((await fetch(origin + '/health')).ok);
        if (dir === server) {
            for (let i = 0; i < 50 && !(await fetch(origin + '/ready')).ok; i++) await sleep(100);
            assert.ok((await fetch(origin + '/ready')).ok);
        }
        const login = await fetch(origin + '/api/auth/login', { method: 'POST',
            headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username, password }) });
        assert.ok(login.ok, 'Login failed');
        const { data: { token } } = await login.json();
        const rules = await fetch(origin + '/api/alerts/rules', { headers: { authorization: 'Bearer ' + token } });
        assert.ok(rules.ok);
        assert.equal((await rules.json()).data.length, expectedRules);
        console.log(dir === server ? 'Candidate ready' : 'Previous version healthy', 'with', expectedRules, 'rules');
    } finally {
        if (child.exitCode === null && child.signalCode === null) {
            const exit = once(child, 'exit');
            child.kill();
            await exit;
        }
    }
}

async function snapshot({ db, postgres }) {
    const raw = await db.collection('api_hits').find({}, { projection: { _id: 0, eventId: 1, statusCode: 1 } }).sort({ eventId: 1 }).toArray();
    const summary = (await postgres.query('SELECT total_hits, error_hits, avg_latency FROM endpoint_metrics')).rows;
    const incidents = (await postgres.query('SELECT id, status, superseded_by FROM alert_incidents ORDER BY id')).rows;
    const ledger = (await postgres.query('SELECT event_id FROM processed_metric_events ORDER BY event_id')).rows;
    return { raw, summary, incidents, ledger };
}

try {
    const file = join(scratch, 'previous.tar');
    execFileSync('git', ['archive', '--format=tar', '--output=' + file, previous, 'server/src', 'server/package.json'],
        { cwd: join(server, '..') });
    execFileSync('tar', ['-xf', file, '-C', scratch]);
    const pgExec = (...args) => docker('exec', pgContainer, ...args);
    const mongoExec = (...args) => docker('exec', mongoContainer, ...args);
    pgExec('createdb', '-U', 'postgres', source);
    const original = await stores(source);
    await original.db.collection('clients').insertOne({ _id: clientId, name: 'Test', isActive: true });
    await original.db.collection('users').insertOne({ username, password: await bcrypt.hash(password, 4),
        role: 'client_admin', clientId, isActive: true, isApproved: true, approvalStatus: 'approved' });
    await smoke(old, source, 0);
    // Legacy schema with two active incidents. Disable the fixture rule to prevent live dispatch.
    const rule = await original.alerts.createRule({ clientId: String(clientId), metric: 'error_count', name: 'drill',
        operator: '>', threshold: 1, enabled: false, windowMinutes: 5, severity: 'warning' });
    await original.postgres.query(`INSERT INTO alert_incidents(rule_id, client_id, message, status)
        VALUES ($1,$2,'first','open'),($1,$2,'second','acknowledged')`, [rule.id, String(clientId)]);
    await smoke(server, source, 1);
    const hit = { clientId, apiKeyId: new mongoose.Types.ObjectId(), timestamp: new Date(), serviceName: 'fixture',
        endpoint: '/check', method: 'GET', ip: '127.0.0.1', statusCode: 500, eventId: 'one', latencyMs: 25 };
    await original.processor.processEvent(hit);
    await original.processor.processEvent({ ...hit, eventId: 'two', statusCode: 200, latencyMs: 75 });
    // Bulk-seed a consistent, quiescent dataset. Live ingest is measured by the separate ramp.
    for (let offset = 2; offset < records; offset += 2000) {
        const batch = Array.from({ length: Math.min(2000, records - offset) }, (_, i) => ({
            ...hit, eventId: 'bulk-' + (offset + i), statusCode: 200, latencyMs: 50,
        }));
        await original.db.collection('api_hits').insertMany(batch);
    }
    if (records > 2) {
        await original.postgres.query(`INSERT INTO processed_metric_events(event_id)
            SELECT 'bulk-' || n FROM generate_series(2,$1::int-1) AS n`, [records]);
        await original.postgres.query('UPDATE endpoint_metrics SET total_hits=$1', [records]);
    }
    const before = await snapshot(original);
    assert.equal(before.raw.length, records);
    assert.equal(before.ledger.length, records);
    assert.deepEqual(before.incidents.map(i => i.status), ['resolved', 'acknowledged']);
    assert.deepEqual(before.summary, [{ total_hits: records, error_hits: 1, avg_latency: '50.000' }]);
    const backupStart = Date.now();
    pgExec('pg_dump', '-U', 'postgres', '-Fc', '-f', archive + '.dump', source);
    mongoExec('mongodump', '--db', source, '--archive=' + archive + '.archive');
    const restoreStart = Date.now();
    pgExec('createdb', '-U', 'postgres', target);
    pgExec('pg_restore', '-U', 'postgres', '--exit-on-error', '-d', target, archive + '.dump');
    mongoExec('mongorestore', '--stopOnError', '--archive=' + archive + '.archive',
        '--nsFrom=' + source + '.*', '--nsTo=' + target + '.*');
    const restoreEnd = Date.now();
    console.log(JSON.stringify({ records, backupMs: restoreStart - backupStart, restoreMs: restoreEnd - restoreStart }));
    const restored = await stores(target);
    assert.deepEqual(await snapshot(restored), before);
    await restored.processor.processEvent(hit);
    await restored.processor.applyMetrics(hit);
    assert.deepEqual(await snapshot(restored), before);
    console.log('Both backups restored and replay verified', JSON.stringify(before.summary));
    await smoke(server, target, 1);
    await smoke(server, target, 1, true);
    console.log('Verified recovery including app and worker startup in', Date.now() - restoreStart, 'ms');
    const rollbackStart = Date.now();
    await restored.postgres.query('ALTER TABLE alert_incidents DISABLE TRIGGER alert_transition');
    await smoke(old, target, 1);
    console.log('Rollback to previous app with login in', Date.now() - rollbackStart, 'ms');
    assert.deepEqual(await snapshot(restored), before);
    await smoke(server, target, 1);
    assert.deepEqual(await snapshot(restored), before);
    assert.equal((await restored.postgres.query("SELECT tgenabled FROM pg_trigger WHERE tgname='alert_transition'")).rows[0].tgenabled, 'O');
    console.log('Upgrade, rollback and re-upgrade passed in', Date.now() - start, 'ms');
} finally {
    await Promise.all(close.map(release => release()));
    if (dirname(scratch) === join(server, 'node_modules') && basename(scratch).startsWith('pw-drill-')) {
        rmSync(scratch, { recursive: true });
    }
}
