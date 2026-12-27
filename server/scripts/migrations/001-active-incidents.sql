-- Preserve historical rows and their link to the surviving active incident.
ALTER TABLE alert_incidents ADD COLUMN IF NOT EXISTS superseded_by bigint;
WITH ranked AS (
    SELECT id, first_value(id) OVER (
        PARTITION BY rule_id ORDER BY (status = 'acknowledged') DESC, opened_at, id
    ) AS survivor
    FROM alert_incidents WHERE status <> 'resolved'
)
UPDATE alert_incidents a SET status = 'resolved', resolved_at = CURRENT_TIMESTAMP,
    superseded_by = r.survivor
FROM ranked r WHERE r.id = a.id AND r.id <> r.survivor;

CREATE UNIQUE INDEX IF NOT EXISTS one_active_incident_per_rule
    ON alert_incidents(rule_id) WHERE status <> 'resolved';
