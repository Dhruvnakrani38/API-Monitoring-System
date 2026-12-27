// Read-only localhost checks. Read credentials from .env.pwlocal without echoing them.
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import pg from 'pg';

const host = '127.0.0.1';
const db = 'pw_local';
const { PW_BROKER, PW_PGADMIN, PW_POSTGRES, PW_MONGO } = process.env;
const results = [];

async function check(name, fn) {
    try {
        const detail = await fn();
        results.push({ name, ok: true, detail });
    } catch (error) {
        // Even an upstream error might include login material.
        results.push({ name, ok: false, error: error.name, line: error.stack?.match(/verify-local-services\.mjs:(\d+)/)?.[1], code: error.cause?.code || error.code });
        process.exitCode = 1;
    }
}

async function http(port, path, options = {}) {
    return fetch('http://' + host + ':' + port + path, {
        redirect: 'manual', signal: AbortSignal.timeout(10000), ...options
    });
}

await check('RabbitMQ Management', async () => {
    const headers = { Authorization: 'Basic ' + Buffer.from('local:' + PW_BROKER).toString('base64') };
    assert.ok((await http(15672, '/')).ok);
    const who = await http(15672, '/api/whoami', { headers });
    assert.ok(who.ok);
    assert.equal((await who.json()).name, 'local');
    const queue = await http(15672, '/api/queues/%2F/local_hits', { headers });
    assert.ok(queue.ok);
    const info = await queue.json();
    return { queue: info.name, consumers: info.consumers, messages: info.messages };
});

await check('PostgreSQL', async () => {
    const client = new pg.Client({ host, database: db, port: 5432, user: 'local',
        password: PW_POSTGRES, connectionTimeoutMillis: 6000, query_timeout: 8000 });
    try {
        await client.connect();
        const { rows: [result] } = await client.query(
            'SELECT current_database() AS db,current_user AS role,(SELECT count(*) FROM synthetic_checks) AS checks');
        assert.equal(result.db, db);
        assert.equal(result.role, 'local');
        return result;
    } finally { await client.end(); }
});

await check('MongoDB', async () => {
    const client = new mongoose.mongo.MongoClient('mongodb://' + host + ':27018', {
        authSource: 'admin', auth: { username: 'local', password: PW_MONGO }, serverSelectionTimeoutMS: 6000
    });
    try {
        const database = client.db(db);
        assert.equal((await database.command({ ping: 1 })).ok, 1);
        return { db, clients: await database.collection('clients').countDocuments() };
    } finally { await client.close(); }
});

await check('pgAdmin', async () => {
    const cookies = new Map();
    async function page(path, options = {}) {
        const cookie = Array.from(cookies, ([k, v]) => k + '=' + v).join('; ');
        const response = await http(8081, path, { ...options, headers: { cookie } });
        for (const field of response.headers.getSetCookie()) {
            const item = field.split(';')[0];
            const i = item.indexOf('=');
            cookies.set(item.slice(0, i), item.slice(i + 1));
        }
        return response;
    }
    const login = await page('/login');
    assert.equal(login.status, 200);
    const form = await login.text();
    const token = form.match(/"csrfToken":\s*"([^"]+)"/)?.[1];
    assert.ok(token);
    assert.match(form, /"loginUrl":\s*"\/authenticate\/login"/);
    const result = await page('/authenticate/login', { method: 'POST', body: new URLSearchParams({
        csrf_token: token, email: process.env.PW_PGADMIN_EMAIL, password: PW_PGADMIN, language: 'en'
    }) });
    assert.ok([200,302,303].includes(result.status));
    const home = await page('/browser/');
    assert.equal(home.status, 200);
    assert.ok((await home.text()).includes('pgAdmin'));
    return { authenticated: true, browser: home.status };
});

console.log(JSON.stringify(results));
