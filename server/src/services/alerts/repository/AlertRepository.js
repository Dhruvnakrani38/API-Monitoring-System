import { readFileSync } from 'node:fs';

const incidentMigration = readFileSync(new URL('../../../../scripts/migrations/001-active-incidents.sql', import.meta.url), 'utf8');

const outboxMigration = readFileSync(new URL('../../../../scripts/migrations/002-alert-outbox.sql', import.meta.url), 'utf8');

export class AlertRepository {
    constructor({ postgres, logger }) {
        this.postgres = postgres;
        this.logger = logger;
    }

    async ensureSchema() {
        await this.postgres.query(`
            SELECT pg_advisory_xact_lock(71622491);
            CREATE TABLE IF NOT EXISTS alert_rules (
                id BIGSERIAL PRIMARY KEY,
                client_id VARCHAR(24) NOT NULL,
                name VARCHAR(160) NOT NULL,
                metric VARCHAR(40) NOT NULL CHECK (metric IN ('error_rate', 'error_count', 'avg_latency', 'no_data')),
                operator VARCHAR(4) NOT NULL CHECK (operator IN ('>', '>=', '<', '<=')),
                threshold NUMERIC(14, 4) NOT NULL,
                window_minutes INTEGER NOT NULL DEFAULT 5 CHECK (window_minutes BETWEEN 1 AND 1440),
                service_name VARCHAR(255),
                endpoint VARCHAR(500),
                severity VARCHAR(16) NOT NULL DEFAULT 'warning' CHECK (severity IN ('info', 'warning', 'critical')),
                enabled BOOLEAN NOT NULL DEFAULT TRUE,
                created_by VARCHAR(64),
                created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
                updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
            );
            CREATE INDEX IF NOT EXISTS idx_alert_rules_client_enabled ON alert_rules(client_id, enabled);

            ALTER TABLE alert_rules ADD COLUMN IF NOT EXISTS slack_webhook_url TEXT;
            ALTER TABLE alert_rules ADD COLUMN IF NOT EXISTS discord_webhook_url TEXT;
            ALTER TABLE alert_rules ADD COLUMN IF NOT EXISTS webhook_url TEXT;

            CREATE TABLE IF NOT EXISTS alert_incidents (
                id BIGSERIAL PRIMARY KEY,
                rule_id BIGINT NOT NULL REFERENCES alert_rules(id) ON DELETE CASCADE,
                client_id VARCHAR(24) NOT NULL,
                status VARCHAR(16) NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'acknowledged', 'resolved')),
                value NUMERIC(14, 4),
                message TEXT NOT NULL,
                opened_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
                acknowledged_at TIMESTAMP,
                resolved_at TIMESTAMP,
                last_seen_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
            );
            CREATE INDEX IF NOT EXISTS idx_alert_incidents_client_status ON alert_incidents(client_id, status, last_seen_at DESC);
            DO $migration$
            BEGIN
                IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='alert_rules'::regclass
                    AND conname='alert_rules_metric_check' AND pg_get_constraintdef(oid) LIKE '%apm_regression%') THEN
                    ALTER TABLE alert_rules DROP CONSTRAINT IF EXISTS alert_rules_metric_check;
                    ALTER TABLE alert_rules ADD CONSTRAINT alert_rules_metric_check
                        CHECK (metric IN ('error_rate','error_count','avg_latency','no_data','apm_regression'));
                END IF;
            END $migration$;
            ${incidentMigration}
            ${outboxMigration}
        `);
    }

    async listRules(clientId = null) {
        const values = [];
        let query = 'SELECT * FROM alert_rules';
        if (clientId) {
            values.push(clientId);
            query += ' WHERE client_id = $1';
        }
        query += ' ORDER BY created_at DESC';
        return (await this.postgres.query({ text: query, values })).rows;
    }

    async listEnabledRules() {
        return (await this.postgres.query('SELECT * FROM alert_rules WHERE enabled = TRUE ORDER BY id')).rows;
    }

    async findOpenIncident(ruleId) {
        const result = await this.postgres.query({
            text: `SELECT * FROM alert_incidents WHERE rule_id = $1 AND status <> 'resolved' ORDER BY last_seen_at DESC LIMIT 1`,
            values: [ruleId],
        });
        return result.rows[0] || null;
    }

    async openIncident(rule, value, message) {
        const result = await this.postgres.query({
            text: `INSERT INTO alert_incidents (rule_id, client_id, value, message)
                  VALUES ($1, $2, $3, $4)
                  ON CONFLICT (rule_id) WHERE status <> 'resolved' DO NOTHING
                  RETURNING *`,
            values: [rule.id, rule.client_id, value, message],
        });
        return result.rows[0];
    }

    async touchIncident(id, value, message) {
        const result = await this.postgres.query({
            text: `UPDATE alert_incidents SET value = $2, message = $3, last_seen_at = CURRENT_TIMESTAMP
                  WHERE id = $1 AND status <> 'resolved' RETURNING *`,
            values: [id, value, message],
        });
        return result.rows[0];
    }

    async resolveIncident(id) {
        const result = await this.postgres.query({
            text: `UPDATE alert_incidents SET status = 'resolved', resolved_at = CURRENT_TIMESTAMP, last_seen_at = CURRENT_TIMESTAMP
                  WHERE id = $1 AND status <> 'resolved' RETURNING *`,
            values: [id],
        });
        return result.rows[0];
    }

