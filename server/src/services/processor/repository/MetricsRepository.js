import { BaseRepository } from "./BaseRepository.js";

const MAX_LIMIT = 1000;
const QUERY_TIMEOUT_MS = 30000;

export class MetricsRepository extends BaseRepository {
    constructor({ logger: l, postgres: pg } = {}) {
        super({ logger: l });
        this.postgres = pg;
    }

    async ensureSchema() {
        if (!this.postgres) return;
        const ddl = `
            CREATE TABLE IF NOT EXISTS processed_metric_events (
                event_id TEXT PRIMARY KEY,
                processed_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
            );
            CREATE TABLE IF NOT EXISTS endpoint_metrics (
                id SERIAL PRIMARY KEY,
                client_id VARCHAR(24) NOT NULL,
                service_name VARCHAR(255) NOT NULL,
                endpoint VARCHAR(500) NOT NULL,
                method VARCHAR(10) NOT NULL,
                time_bucket TIMESTAMP NOT NULL,
                total_hits INTEGER DEFAULT 0,
                error_hits INTEGER DEFAULT 0,
                avg_latency NUMERIC(10,3) DEFAULT 0.000,
                min_latency NUMERIC(10,3) DEFAULT 0.000,
                max_latency NUMERIC(10,3) DEFAULT 0.000,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                UNIQUE(client_id, service_name, endpoint, method, time_bucket)
            );
            CREATE INDEX IF NOT EXISTS idx_endpoint_metrics_client_id ON endpoint_metrics(client_id);
            CREATE INDEX IF NOT EXISTS idx_endpoint_metrics_service ON endpoint_metrics(client_id, service_name);
            CREATE INDEX IF NOT EXISTS idx_endpoint_metrics_time ON endpoint_metrics(time_bucket);
            CREATE INDEX IF NOT EXISTS idx_endpoint_metrics_endpoint ON endpoint_metrics(client_id, service_name, endpoint);
        `;
        await this.postgres.query(ddl);
    }


    async upsertEndpointMetrics(metricsData) {
        try {
            const {
                clientId,
                serviceName,
                endpoint,
                method,
                totalHits,
                errorHits,
                avgLatency,
                minLatency,
                maxLatency,
                timeBucket,
            } = metricsData;

            // The ID claim and increment commit or roll back as one statement.
            if (!metricsData.eventId) throw new Error('Metrics require an event ID');
            const query = `
            WITH claimed AS (
                INSERT INTO processed_metric_events (event_id) VALUES ($11)
                ON CONFLICT (event_id) DO NOTHING
                RETURNING event_id
            )
            INSERT INTO endpoint_metrics (
            client_id, service_name, endpoint, method, total_hits, error_hits,
            avg_latency, min_latency, max_latency, time_bucket
            )
            SELECT $1, $2, $3, $4, $5, $6, $7, $8, $9, $10 FROM claimed WHERE TRUE
            ON CONFLICT (client_id, service_name, endpoint, method, time_bucket)
            DO UPDATE SET
               total_hits = endpoint_metrics.total_hits + EXCLUDED.total_hits,
               error_hits = endpoint_metrics.error_hits + EXCLUDED.error_hits,
               avg_latency = (
                ((endpoint_metrics.avg_latency * endpoint_metrics.total_hits) + (EXCLUDED.avg_latency * EXCLUDED.total_hits))
                / NULLIF(endpoint_metrics.total_hits + EXCLUDED.total_hits, 0)
               ),
                min_latency = LEAST(endpoint_metrics.min_latency, EXCLUDED.min_latency),
                max_latency = GREATEST(endpoint_metrics.max_latency, EXCLUDED.max_latency),
                updated_at = CURRENT_TIMESTAMP
            `

            await this._query(query, [
                clientId,
                serviceName,
                endpoint,
                method,
                totalHits,
                errorHits,
                avgLatency,
                minLatency,
                maxLatency,
                timeBucket,
                metricsData.eventId,
            ])
        } catch (error) {
            this.logger.error('Error upserting endpoint metrics:', error);
            throw error;
        }
    };

