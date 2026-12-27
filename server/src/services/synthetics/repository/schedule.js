// Reserve a bounded batch in one statement, then release DB locks before HTTP I/O.
// A crashed worker's lease expires after the configured request timeouts plus grace.
export async function claimDue(postgres, kind, limit) {
    const journey = kind === 'journey';
    const table = journey ? 'synthetic_journeys' : 'synthetic_checks';
    const timeout = journey
        ? '(SELECT SUM(timeout_ms) FROM synthetic_journey_steps WHERE journey_id = job.id)'
        : 'job.timeout_ms';
    const { rows } = await postgres.query({
        text: `WITH due AS (
            SELECT id FROM ${table}
            WHERE enabled AND (scheduled_until IS NULL OR scheduled_until <= CURRENT_TIMESTAMP)
              AND (last_run_at IS NULL OR last_run_at + interval_seconds * INTERVAL '1 second' <= CURRENT_TIMESTAMP)
              ${journey ? 'AND EXISTS (SELECT 1 FROM synthetic_journey_steps s WHERE s.journey_id = synthetic_journeys.id)' : ''}
            ORDER BY last_run_at NULLS FIRST, id LIMIT $1 FOR UPDATE SKIP LOCKED
        )
        UPDATE ${table} job
        SET scheduled_until = CURRENT_TIMESTAMP + INTERVAL '30 seconds' + ${timeout} * INTERVAL '1 millisecond'
        FROM due WHERE job.id = due.id RETURNING job.*, job.scheduled_until::text AS claim_until`,
        values: [limit],
    });
    return rows;
}
