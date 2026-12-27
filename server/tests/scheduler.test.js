import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { setTimeout as sleep } from 'node:timers/promises';
import pg from 'pg';
import { startScheduler } from '../src/services/synthetics/scheduler.js';
import { SyntheticService } from '../src/services/synthetics/services/SyntheticService.js';
import { JourneyService } from '../src/services/synthetics/services/JourneyService.js';
import { SyntheticRepository } from '../src/services/synthetics/repository/SyntheticRepository.js';
import { JourneyRepository } from '../src/services/synthetics/repository/JourneyRepository.js';

test('scheduler polls checks and journeys every second and stops both', t => {
    t.mock.timers.enable({ apis: ['setInterval'] });
    const calls = [];
    const stop = startScheduler({
        syntheticService: { runDue: async () => calls.push('check') },
        journeyService: { runDue: async () => calls.push('journey') },
    }, console);
    t.mock.timers.tick(1000);
    stop();
    t.mock.timers.tick(1000);
    assert.deepEqual(calls, ['check', 'journey', 'check', 'journey']);
});

test('two schedulers run each due HTTP check and multi-step journey only once',
    { skip: !process.env.PW_TEST_PG_URL }, async t => {
        const name = 'test_' + randomUUID().replaceAll('-', '');
        const pool = new pg.Pool({ connectionString: process.env.PW_TEST_PG_URL, options: '-c search_path=' + name });
        const postgres = { getPool: () => pool, query: (...args) => pool.query(...args) };
        await pool.query('CREATE SCHEMA ' + name);
        t.after(() => pool.query('DROP SCHEMA ' + name + ' CASCADE').finally(() => pool.end()));
        const checks = new SyntheticRepository({ postgres });
        const journeys = new JourneyRepository({ postgres });
        await checks.ensureSchema();
        await journeys.ensureSchema();
        const requests = [];
        const server = createServer((req, res) => {
            requests.push(req.url);
            res.end(JSON.stringify({ id: 42 }));
        });
        await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
        t.after(() => server.close());
        const url = 'http://127.0.0.1:' + server.address().port;
        const check = new SyntheticService({ repository: checks });
        const journey = new JourneyService({ repository: journeys });
        const c = await check.create('test', { name: 'probe', intervalSeconds: 10, url: url + '/check' });
        const j = await journey.create('test', {
            name: 'flow', intervalSeconds: 30, steps: [
                { name: 'start', url: url + '/start', extractVariables: [{ varName: 'id', jsonPath: '$.id' }] },
                { name: 'end', url: url + '/end/{{id}}' },
            ],
        });
        const poll = () => Promise.all([check.runDue(), journey.runDue(),
            new SyntheticService({ repository: new SyntheticRepository({ postgres }) }).runDue(),
            new JourneyService({ repository: new JourneyRepository({ postgres }) }).runDue()]);
        await poll();
        await poll();
        assert.deepEqual(requests.sort(), ['/check', '/end/42', '/start']);
        assert.equal((await journeys.list())[0].last_run_status, 'pass');
        assert.equal((await journeys.runs(j.id))[0].passed_steps, 2);
        if (process.env.PW_TEST_REAL_TIMERS) {
            const stop = startScheduler({ syntheticService: check, journeyService: journey }, console);
            try { await sleep(32500); } finally { stop(); }
            assert.equal((await checks.runs(c.id)).length, 4);
            assert.equal((await journeys.runs(j.id)).length, 2);
            return;
        }
        await pool.query("UPDATE synthetic_checks SET last_run_at = now() - interval '10 seconds'");
        await pool.query("UPDATE synthetic_journeys SET last_run_at = now() - interval '30 seconds'");
        await poll();
        assert.equal((await checks.runs(c.id)).length, 2);
        assert.equal((await journeys.runs(j.id)).length, 2);
        await pool.query('UPDATE synthetic_checks SET last_run_at = null');
        const [scheduled] = await checks.due(1);
        assert.ok(scheduled.claim_until);
        await checks.recordRun(c.id, { success: true }, c);
        await pool.query('UPDATE synthetic_checks SET last_run_at = null');
        assert.equal((await checks.due(1)).length, 0, 'a manual run cannot release a scheduled lease');
        await checks.recordRun(c.id, { success: true }, scheduled);
        assert.equal((await checks.list())[0].scheduled_until, null);

        await pool.query('UPDATE synthetic_checks SET enabled = false, last_run_at = null');
        await pool.query('UPDATE synthetic_journeys SET enabled = false, last_run_at = null');
        await poll();
        assert.equal(requests.length, 6);
    });

test('slow and failed claims cannot overbook or permanently block the scheduler', async () => {
    let release, calls = 0;
    const service = new SyntheticService({ repository: { due: async limit => {
        calls++;
        assert.equal(limit, 5);
        if (calls === 1) return new Promise(resolve => { release = resolve; });
        if (calls === 2) throw new Error('temporary SQL failure');
        return [];
    } } });
    const first = service.runDue();
    await service.runDue();
    assert.equal(calls, 1);
    release([]);
    await first;
    await assert.rejects(service.runDue(), /temporary SQL failure/);
    await service.runDue();
    assert.equal(calls, 3);
});
