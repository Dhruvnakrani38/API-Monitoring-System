import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const api = 'http://127.0.0.1:5000';
const demo = 'http://127.0.0.1:3002/api/demo/endpoint-1';
const inbox = 'http://127.0.0.1:5070';
const url = 'http://demo:3002/api/demo/endpoint-1';
const password = process.env.PW_LOCAL_PASSWORD;
const apiKey = process.env.PW_DEMO_KEY;
assert.ok(password && apiKey, 'Use node --env-file=.env.pwlocal scripts/verify-local.mjs');
const get = async target => {
    const res = await fetch(target, { redirect: 'error', signal: AbortSignal.timeout(6000) });
    assert.ok(res.ok, 'Local dependency unavailable');
    return res.json();
};
async function until(check) {
    for (let i=0; i<55; i++) {
        if (await check()) return;
        await sleep(1000);
    }
    throw new Error('Local verification timed out');
}
let token;
async function request(path, body, method = body ? 'POST' : 'GET') {
    const res = await fetch(api + '/api/' + path, { method, redirect: 'error', signal: AbortSignal.timeout(10000),
        headers: { 'Content-Type': 'application/json', ...(token && { Authorization: 'Bearer ' + token }),
            ...(path === 'hit' && { 'x-api-key': apiKey }) }, body: body && JSON.stringify(body) });
    assert.ok(res.ok, path + ' returned ' + res.status);
    return (await res.json()).data;
}
const ready = await get(api + '/ready');
assert.ok(ready.ready && ready.checks.rabbitMQ.consumers >= 2);
assert.match(await (await fetch('http://127.0.0.1:5173/')).text(), /id="root"/);
token = (await request('auth/login', { username: 'localadmin', password })).token;
assert.ok(token);
if (process.argv.includes('--apm')) {
    const id = 'checkout-' + randomUUID();
    const checkout = demo.replace('endpoint-1','checkout');
    const resp = await fetch(checkout + '?fail=1', {headers:{'x-request-id':id},signal:AbortSignal.timeout(15000)});
    assert.equal(resp.status,500);
    const traceId = resp.headers.get('x-trace-id');
    await resp.text();
    assert.match(traceId || '',/^[a-f0-9]{32}$/);
    console.log('Local trace http://127.0.0.1:5173/apm?trace=' + traceId);
    let trace;
    await until(async()=>{
        const result = await request('apm/traces?id='+traceId);
        if (result.items.length!==1) return false;
        trace=await request('apm/traces/'+traceId);
        return trace.spans.some(s=>s.service==='demo-inventory') &&
            trace.spans.some(s=>s.type==='consume') && trace.errors.length>0;
    });
    const {spans,errors}=trace;
    const byId = new Map(spans.map(s=>[s.spanId,s]));
    assert.equal(byId.size,spans.length);
    console.log('Recorded spans',spans.length,[...new Set(spans.map(s=>s.type))].join(', '));
    const root=spans.find(s=>!s.parentId);
    assert.equal(root.name,'/api/demo/checkout');
    assert.ok(root.failed);
    assert.ok(errors.some(e=>e.spanId===root.spanId && e.correlationId===id && e.diagnostic.name==='CheckoutError'));
    assert.ok(spans.every(s=>s.traceId===traceId && (!s.parentId || byId.has(s.parentId))));
    assert.equal(byId.get(spans.find(s=>s.service==='demo-inventory').parentId).type,'http');
    const consumer=spans.find(s=>s.type==='consume');
    assert.equal(byId.get(consumer.parentId).type,'publish');
    assert.ok(consumer.queueMs>=0);
    assert.ok(spans.some(s=>s.type==='mongo'));
    assert.ok(spans.some(s=>s.type==='postgres' && s.duration>=200));
    assert.ok(spans.some(s=>s.retry===1));
    assert.doesNotMatch(JSON.stringify(trace),/pg_sleep|demo-shopper|pw_demo|amqp:|mongodb:|postgres:/);
    const groups=await request('errors?correlationId='+id);
    assert.ok(groups.items.some(g=>g.latest.traceId===traceId));
    let view;
    await until(async()=>{
        view=await request('apm/overview?service=demo-api');
        return view.runtime.some(r=>r.latest.active!=null);
    });
    assert.ok(view.databases.some(d=>d.repeated>0));
    assert.ok(view.dependencies.some(d=>d.target==='demo-inventory'));
    assert.ok(view.releases.some(r=>r.release==='local-demo'));
    assert.ok(view.runtime.some(r=>r.latest.heap>0 && r.latest.cpu>=0));
    const ok=await fetch(checkout,{signal:AbortSignal.timeout(12000)});
    assert.equal(ok.status,200);
    const okId=(await ok.json()).traceId;
    assert.match(okId,/^[a-f0-9]{32}$/);
    await until(async()=>{
        const okResult=await request('apm/traces?id='+okId+'&status=ok');
        return okResult.items[0]?.failed_spans===1 && okResult.items[0]?.root.status===200;
    });
    console.log('Verified successful checkout with a handled retry.');
    console.log('Verified error links, parent spans, SQL, N+1, Mongo, retries, queue delay, service map, release and runtime.');
    process.exit(0);
}
if (process.argv.includes('--errors')) {
    const id = 'demo-' + randomUUID();
    const failure = demo.replace('endpoint-1', 'diagnostic-error');
    for (const target of [demo, failure, failure]) {
        const result = await fetch(target, { headers: { 'x-request-id': id }, redirect: 'error', signal: AbortSignal.timeout(6000) });
        assert.equal(result.status, target === demo ? 200 : 500);
        assert.equal(result.headers.get('x-correlation-id'), id);
        await result.text();
    }
    const filters = '?serviceName=demo-api&range=1h&category=Database&version=1.0.0&release=local-demo&correlationId=' + id;
    await until(async () => (await request('errors' + filters)).occurrences >= 2 &&
        (await request('errors/requests/' + id)).length >= 3);
    const list = await request('errors' + filters);
    assert.equal(list.groups, 1);
    const [group] = list.items;
    assert.equal(group.occurrences, 2);
    assert.equal(group.affectedUsers, 1);
    assert.ok(Date.parse(group.lastSeen) >= Date.parse(group.firstSeen));
    const detail = await request('errors/' + group.groupId + filters);
    assert.equal(detail.samples.length, 2);
    assert.equal(detail.frequency.length, 24);
    assert.equal(detail.frequency.reduce((total, n) => total + n, 0), 2);
    assert.equal(detail.releases[0].count, 2);
    for (const sample of detail.samples) {
        assert.equal(sample.name, 'DatabaseTimeoutError');
        assert.equal(sample.database, 'PostgreSQL');
        assert.equal(sample.reason, 'Timeout');
        assert.ok(sample.frames.some(frame => frame.file === 'server.js' && frame.line > 0));
        assert.equal(sample.correlationId, id);
    }
    const linked = await request('errors/requests/' + id);
    assert.deepEqual(linked.map(row => row.statusCode).sort(), [200, 500, 500]);
    assert.doesNotMatch(JSON.stringify([list, detail, linked]), /demo-shopper|userKey|apiKeyId/);
    console.log('Verified two simulated errors, one affected user, time buckets, release, stack and three linked requests.');
    console.log('http://127.0.0.1:5173/errors  Correlation ID ' + id);
    process.exit(0);
}
const checks = await request('synthetics');
if (!checks.some(c => c.name === 'Local demo availability')) {
    await request('synthetics', { name: 'Local demo availability', url, intervalSeconds: 60 });
}
const journeys = await request('journeys');
const journey = journeys.find(j => j.name === 'Local demo journey') || await request('journeys', {
    name: 'Local demo journey', steps: [{ name: 'First', url }, { name: 'Second', url: url.replace('endpoint-1','endpoint-2') }]
});
assert.equal((await request('journeys/' + journey.id + '/run', {})).success, true);
assert.ok((await get(demo)).success);
await until(async () => (await request('analytics/dashboard')).stats.totalHits > 0);
console.log('Dashboard, two consumers, login, real demo ingestion, check and journey verified');
if (process.argv.includes('--gate')) {
    const revision = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    execFileSync(process.execPath, [fileURLToPath(new URL('pulsewatch-ci.js', import.meta.url))], {
        env: { ...process.env, PW_EXPECTED_REVISION: revision, PULSEWATCH_TOKEN: token, PULSEWATCH_URL: api,
            PULSEWATCH_CLIENT_ID: '' }, stdio: 'inherit'
    });
    process.exit(0);
}
if (process.argv.includes('--smoke')) process.exit(0);
const serviceName = 'local-probe-' + randomUUID();
const rule = await request('alerts/rules', {
    name: serviceName, serviceName, metric: 'no_data', operator: '>', threshold: 0, windowMinutes: 5,
    slackWebhookUrl: 'http://inbox:5070/slack', discordWebhookUrl: 'http://inbox:5070/discord',
    webhookUrl: 'http://inbox:5070/webhook'
});
async function receipts(transition) {
    const incidents = (await request('alerts/incidents')).filter(r => r.rule_id === rule.id);
    assert.ok(incidents.length <= 1, 'Duplicate incident');
    const delivered = incidents[0]?.deliveries.filter(d => d.transition === transition && d.state === 'delivered');
    if (delivered?.length !== 3) return false;
    const events = await get(inbox);
    for (const channel of ['slack','discord','webhook']) {
        assert.equal(events.filter(e => e.time >= since && e.event === transition && e.channel === channel).length, 1);
    }
    return true;
}
const since = Date.now() - 1000;
try {
    await until(() => receipts('triggered'));
    console.log('One incident, Slack, Discord and webhook triggers received locally');
    await request('hit', { serviceName, endpoint: '/recovery', method: 'GET', latencyMs: 15, statusCode: 200 });
    await until(() => receipts('resolved'));
    console.log('All three recovery receipts confirmed');
} finally {
    await request('alerts/rules/' + rule.id, undefined, 'DELETE');
}
