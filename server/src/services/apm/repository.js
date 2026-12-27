import { readFileSync } from 'node:fs';
import AppError from '../../shared/utils/AppError.js';
import { settings, traceId } from './contracts.js';

const schema = readFileSync(new URL('./schema.sql', import.meta.url), 'utf8');
const nowMs = '(extract(epoch FROM now()) * 1000)::float8';
const cutoff = 'start_ms >= ' + nowMs + ' - days * 86400000::float8';
const visible = ' FROM apm_spans JOIN apm_limits USING (tenant) WHERE tenant=$1 AND ' + cutoff;

export class TraceStore {
    constructor(pool) {
        this.pool = pool;
    }
    init() {
        return this.pool.query(schema);
    }
    async ensure(tenant) {
        await this.pool.query('INSERT INTO apm_limits (tenant) VALUES ($1) ON CONFLICT DO NOTHING', [tenant]);
    }
    async reject(tenant, count = 1) {
        await this.pool.query(
            `INSERT INTO apm_limits (tenant,rejected) VALUES ($1,$2)
            ON CONFLICT (tenant) DO UPDATE SET rejected=apm_limits.rejected+$2`,
            [tenant, count]
        );
    }
    async policy(tenant, values) {
        if (values) {
            const result = settings.safeParse(values);
            if (!result.success) throw new AppError('Invalid retention, quota or slow query threshold', 400);
            const { days, quota, slow } = result.data;
            await this.pool.query(
                `INSERT INTO apm_limits(tenant,days,quota,slow) VALUES($1,$2,$3,$4)
                ON CONFLICT (tenant) DO UPDATE SET days=$2,quota=$3,slow=$4`,
                [tenant, days, quota, slow]
            );
        } else await this.ensure(tenant);
        const { rows } = await this.pool.query(
            `SELECT days, quota, slow, dropped::float8, rejected::float8, accepted::float8, duplicates::float8,
            delay_ms, last_delivery, (SELECT count(*) ${visible})::int AS used FROM apm_limits WHERE tenant=$1`,
            [tenant]
        );
        return rows[0];
    }
    async purge() {
        for (const table of ['apm_spans', 'apm_runtime']) {
            await this.pool.query(`DELETE FROM ${table} t USING apm_limits l
                WHERE t.tenant=l.tenant AND NOT (${cutoff})`);
        }
    }
    async save({ tenant, batch, queued }) {
        const db = await this.pool.connect();
        try {
            await db.query('BEGIN');
            await db.query('INSERT INTO apm_limits (tenant) VALUES ($1) ON CONFLICT DO NOTHING', [tenant]);
            // Serialize writers only for this tenant, including concurrent queue consumers.
            const {
                rows: [policy],
            } = await db.query('SELECT * FROM apm_limits WHERE tenant=$1 FOR UPDATE', [tenant]);
            const { service, release, version, spans, runtime, stats } = batch;
            const meta = { service, release, version };
            const oldest = Date.now() - policy.days * 86400000;
            const live = spans.filter((s) => s.start >= oldest).map((s) => ({ ...s, ...meta }));
            let inserted = 0,
                duplicates = 0;
            if (live.length) {
                const {
                    rows: [counts],
                } = await db.query(
                    `WITH fresh AS (
                    SELECT DISTINCT ON (v->>'traceId',v->>'spanId') v
                    FROM jsonb_array_elements($2::jsonb) v WHERE NOT EXISTS (
                        SELECT 1 FROM apm_spans WHERE tenant=$1 AND trace_id=v->>'traceId' AND span_id=v->>'spanId'
                    )
                ), saved AS (
                    INSERT INTO apm_spans(tenant,trace_id,span_id,start_ms,duration,service,kind,failed,payload)
                    SELECT $1,v->>'traceId',v->>'spanId',(v->>'start')::float8,(v->>'duration')::float8,
                        v->>'service', v->>'type',(v->>'failed')::boolean,v FROM fresh
                    LIMIT greatest(0,$3::int-(SELECT count(*) FROM apm_spans WHERE tenant=$1 AND start_ms >= $4))
                    ON CONFLICT DO NOTHING RETURNING 1
                ) SELECT (SELECT count(*) FROM saved)::int AS inserted, count(*)::int AS fresh FROM fresh`,
                    [tenant, JSON.stringify(live), policy.quota, oldest]
                );
                inserted = counts.inserted;
                duplicates = live.length - counts.fresh;
            }
            if (runtime && runtime.start >= oldest) {
                await db.query(`INSERT INTO apm_runtime VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING`, [
                    tenant,
                    service,
                    runtime.id,
                    runtime.start,
                    { ...meta, ...runtime, stats },
                ]);
                await db.query(
                    `DELETE FROM apm_runtime WHERE tenant=$1 AND sample_id IN
                    (SELECT sample_id FROM apm_runtime WHERE tenant=$1 ORDER BY start_ms DESC OFFSET $2)`,
                    [tenant, Math.min(policy.quota, 50000)]
                );
            }
            await db.query(
                `UPDATE apm_limits SET accepted=accepted+$2, duplicates=duplicates+$3,
                dropped=dropped+$4,delay_ms=$5,last_delivery=now() WHERE tenant=$1`,
                [
                    tenant,
                    inserted,
                    duplicates,
                    spans.length - inserted - duplicates,
                    Math.max(0, Math.min(2147483647, Date.now() - queued)),
                ]
            );
            await db.query('COMMIT');
        } catch (err) {
            await db.query('ROLLBACK');
            throw err;
        } finally {
            db.release();
        }
    }
    async list(tenant, filters = {}) {
        const result = zSearch(filters);
        const { start, service, name, failed, duration, id, offset } = result;
        return (
            await this.pool.query(
                `WITH hits AS (
            SELECT trace_id, min(start_ms) AS started, max(start_ms+duration)-min(start_ms) AS elapsed,
                count(*)::int AS spans, count(*) FILTER(WHERE failed)::int AS failed_spans,
                coalesce((array_agg(failed ORDER BY start_ms,duration DESC) FILTER
                    (WHERE kind='server' AND NOT (payload ? 'parentId')))[1],bool_or(failed)) AS failed,
                (array_agg(payload ORDER BY start_ms, duration DESC))[1] AS root
            ${visible} AND start_ms >= $2 AND ($7='' OR trace_id=$7)
            GROUP BY trace_id
            HAVING bool_or(($3='' OR service=$3) AND ($4='' OR strpos(lower(payload->>'name'),lower($4))>0))
        ) SELECT * FROM hits WHERE ($5::boolean IS NULL OR failed=$5) AND elapsed >= $6
            ORDER BY started DESC,trace_id LIMIT 26 OFFSET $8`,
                [tenant, start, service, name, failed, duration, id, offset]
            )
        ).rows;
    }
    async detail(tenant, id) {
        if (!traceId.test(id)) throw new AppError('Invalid trace ID', 400);
        const { rows } = await this.pool.query(
            'SELECT payload' + visible + ' AND trace_id=$2 ORDER BY start_ms, duration DESC LIMIT 2001',
            [tenant, id]
        );
        if (!rows.length) throw new AppError('Trace unavailable', 404);
        return { spans: rows.slice(0, 2000).map((row) => row.payload), truncated: rows.length > 2000 };
    }
}

export function zSearch(filters) {
    const { range = '1h', service = '', name = '', status = '', duration = '0', id = '', page = '1' } = filters;
    const hours = { '15m': 0.25, '1h': 1, '24h': 24, '7d': 168, '30d': 720 };
    if (
        ![range, service, name, status, duration, id, page].every(
            (v) => typeof v === 'string' && v.length <= 200
        ) ||
        !Object.hasOwn(hours, range) ||
        !['', 'failed', 'ok'].includes(status) ||
        (id && !traceId.test(id)) ||
        !/^\d{1,8}(\.\d+)?$/.test(duration || '0') ||
        !/^[1-9]\d{0,5}$/.test(page)
    ) {
        throw new AppError('Invalid trace filters', 400);
    }
    return {
        start: Date.now() - hours[range] * 3600000,
        service,
        name,
        failed: status ? status === 'failed' : null,
        duration: Number(duration),
        id,
        offset: (Number(page) - 1) * 25,
    };
}