    async claimNotifications() {
        // Keep trigger and recovery ordered independently for each destination.
        const result = await this.postgres.query(`
            WITH exhausted AS (
                UPDATE alert_outbox SET failed_at=now(), lease_until=NULL
                WHERE attempts>=6 AND lease_until<=now() AND failed_at IS NULL AND delivered_at IS NULL
            ), due AS (
                SELECT o.id FROM alert_outbox o
                WHERE o.delivered_at IS NULL AND o.failed_at IS NULL AND o.due_at <= now() AND o.attempts < 6
                  AND (o.lease_until IS NULL OR o.lease_until <= now())
                  AND NOT EXISTS (
                    SELECT 1 FROM alert_outbox prior WHERE prior.rule_id=o.rule_id AND prior.channel=o.channel
                    AND prior.id < o.id AND prior.delivered_at IS NULL AND prior.failed_at IS NULL
                  )
                ORDER BY o.due_at, o.id LIMIT 10 FOR UPDATE SKIP LOCKED
            )
            UPDATE alert_outbox o SET lease_until=now()+interval '30 seconds', attempts=attempts+1
            FROM due, alert_rules r WHERE due.id=o.id AND o.rule_id=r.id
            RETURNING o.*, row_to_json(r) AS rule`);
        return result.rows;
    }

    async finishNotification(job, success, status, permanent) {
        await this.postgres.query({
            text: `UPDATE alert_outbox SET last_status=$3, lease_until=NULL,
                delivered_at=CASE WHEN $4 THEN now() END,
                failed_at=CASE WHEN NOT $4 AND ($5 OR attempts>=6) THEN now() END,
                due_at=now() + interval '5 seconds' * power(2, LEAST(attempts-1,5))
                WHERE id=$1 AND attempts=$2 AND lease_until IS NOT NULL`,
            values: [job.id, job.attempts, status, success, permanent],
        });
    }

    async createRule(rule) {
        const result = await this.postgres.query({
            text: `INSERT INTO alert_rules
                (client_id, name, metric, operator, threshold, window_minutes, service_name, endpoint, severity, enabled, created_by, slack_webhook_url, discord_webhook_url, webhook_url)
                VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) RETURNING *`,
            values: [
                rule.clientId, rule.name, rule.metric, rule.operator, rule.threshold,
                rule.windowMinutes, rule.serviceName, rule.endpoint, rule.severity,
                rule.enabled, rule.createdBy, rule.slackWebhookUrl || null,
                rule.discordWebhookUrl || null, rule.webhookUrl || null
            ],
        });
        return result.rows[0];
    }

    async updateRule(id, clientId, changes) {
        const result = await this.postgres.query({
            text: `UPDATE alert_rules SET
                name = COALESCE($3, name), metric = COALESCE($4, metric), operator = COALESCE($5, operator),
                threshold = COALESCE($6, threshold), window_minutes = COALESCE($7, window_minutes),
                service_name = COALESCE($8, service_name), endpoint = COALESCE($9, endpoint),
                severity = COALESCE($10, severity), enabled = COALESCE($11, enabled),
                slack_webhook_url = CASE WHEN $15 THEN $12 ELSE slack_webhook_url END,
                discord_webhook_url = CASE WHEN $16 THEN $13 ELSE discord_webhook_url END,
                webhook_url = CASE WHEN $17 THEN $14 ELSE webhook_url END,
                updated_at = CURRENT_TIMESTAMP
                WHERE id = $1 AND client_id = $2 RETURNING *`,
            values: [
                id, clientId, changes.name, changes.metric, changes.operator,
                changes.threshold, changes.windowMinutes, changes.serviceName,
                changes.endpoint, changes.severity, changes.enabled,
                changes.slackWebhookUrl !== undefined ? changes.slackWebhookUrl : null,
                changes.discordWebhookUrl !== undefined ? changes.discordWebhookUrl : null,
                changes.webhookUrl ?? null,
                changes.slackWebhookUrl !== undefined, changes.discordWebhookUrl !== undefined,
                changes.webhookUrl !== undefined
            ],
        });
        return result.rows[0] || null;
    }

    async deleteRule(id, clientId) {
        const result = await this.postgres.query({
            text: 'DELETE FROM alert_rules WHERE id = $1 AND client_id = $2 RETURNING id',
            values: [id, clientId],
        });
        return Boolean(result.rows[0]);
    }

    async listIncidents(clientId = null, status = null) {
        const values = [];
        const conditions = [];
        if (clientId) {
            values.push(clientId);
            conditions.push(`i.client_id = $${values.length}`);
        }
        if (status) {
            values.push(status);
            conditions.push(`i.status = $${values.length}`);
        }
        const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
        return (await this.postgres.query({
            text: `SELECT i.*, r.name AS rule_name, r.metric, r.severity,
                     COALESCE((SELECT json_agg(json_build_object(
                        'channel', channel, 'transition', transition, 'attempts', attempts,
                        'statusCode', last_status, 'deliveredAt', delivered_at, 'failedAt', failed_at,
                        'state', CASE WHEN delivered_at IS NOT NULL THEN 'delivered'
                                      WHEN failed_at IS NOT NULL THEN 'failed' ELSE 'pending' END
                     ) ORDER BY id) FROM alert_outbox WHERE incident_id=i.id), '[]'::json) AS deliveries
                   FROM alert_incidents i JOIN alert_rules r ON r.id = i.rule_id
                   ${where} ORDER BY i.last_seen_at DESC LIMIT 200`,
            values,
        })).rows;
    }
}