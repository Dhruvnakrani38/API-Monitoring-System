import test from 'node:test';
import assert from 'node:assert/strict';
import { alertDb, integration } from './alert-db.js';
import { AlertEvaluator } from '../src/services/alerts/services/AlertEvaluator.js';

test('two simultaneous reads produce one incident and one notice per transition', integration, async t => {
    const { repo, postgres, rule } = await alertDb(t);
    await postgres.query("UPDATE alert_rules SET webhook_url='https://example.invalid'");
    async function race(errors) {
        const find = repo.findOpenIncident.bind(repo);
        let release, readers = 0;
        const barrier = new Promise(resolve => { release = resolve; });
        const scoped = Object.create(repo);
        scoped.findOpenIncident = async id => {
            const existing = await find(id);
            if (++readers === 2) release();
            await barrier;
            return existing;
        };
        await Promise.all([1, 2].map(() => new AlertEvaluator({
            alertRepository: scoped,
            apiHitRepository: { getAlertWindowMetric: () => ({ total_hits: 1, error_hits: errors }) },
        }).evaluateRule(rule)));
    }
    await race(1);
    await postgres.query("UPDATE alert_incidents SET status='acknowledged'");
    await race(1);
    assert.equal((await postgres.query('SELECT * FROM alert_incidents')).rowCount, 1);
    await race(0);
    await race(1);
    const notices = (await postgres.query('SELECT transition FROM alert_outbox ORDER BY id')).rows;
    assert.deepEqual(notices.map(n => n.transition), ['triggered', 'resolved', 'triggered']);
    assert.equal((await postgres.query('SELECT * FROM alert_incidents')).rowCount, 2);
});

test('migration preserves acknowledged incident and retains superseded history', integration, async t => {
    const { repo, postgres, rule } = await alertDb(t);
    await postgres.query('DROP INDEX one_active_incident_per_rule');
    await postgres.query("INSERT INTO alert_incidents(rule_id, client_id, message, status) VALUES ($1,'tenant','one','open'),($1,'tenant','two','acknowledged')", [rule.id]);
    await repo.ensureSchema();
    await repo.ensureSchema();
    const active = await repo.findOpenIncident(rule.id);
    assert.equal(active.status, 'acknowledged');
    assert.equal((await postgres.query("SELECT superseded_by FROM alert_incidents WHERE status='resolved'")).rows[0].superseded_by, active.id);
});
