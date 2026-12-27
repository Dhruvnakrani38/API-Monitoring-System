import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'vite';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

test('dashboard hides unmeasured badges and retains real summary counts', async t => {
    const server = await createServer({ server: { middlewareMode: true, hmr: false, watch: null }, optimizeDeps: { noDiscovery: true } });
    t.after(() => server.close());
    const { default: StatsGrid } = await server.ssrLoadModule('/src/components/StatsGrid.jsx');
    const render = stats => renderToStaticMarkup(createElement(StatsGrid, { stats }));
    assert.match(render(null), /statistics are unavailable/);
    assert.match(render({ totalHits: 0 }), /No requests/);
    const summary = { totalHits: 10, avgLatency: 20, errorRate: 20, errorHits: 2, successHits: 8 };
    for (const status of ['no_data', 'unavailable']) {
        const html = render({ ...summary, sla: { status } });
        assert.match(html, /2 errors/);
        assert.doesNotMatch(html, /Meeting|Compliant|100.00%|P95 Tail/);
    }
    const html = render({ ...summary, percentiles: { p50: 0, p90: 0, p95: 0, p99: 0 },
        sla: { status: 'compliant', uptimePercentage: 100, latencyCompliancePercentage: 100,
            isUptimeCompliant: true, isLatencyCompliant: true } });
    assert.match(html, /Meeting SLA/);
    assert.match(html, /0.0 ms/);
});
