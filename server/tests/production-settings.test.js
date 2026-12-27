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
