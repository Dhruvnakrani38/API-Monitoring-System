import test from 'node:test';
import assert from 'node:assert/strict';
import { AnalyticsService } from '../src/services/analytics/services/analyticsService.js';
import { AnalyticsController } from '../src/services/analytics/controller/analyticsController.js';

test('dashboard analytics stays scoped to the authenticated client', async () => {
  const requestedClientIds = [];
  const response = {
    statusCode: null,
    body: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(body) {
      this.body = body;
      return this;
    },
  };
  const controller = new AnalyticsController({
    analyticsService: Object.assign(new AnalyticsService({}), {
      getOverallStats: async (clientId) => {
        requestedClientIds.push(clientId);
        return {};
      },
      getTopEndpoints: async (clientId) => {
        requestedClientIds.push(clientId);
        return [];
      },
      getTimeSeries: async (clientId) => {
        requestedClientIds.push(clientId);
        return [];
      },
    }),
    authService: {
      checkSuperAdminPermissions: async () => false,
      getProfile: async () => ({ permissions: { canViewAnalytics: true } }),
    },
    clientRepository: {
      findById: async (clientId) => ({ _id: clientId }),
    },
  });

  await controller.getDashboard({
    user: { userId: 'user-1', clientId: 'aaaaaaaaaaaaaaaaaaaaaaaa' },
    query: { clientId: 'bbbbbbbbbbbbbbbbbbbbbbbb' },
  }, response, (error) => {
    throw error;
  });

  assert.equal(response.statusCode, 200);
  assert.equal(response.body.success, true);
  assert.deepEqual(requestedClientIds, [
    'aaaaaaaaaaaaaaaaaaaaaaaa',
    'aaaaaaaaaaaaaaaaaaaaaaaa',
    'aaaaaaaaaaaaaaaaaaaaaaaa',
  ]);
});

test('default, end-only and custom ranges use exactly the same bounds for all three panels', async () => {
  for (const filters of [{}, { endTime: '2026-03-02T00:00:00Z' }, { startTime: 0, endTime: 1000 }]) {
    const windows = [];
    const service = new AnalyticsService({
      getOverallStats: async (_, start, end) => { windows.push([start, end]); return {}; },
      getTopEndpoints: async (_, limit, start, end) => { windows.push([start, end]); return []; },
      getMetrics: async ({ startTime, endTime }) => { windows.push([startTime, endTime]); return []; },
    });
    const { timeRange } = await service.getDashboard(null, filters);
    assert.deepEqual(windows, Array(3).fill([timeRange.start, timeRange.end]));
    assert.equal(timeRange.end - timeRange.start, filters.startTime === 0 ? 1000 : 86400000);
  }
});

test('invalid or reversed time ranges fail validation', () => {
  const validate = AnalyticsController.prototype.validateTimeRange;
  for (const values of [['nonsense', null], [300, 0], [null, '9999999999999999999999']]) {
    assert.throws(() => validate(...values), { statusCode: 400 });
  }
});
