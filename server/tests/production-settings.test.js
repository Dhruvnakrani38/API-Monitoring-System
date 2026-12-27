import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

test('production refuses missing credentials and allows explicit connection settings', () => {
    const load = env => spawnSync(process.execPath, ['--input-type=module', '-e',
        "import './src/shared/config/index.js'"], { env: { ...process.env, NODE_ENV: 'production',
        JWT_SECRET: 'x'.repeat(40), MONGO_URI: 'mongodb://localhost', DATABASE_URL: '',
        PG_PASSWORD: 'test', RABBITMQ_URL: 'amqp://localhost', ...env } }).status;
    for (const key of ['JWT_SECRET', 'MONGO_URI', 'PG_PASSWORD', 'RABBITMQ_URL']) {
        assert.notEqual(load({ [key]: '' }), 0, key);
    }
    assert.equal(load({}), 0);
    assert.equal(load({ PG_PASSWORD: '', DATABASE_URL: 'postgres://localhost' }), 0);
    const compose = readFileSync(new URL('../docker-compose.prod.yml', import.meta.url), 'utf8');
    for (const line of compose.split('\n').filter(l => /(?:PASSWORD|PASS|SECRET|MONGO_URI|RABBITMQ_URL): /.test(l))) {
        assert.ok(line.includes('$' + '{') && line.includes(':?'));
    }
});

test('local secret generator creates distinct settings and refuses to overwrite existing values', async () => {
    const { mkdtempSync, mkdirSync, copyFileSync, rmSync } = await import('node:fs');
    const { join } = await import('node:path');
    const { tmpdir } = await import('node:os');
    const dir = mkdtempSync(join(tmpdir(), 'pw-local-'));
    try {
        mkdirSync(join(dir, 'scripts'));
        const generator = join(dir, 'scripts', 'create-local-env.mjs');
        copyFileSync(new URL('../../scripts/create-local-env.mjs', import.meta.url), generator);
        assert.equal(spawnSync(process.execPath, [generator]).status, 0);
        const file = join(dir, '.env.pwlocal');
        const settings = readFileSync(file, 'utf8');
        const values = settings.trim().split('\n').map(item => item.split('=')[1]);
        assert.equal(new Set(values).size, 8);
        assert.ok(values.every(item => item.length >= 24));
        assert.notEqual(spawnSync(process.execPath, [generator]).status, 0);
        assert.equal(readFileSync(file, 'utf8'), settings);
        const { writeFileSync } = await import('node:fs');
        const previous = settings.split('PW_PGADMIN=')[0];
        writeFileSync(file, previous);
        const upgrade = () => spawnSync(process.execPath, [generator, '--ensure-pgadmin']).status;
        assert.equal(upgrade(), 0);
        const updated = readFileSync(file, 'utf8');
        assert.ok(updated.startsWith(previous + 'PW_PGADMIN='));
        assert.match(updated, /^PW_PGADMIN_EMAIL=admin-[a-f0-9]+@example\.com$/m);
        assert.equal(upgrade(), 0);
        assert.equal(readFileSync(file, 'utf8'), updated);
    } finally { rmSync(dir, { recursive: true }); }
});
