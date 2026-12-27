import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer as http } from 'node:http';
import { createServer } from 'vite';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

test('6,7,12,21,38: waterfall overlaps, errors, slow spans and bounded sanitized export', async (t) => {
    const server = await createServer({
        server: { middlewareMode: true, hmr: { server: http() }, watch: null },
        optimizeDeps: { noDiscovery: true },
    });
    t.after(() => server.close());
    await t.test('All APM panels render with measurements and viewer restrictions', async () => {
        const { Insights, Telemetry, tabs } = await server.ssrLoadModule('/src/components/ApmInsights.jsx');
        const { ApmPage } = await server.ssrLoadModule('/src/pages/ApmPage.jsx');
        const client = new QueryClient();
        const common = { service: 'cart', calls: 6, requests: 3, failures: 1, p95: 110, mean: 80, retries: 1 };
        const latest = {
            instance: 'demo-1',
            service: 'cart',
            heap: 1e7,
            rss: 5e7,
            requests: 9,
            intervalMs: 30000,
        };
        const view = {
            services: [common],
            runtime: [{ latest, samples: [latest], growth: true }],
            history: [],
            now: Date.now(),
            start: Date.now() - 3600000,
            dependencies: ['consume', 'http'].map((kind) => ({ ...common, kind, target: 'inventory' })),
            databases: [{ ...common, operation: 'SELECT' }],
            releases: [common, { ...common, p95: 100 }],
        };
        const policy = { days: 7, quota: 1000, slow: 80 };
        const render = (Component, props) =>
            renderToStaticMarkup(createElement(QueryClientProvider, { client }, createElement(Component, props)));
        for (const tab of tabs.filter((name) => !['Traces', 'Telemetry'].includes(name))) {
            const html = render(Insights, { tab, view, policy });
            assert.match(html, /cart/);
            if (tab === 'Releases') assert.match(html, /10.0%/);
            if (tab === 'Runtime') assert.match(html, /Possible memory leak/);
        }
        assert.doesNotMatch(render(Telemetry, { view, policy, canManage: false }), /Save settings/);
        assert.match(render(Telemetry, { view, policy, canManage: true }), /Save settings/);
        const page = render(ApmPage, { currentUser: { role: 'client_admin', clientId: 'customer' } });
        for (const tab of tabs) assert.ok(page.includes(tab), tab);
        client.clear();
    });
    const { TraceWaterfall, analyze, exportTrace } = await server.ssrLoadModule(
        '/src/components/TraceWaterfall.jsx'
    );
    const root = { start: 0, duration: 500, spanId: 'root', type: 'server', name: '/checkout', traceId: 'abc' };
    const db = {
        duration: 300,
        start: 100,
        type: 'postgres',
        name: 'SELECT',
        parentId: 'root',
        fingerprint: 'test',
    };
    const spans = [
        root,
        ...Array.from({ length: 5 }, (_, i) => ({ ...db, start: 100 + i * 10, spanId: 'item' + i })),
    ];
    const trace = {
        spans,
        errors: [{ diagnostic: { groupId: 'g', name: 'Timeout' }, correlationId: 'xyz', spanId: 'item0' }],
    };
    const result = analyze(spans, 200);
    assert.equal(result.rows[0].self, 160);
    assert.equal(result.hot.name, 'SELECT');
    assert.equal(result.hot.repeated, 5);
    const html = renderToStaticMarkup(createElement(TraceWaterfall, { trace }));
    for (const text of [
        'Slow',
        'Possible N+1',
        'Largest self time',
        'Export JSON',
        'View Timeout',
        '/errors?',
        'width:60%',
    ])
        assert.ok(html.includes(text), text);
    let download;
    global.document = {
        createElement: () => ({
            click() {
                download = fetch(this.href).then((r) => r.json());
            },
        }),
    };
    try {
        exportTrace(trace);
        const exported = await download;
        assert.deepEqual(exported.spans, spans);
        assert.equal(exported.errors, undefined);
    } finally {
        delete global.document;
    }
});
