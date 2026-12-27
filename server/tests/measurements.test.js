import test from 'node:test';
import assert from 'node:assert/strict';
import { ApiHitRepository } from '../src/services/processor/repository/ApiHitRepository.js';
import { AnalyticsService } from '../src/services/analytics/services/analyticsService.js';

function service(samples, total = 10) {
    const repo = new ApiHitRepository({ logger: { error() {} }, model: { aggregate: async () => [], find: () => ({
        lean: async () => { if (!samples) throw Error('Offline'); return samples; },
    }) } });
    repo.getEndpointDetails = async () => ({ summary: { totalRequests: total }, statusBreakdown: [] });
    return new AnalyticsService({ getOverallStats: async () => ({
        total_hits: total, error_hits: total / 5, avg_latency: 20,
    }) }, repo);
}

for (const [status, samples, count] of [['no_data', [], 0], ['unavailable', null, 10]]) {
    test(status + ' never yields compliance or synthetic percentiles', async () => {
        const api = service(samples, count);
        const stats = await api.getOverallStats();
        assert.equal(stats.errorRate, count ? 20 : null);
        for (const row of [stats, (await api.getEndpointDetails()).summary]) {
            assert.equal(row.sla.status, status);
            assert.equal(row.sla.uptimePercentage, null);
            assert.equal(row.sla.isLatencyCompliant, null);
            assert.equal(row.sla.isUptimeCompliant, null);
            assert.equal(row.percentiles, null);
        }
    });
}

test('real zero latency is measured and slow successful requests can breach latency', async () => {
    const stats = await service([{ statusCode: 200, latencyMs: 0 }]).getOverallStats();
    assert.equal(stats.sla.status, 'compliant');
    assert.equal(stats.percentiles.p99, 0);
    const slow = await service([{ statusCode: 200, latencyMs: 700 }]).getOverallStats();
    assert.equal(slow.sla.isUptimeCompliant, true);
    assert.equal(slow.sla.status, 'breached');
});

test('a retained subset cannot establish compliance beyond raw history', async () => {
    const stats = await service([{ statusCode: 200, latencyMs: 5 }]).getOverallStats(null, { startTime: 0 });
    assert.equal(stats.sla.status, 'outside_retention');
    assert.equal(stats.sla.isUptimeCompliant, null);
});
