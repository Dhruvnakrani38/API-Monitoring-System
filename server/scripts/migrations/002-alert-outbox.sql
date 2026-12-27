CREATE TABLE IF NOT EXISTS alert_outbox (
    id BIGSERIAL PRIMARY KEY,
    rule_id BIGINT NOT NULL REFERENCES alert_rules(id) ON DELETE CASCADE,
    incident_id BIGINT NOT NULL,
    transition TEXT NOT NULL CHECK (transition IN ('triggered','resolved')),
    channel TEXT NOT NULL CHECK (channel IN ('slack','discord','webhook')),
    incident JSONB NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    due_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    lease_until TIMESTAMPTZ,
    delivered_at TIMESTAMPTZ,
    failed_at TIMESTAMPTZ,
    last_status INTEGER,
    UNIQUE(incident_id, transition, channel)
);
CREATE INDEX IF NOT EXISTS alert_outbox_due ON alert_outbox(due_at, id)
    WHERE delivered_at IS NULL AND failed_at IS NULL;

CREATE INDEX IF NOT EXISTS alert_outbox_order ON alert_outbox(rule_id, channel, id)
    WHERE delivered_at IS NULL AND failed_at IS NULL;

-- The incident change and its delivery intents commit together. Keep URLs only on the rule.
CREATE OR REPLACE FUNCTION queue_alert_transition() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF NEW.superseded_by IS NOT NULL OR
       (TG_OP = 'UPDATE' AND (OLD.status = 'resolved' OR NEW.status <> 'resolved')) THEN
        RETURN NEW;
    END IF;
    INSERT INTO alert_outbox(rule_id, incident_id, transition, channel, incident)
    SELECT NEW.rule_id, NEW.id, CASE WHEN NEW.status='resolved' THEN 'resolved' ELSE 'triggered' END,
           destination.channel, to_jsonb(NEW)
    FROM alert_rules r CROSS JOIN LATERAL (VALUES
        ('slack',r.slack_webhook_url), ('discord',r.discord_webhook_url), ('webhook',r.webhook_url)
    ) destination(channel,url)
    WHERE r.id=NEW.rule_id AND NULLIF(destination.url,'') IS NOT NULL
    ON CONFLICT DO NOTHING;
    RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS alert_transition ON alert_incidents;
CREATE TRIGGER alert_transition AFTER INSERT OR UPDATE OF status ON alert_incidents
    FOR EACH ROW EXECUTE FUNCTION queue_alert_transition();
