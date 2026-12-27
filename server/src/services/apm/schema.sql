SELECT pg_advisory_xact_lock(71622494);
CREATE TABLE IF NOT EXISTS apm_limits (
    tenant text PRIMARY KEY,
    days integer NOT NULL DEFAULT 7 CHECK (days BETWEEN 1 AND 30),
    quota integer NOT NULL DEFAULT 100000 CHECK (quota BETWEEN 100 AND 5000000),
    slow integer NOT NULL DEFAULT 200 CHECK (slow BETWEEN 1 AND 60000),
    dropped bigint NOT NULL DEFAULT 0,
    rejected bigint NOT NULL DEFAULT 0,
    accepted bigint NOT NULL DEFAULT 0,
    duplicates bigint NOT NULL DEFAULT 0,
    delay_ms integer NOT NULL DEFAULT 0,
    last_delivery timestamptz
);
CREATE TABLE IF NOT EXISTS apm_spans (
    tenant text NOT NULL, trace_id text NOT NULL, span_id text NOT NULL,
    start_ms double precision NOT NULL, duration double precision NOT NULL,
    service text NOT NULL, kind text NOT NULL, failed boolean NOT NULL, payload jsonb NOT NULL,
    PRIMARY KEY (tenant, trace_id, span_id)
);
CREATE INDEX IF NOT EXISTS apm_time ON apm_spans (tenant, start_ms DESC);
CREATE INDEX IF NOT EXISTS apm_service ON apm_spans (tenant, service, start_ms DESC);
CREATE TABLE IF NOT EXISTS apm_runtime (
    tenant text NOT NULL, service text NOT NULL, sample_id text NOT NULL,
    start_ms double precision NOT NULL, payload jsonb NOT NULL,
    PRIMARY KEY (tenant, sample_id)
);
CREATE INDEX IF NOT EXISTS apm_runtime_time ON apm_runtime (tenant,start_ms DESC);
