import { zSearch } from './repository.js';

const metrics = `count(*)::int AS calls, count(*) FILTER(WHERE failed)::int AS failures,
    percentile_cont(.95) WITHIN GROUP (ORDER BY duration) AS p95, avg(duration) AS mean,
    count(*) FILTER(WHERE (payload->>'retry')::int>0)::int AS retries`;
const scope = ` JOIN apm_limits USING(tenant)
    WHERE tenant=$1 AND start_ms>=greatest($2, $4::float8-days*86400000::float8)
    AND start_ms<=$4 AND ($3='' OR service=$3) `;

export function heapGrowth(samples) {
    // An indicator, not proof of a leak. Require sustained growth in one process over at least two minutes.
    const recent = samples.slice(-6);
    if (recent.length < 6 || recent.at(-1).start - recent[0].start < 120000) return false;
    return (
        recent.at(-1).heap > recent[0].heap * 1.2 &&
        recent.at(-1).heap - recent[0].heap > 5 * 1024 * 1024 &&
        recent.every((s, i) => !i || s.heap > recent[i - 1].heap)
    );
}

export async function overview(pool, tenant, filters) {
    const { start, service } = zSearch(filters);
    const now = Date.now();
    const read = async (sql) => (await pool.query(sql, [tenant, start, service, now])).rows;
    const [services, dependencies, databases, releases, history, runtime] = await Promise.all([
        read(`SELECT service,${metrics}, count(*) FILTER(WHERE kind='server')::int AS requests
            FROM apm_spans ${scope} GROUP BY service ORDER BY calls DESC LIMIT 100`),
        read(`WITH observed AS (
            SELECT * FROM apm_spans ${scope} AND kind IN ('http','postgres','mongo','publish','consume')
        ), edges AS (
            SELECT service,kind,failed,duration,payload,
                coalesce((SELECT child.service FROM apm_spans child
                    WHERE child.tenant=observed.tenant AND child.trace_id=observed.trace_id
                    AND child.payload->>'parentId'=observed.span_id AND child.kind='server'
                    AND observed.kind='http' LIMIT 1),payload->>'target','unknown') AS target
            FROM observed
        ) SELECT service,kind,target,${metrics},avg((payload->>'queueMs')::float8) AS delay
            FROM edges GROUP BY service,kind,target ORDER BY calls DESC LIMIT 200`),
        read(`WITH queries AS (SELECT *,count(*) OVER (PARTITION BY trace_id,service,
                payload->>'parentId',payload->>'fingerprint') AS repetitions
            FROM apm_spans ${scope} AND kind IN ('mongo','postgres'))
            SELECT service,kind,payload->>'target' AS target,payload->>'name' AS operation,
                payload->>'fingerprint' AS fingerprint, ${metrics},
                count(*) FILTER(WHERE duration>=slow)::int AS slow,
                count(DISTINCT trace_id) FILTER(WHERE repetitions>=5 AND payload?'fingerprint')::int AS repeated,
                (array_agg(trace_id ORDER BY duration DESC))[1] AS example
            FROM queries GROUP BY service,kind,target,operation,fingerprint ORDER BY p95 DESC LIMIT 100`),
        read(`SELECT service,payload->>'release' AS release,payload->>'version' AS version,
                max(start_ms) AS last,${metrics} FROM apm_spans ${scope}
            AND kind='server' GROUP BY service,release,version ORDER BY last DESC LIMIT 100`),
        read(`SELECT least(23,floor(24*(start_ms-$2)/greatest(1,$4::float8-$2)))::int AS bucket,
            kind,${metrics} FROM apm_spans ${scope} GROUP BY bucket,kind ORDER BY bucket`),
        read(`WITH ranked AS (SELECT payload, start_ms,row_number() OVER (
            PARTITION BY service,payload->>'instance' ORDER BY start_ms DESC) AS n
            FROM apm_runtime ${scope}) SELECT payload FROM ranked WHERE n<=60 ORDER BY start_ms DESC LIMIT 1200`),
    ]);
    const instances = new Map();
    for (const { payload } of runtime.reverse()) {
        const key = payload.service + ':' + payload.instance;
        if (!instances.has(key)) instances.set(key, []);
        instances.get(key).push(payload);
    }
    return {
        start,
        now,
        services,
        dependencies,
        databases,
        releases,
        history,
        runtime: [...instances.values()].map((samples) => ({
            latest: samples.at(-1),
            samples,
            growth: heapGrowth(samples),
        })),
    };
}

export async function regression(pool, rule, now = Date.now()) {
    const width = rule.window_minutes * 60000;
    const {
        rows: [row],
    } = await pool.query(
        `SELECT
        percentile_cont(.95) WITHIN GROUP(ORDER BY duration) FILTER(WHERE start_ms >= $5) AS current,
        percentile_cont(.95) WITHIN GROUP(ORDER BY duration) FILTER(WHERE start_ms < $5) AS previous
        FROM apm_spans ${scope} AND kind='server' AND ($6='' OR payload->>'name'=$6)`,
        [rule.client_id, now - 2 * width, rule.service_name || '', now, now - width, rule.endpoint || '']
    );
    if (row.current == null || !(row.previous > 0)) return null;
    return ((row.current - row.previous) * 100) / row.previous;
}