    // The SQL summary covers complete hours. Boundary rows are already scoped
    // by client in MongoDB and use the same columns, so all aggregates stay weighted.
    _source({ clientId, serviceName, endpoint, startTime, endTime, edges }) {
        const params = [];
        const where = [];
        const filter = (condition, value) => {
            if (value != null) where.push(condition + ' $' + params.push(value));
        };
        filter('client_id =', clientId);
        filter('service_name =', serviceName);
        filter('endpoint =', endpoint);
        filter('time_bucket >=', startTime);
        filter('time_bucket <=', endTime);
        const predicate = where.length ? ' WHERE ' + where.join(' AND ') : '';
        if (!edges?.length) return { from: 'endpoint_metrics' + predicate, params };

        const rows = edges.filter(row => (serviceName == null || row.service_name === serviceName)
            && (endpoint == null || row.endpoint === endpoint));
        // endpoint_metrics uses local TIMESTAMP without time zone. Encode edge
        // timestamps in the same wall clock, even if PostgreSQL runs in UTC.
        const index = params.push(JSON.stringify(rows.map(row => {
            const date = row.time_bucket;
            const local = new Date(date.getTime() - date.getTimezoneOffset() * 60_000);
            return { ...row, time_bucket: local.toISOString().slice(0, -1) };
        })));
        const from = `(
            SELECT service_name, endpoint, method, total_hits, error_hits, avg_latency,
                   min_latency, max_latency, time_bucket FROM endpoint_metrics${predicate}
            UNION ALL
            SELECT * FROM jsonb_to_recordset($${index}::jsonb) AS edge(
                service_name text, endpoint text, method text, total_hits bigint, error_hits bigint,
                avg_latency numeric, min_latency numeric, max_latency numeric, time_bucket timestamp)
        ) AS metrics`;
        return { from, params };
    }

    async getMetrics(filter = {}) {
        const { limit = 100, offset = 0 } = filter;
        const { from, params } = this._source(filter);
        const limitIndex = params.push(Math.min(Math.max(1, limit), MAX_LIMIT));
        const offsetIndex = params.push(Math.max(0, offset));
        const result = await this._query(`
            SELECT service_name, endpoint, method, SUM(total_hits) AS total_hits, SUM(error_hits) AS error_hits,
                   SUM(avg_latency * total_hits) / NULLIF(SUM(total_hits), 0) AS avg_latency,
                   MIN(min_latency) AS min_latency, MAX(max_latency) AS max_latency, time_bucket
            FROM ${from}
            GROUP BY service_name, endpoint, method, time_bucket
            ORDER BY time_bucket DESC
            LIMIT $${limitIndex} OFFSET $${offsetIndex}
        `, params);
        return result.rows;
    }

    async getTopEndpoints(clientId, limit = null, startTime = null, endTime = null, edges = []) {
        const { from, params } = this._source({ clientId, startTime, endTime, edges });
        const cap = limit == null ? '' : 'LIMIT $' + params.push(Math.min(Math.max(1, limit), MAX_LIMIT));
        const result = await this._query(`
            SELECT service_name, endpoint, method, SUM(total_hits) AS total_hits, SUM(error_hits) AS error_hits,
                   SUM(avg_latency * total_hits) / NULLIF(SUM(total_hits), 0) AS avg_latency
            FROM ${from}
            GROUP BY service_name, endpoint, method
            ORDER BY total_hits DESC
            ${cap}
        `, params);
        return result.rows;
    }

    async getOverallStats(clientId, startTime = null, endTime = null, edges = []) {
        const { from, params } = this._source({ clientId, startTime, endTime, edges });
        const result = await this._query(`
            SELECT SUM(total_hits) AS total_hits, SUM(error_hits) AS error_hits,
                   SUM(avg_latency * total_hits) / NULLIF(SUM(total_hits), 0) AS avg_latency,
                   COUNT(DISTINCT service_name) AS unique_services,
                   COUNT(DISTINCT endpoint) AS unique_endpoints
            FROM ${from}
        `, params);
        return result.rows[0] || {};
    }

    _query(sql, params = [], client = this.postgres) {
        const target = client || this.postgres;

        if (!target || typeof target.query !== 'function') {
            const err = new Error('Postgres client not configured on MetricsRepository');
            this.logger.error('DB query error: Postgres client not configured');
            throw err;
        }

        return target.query({ text: sql, values: params, statement_timeout: QUERY_TIMEOUT_MS })
    }
}