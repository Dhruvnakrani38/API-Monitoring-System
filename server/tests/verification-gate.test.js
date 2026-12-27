import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { SyntheticService } from '../src/services/synthetics/services/SyntheticService.js';

const verify = async checks => {
    const service = new SyntheticService({ repository: { list: async () => checks } });
    service.run = async check => ({ success: check.ok });
    return service.runAll();
};

test('only a nonempty list of successful enabled checks passes', async () => {
    for (const checks of [[], [{ enabled: false, ok: true }]]) {
        const report = await verify(checks);
        assert.equal(report.status, 'skipped');
        assert.equal(report.allPassed, false);
    }
    assert.equal((await verify([{ ok: true }, { ok: false }])).status, 'failed');
    assert.equal((await verify([{ ok: true }, { enabled: false }])).status, 'passed');
});

test('CLI rejects missing credentials, empty, inconsistent and failed responses', async t => {
    let report, code = 200;
    const server = createServer((req, res) => {
        assert.equal(req.method, 'POST');
        assert.equal(req.url, '/api/synthetics/trigger-all');
        assert.equal(req.headers.authorization, 'Bearer test');
        res.writeHead(code, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true, data: report }));
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => server.close());
    const cli = fileURLToPath(new URL('../../scripts/pulsewatch-ci.js', import.meta.url));
    const run = (token = 'test') => new Promise(resolve => {
        const env = { ...process.env, PULSEWATCH_TOKEN: token, PULSEWATCH_CLIENT_ID: '',
            PULSEWATCH_URL: 'http://127.0.0.1:' + server.address().port };
        execFile(process.execPath, [cli], { env, timeout: 10000 }, err => resolve(err ? err.code : 0));
    });
    assert.equal(await run(''), 2);
    report = await verify([]);
    assert.equal(await run(), 2);
    report = { totalChecks: 0, passedChecks: 0, allPassed: true, results: [] };
    assert.equal(await run(), 2);
    report = await verify([{ ok: false }]);
    assert.equal(await run(), 1);
    report = await verify([{ ok: true }]);
    assert.equal(await run(), 0);
    code = 503;
    assert.equal(await run(), 1);
    code = 200;
    report.totalChecks = 2;
    assert.equal(await run(), 1);
});
