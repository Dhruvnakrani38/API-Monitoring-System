// Disposable schema in an explicitly configured local test database.
import pg from 'pg';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { TraceStore } from '../src/services/apm/repository.js';
import { overview } from '../src/services/apm/analytics.js';

const url = new URL(process.env.PW_TEST_PG_URL);
assert.ok(['127.0.0.1', 'localhost'].includes(url.hostname));
const schema = 'bench_' + randomUUID().replaceAll('-', '');
url.searchParams.set('options', '-c search_path=' + schema);
const pool = new pg.Pool({ connectionString: url.href });
try {
    await pool.query('CREATE SCHEMA ' + schema);
    const repo = new TraceStore(pool);
    await repo.init();
    await repo.ensure('demo');
    await pool.query(
        `WITH dataset AS (
        SELECT md5((i/10)::text) AS id, lpad(to_hex(i+1),16,'0') AS span,
            $1::float8-3000000+300*(i/10)+i%10 AS at_ms,
            CASE WHEN i%10=0 THEN 'server' ELSE 'internal' END AS kind,
            CASE WHEN i%10=0 THEN '/orders' ELSE 'operation' END AS name,
            CASE WHEN i%10=0 THEN 190 ELSE 10 END AS ms
        FROM generate_series(0,99999) i
    ) INSERT INTO apm_spans SELECT 'demo',id,span,at_ms,ms,'checkout',kind,false,
        jsonb_build_object('type',kind,'name',name,'traceId',id,'spanId',span,'start',at_ms,
            'duration',ms,'service','checkout','failed',false,'retry',0) FROM dataset`,
        [Date.now()]
    );
    await pool.query('ANALYZE apm_spans');
    const search = async () => {
        const result = await repo.list('demo', { service: 'checkout', name: 'orders', duration: '100' });
        assert.equal(result.length, 26);
        assert.equal(result[0].spans, 10);
    };
    const dashboard = async () => {
        const result = await overview(pool, 'demo', {});
        assert.equal(result.services[0].calls, 100000);
    };
    for (const query of [search, dashboard]) {
        const timings = [];
        for (let i = 0; i < 3; i++) {
            const start = performance.now();
            await query();
            timings.push(Math.round(performance.now() - start));
        }
        console.log(query.name, '100k spans / 10k traces (ms)', timings);
    }
} finally {
    await pool.query('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE');
    await pool.end();
}
