import { AlertService } from '../src/services/alerts/services/AlertService.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { alertDb, integration } from './alert-db.js';
import { NotificationDispatcher } from '../src/services/alerts/services/NotificationDispatcher.js';

test('outbox survives restart, orders transitions and retries only failed destinations', integration, async t => {
    const { postgres, repo, rule } = await alertDb(t);
    const attempts = [];
    const server = createServer((req, res) => {
        const first = !attempts.some(a => a.path === req.url);
        attempts.push({ path: req.url, key: req.headers['idempotency-key'] });
        res.writeHead(first && req.url === '/slack' ? 503 : 204);
        res.end();
    }).listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => server.close());
    const url = 'http://127.0.0.1:' + server.address().port;
    await postgres.query('UPDATE alert_rules SET slack_webhook_url=$1,discord_webhook_url=$2,webhook_url=$3',
        [url + '/slack', url + '/discord', url + '/generic']);
    const incident = await repo.openIncident(rule, 2, 'trigger');
    await repo.resolveIncident(incident.id);
    const poll = () => new NotificationDispatcher().drain(repo);
    await Promise.all([poll(), poll()]);
    assert.equal(attempts.length, 3);
    await poll();
    assert.equal(attempts.length, 5);
    await postgres.query('UPDATE alert_outbox SET due_at=now()');
    await poll();
    await poll();
    const slack = attempts.filter(a => a.path === '/slack');
    assert.equal(slack.length, 3);
    assert.ok(slack[0].key);
    assert.equal(slack[0].key, slack[1].key);
    assert.notEqual(slack[0].key, slack[2].key);
    assert.equal((await postgres.query('SELECT * FROM alert_outbox WHERE delivered_at IS NOT NULL')).rowCount, 6);
});

test('abandoned reservations expire and persistent failure becomes visible', integration, async t => {
    const { postgres, repo, rule } = await alertDb(t);
    await postgres.query("UPDATE alert_rules SET webhook_url='https://example.invalid'");
    await repo.openIncident(rule, 1, 'test');
    const [stale] = await repo.claimNotifications();
    const dispatcher = new NotificationDispatcher();
    dispatcher.sendWebhook = async () => ({ success: false, statusCode: 429 });
    for (let i = 0; i < 5; i++) {
        await postgres.query('UPDATE alert_outbox SET lease_until=now(),due_at=now()');
        await dispatcher.drain(repo);
    }
    await repo.finishNotification(stale, true, 200, false);
    assert.equal((await repo.claimNotifications()).length, 0);
    assert.equal((await postgres.query('SELECT * FROM alert_outbox WHERE failed_at IS NOT NULL AND attempts=6')).rowCount, 1);
});

test('delivery status is client scoped, URLs are private and revoked channels stop pending sends', integration, async t => {
    const { repo, rule } = await alertDb(t);
    const service = new AlertService({ repository: repo });
    const updated = await service.updateRule(rule.id, rule.client_id, { webhookUrl: 'https://example.invalid/privateMarker' });
    assert.equal(updated.webhook_url, true);
    assert.doesNotMatch(JSON.stringify(await service.listRules(rule.client_id)), /privateMarker/);
    await repo.openIncident(rule, 1, 'test');
    assert.deepEqual(await service.listIncidents('another'), []);
    const delivery = async () => (await service.listIncidents(rule.client_id))[0].deliveries[0];
    assert.equal((await delivery()).state, 'pending');
    await service.updateRule(rule.id, rule.client_id, { webhookUrl: null });
    const dispatcher = new NotificationDispatcher();
    dispatcher.sendWebhook = () => assert.fail('revoked');
    await dispatcher.drain(repo);
    assert.equal((await delivery()).state, 'failed');
    assert.equal((await delivery()).statusCode, 410);
});

test('a crash on the final attempt cannot lead to unlimited post-restart sends', integration, async t => {
    const { repo, postgres, rule } = await alertDb(t);
    await postgres.query("UPDATE alert_rules SET webhook_url='https://example.invalid'");
    await repo.openIncident(rule, 1, 'test');
    await postgres.query('UPDATE alert_outbox SET attempts=6,lease_until=now()');
    assert.deepEqual(await repo.claimNotifications(), []);
    assert.equal((await repo.listIncidents(rule.client_id))[0].deliveries[0].state, 'failed');
});
