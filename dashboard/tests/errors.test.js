import test from 'node:test';
import { createServer as createHttpServer } from 'node:http';
import { runInNewContext } from 'node:vm';
import { EventEmitter, once } from 'node:events';
import assert from 'node:assert/strict';
import { createServer } from 'vite';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

test('Error investigation dashboard', async t => {
    const server = await createServer({ server: { middlewareMode: true, hmr: { server: createHttpServer() }, watch: null }, optimizeDeps: { noDiscovery: true } });
    t.after(() => server.close());
    await t.test('Full Errors page loads list, group, request and assignment data together', async () => {
        const { ErrorsPage } = await server.ssrLoadModule('/src/pages/ErrorsPage.jsx');
        const client = new QueryClient();
        const prefix = ['errors', 'demo'];
        const filters = { range: '24h' };
        const sample = { eventId: 'id-1', correlationId: 'req-1', name: 'Error', message: 'Timed out' };
        const group = { groupId: 'group', latest: sample, status: 'open', occurrences: 1, affectedUsers: 1 };
        client.setQueryData([...prefix, 'list', filters, 1], { items: [group], members: [], canManage: true, groups: 1, occurrences: 1 });
        client.setQueryData([...prefix, 'detail', 'group', filters], { samples: [sample], frequency: [...Array(23).fill(0), 1],
            releases: [], bucketMs: 3600000, start: new Date().toISOString() });
        client.setQueryData([...prefix, 'requests', 'req-1'], [{ eventId: 'id-1', endpoint: '/orders' }]);
        const output = renderToStaticMarkup(createElement(QueryClientProvider, { client }, createElement(ErrorsPage,
            { currentUser: { clientId: 'demo', role: 'client_admin' } })));
        for (const item of ['Timed out','Apply filters','Assigned to','req-1','/orders']) assert.ok(output.includes(item), item);
        client.clear();
    });
    await t.test('Copied Express middleware forwards exceptions, release and request context', async () => {
        const { middlewareSnippet } = await server.ssrLoadModule('/src/components/LandingPage.jsx');
        const module = {};
        const res = Object.assign(new EventEmitter(), { statusCode: 500, locals: {}, setHeader() {} });
        const req = { method: 'GET', path: '/items', user: { id: 'shopper' }, get: () => 'demo-req' };
        const axios = { post: async (_url, data) => res.emit('sent', data) };
        runInNewContext(middlewareSnippet, { module, process: { env: {} }, require: key => key === 'axios' ? axios : {}, setImmediate });
        const monitor = module.exports;
        monitor({ apiKey: 'fixture', release: 'stable', version: '2.3' })(req, res, () => {});
        const failure = new TypeError('privateMarker');
        failure.publicMessage = 'Missing row';
        monitor.captureError(failure, req, res, err => assert.equal(err, failure));
        const received = once(res, 'sent');
        res.emit('finish');
        const [data] = await received;
        assert.deepEqual([data.release, data.version, data.userId, data.correlationId], ['stable','2.3','shopper','demo-req']);
        assert.equal(data.error.message, 'Missing row');
        assert.ok(data.error.stack.includes('errors.test.js'));
        assert.doesNotMatch(JSON.stringify(data), /privateMarker/);
    });
    const { ErrorSample, ErrorSummary, Frequency } = await server.ssrLoadModule('/src/components/ErrorDetails.jsx');
    const render = (component, props) => renderToStaticMarkup(createElement(component, props));
    const latest = { category: 'Database', database: 'PostgreSQL', reason: 'Timeout', code: '57014',
        version: '1.5', release: 'blue', name: 'DatabaseTimeoutError', message: '<script>bad()</script>',
        correlationId: 'req-009', frames: [{ function: 'getOrder', file: 'orders.js', line: 72, column: 9 }] };
    await t.test('Exception, frames, release context, linked request and escaped text', () => {
        const html = render(ErrorSample, { sample: latest, requests: [{ eventId: 'e', endpoint: '/payment', statusCode: 200 }] });
        for (const value of ['PostgreSQL','57014','Timeout','1.5','blue','req-009','getOrder','orders.js:72:9','/payment','&lt;script&gt;']) {
            assert.ok(html.includes(value), value);
        }
        assert.ok(!html.includes('<script>'));
        assert.match(render(ErrorSample, { sample: {} }), /No stack frames/);
    });
    await t.test('Admin controls, read-only viewers, counts and unknown identities', () => {
        const group = { latest, status: 'investigating', firstSeen: 0, lastSeen: 100, occurrences: 12, affectedUsers: 3, unidentified: 2 };
        const props = { group, members: [{ _id: '1', username: 'developer' }] };
        const view = render(ErrorSummary, props);
        for (const value of ['Investigating','First seen','Last seen','>12<','>3<','2 occurrences','developer']) assert.ok(view.includes(value));
        assert.equal(view.match(/disabled/g).length, 2);
        assert.doesNotMatch(render(ErrorSummary, { ...props, editable: true }), /disabled/);
    });
    await t.test('24 frequency buckets, peak count and release distribution', () => {
        const detail = { start: new Date().toISOString(), bucketMs: 3600000, frequency: [...Array(23).fill(0), 15],
            releases: [{ _id: latest, count: 15 }] };
        const html = render(Frequency, { detail });
        assert.equal(html.match(/<button/g).length, 24);
        assert.match(html, /15 errors/);
        assert.ok(html.includes('blue / 1.5'));
    });
});
