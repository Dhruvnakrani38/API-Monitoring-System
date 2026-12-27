import test from 'node:test';
import assert from 'node:assert/strict';
import { IngestService } from '../src/services/ingest/services/ingestServices.js';

test('ingest validation accepts a measured zero-millisecond response', () => {
  const service = new IngestService({ eventProducer: { publishApiHit: async () => true } });

  assert.doesNotThrow(() => service.validateHitData({
    serviceName: 'demo-api',
    endpoint: '/api/demo/endpoint-1',
    method: 'GET',
    statusCode: 200,
    latencyMs: 0,
    clientId: 'client-1',
  }));
});
test('ingestion rejects numeric prefixes, invalid types and nonfinite latency before publishing', async () => {
  let event;
  const service = new IngestService({ eventProducer: { publishApiHit: async hit => { event = hit; return true; } } });
  const input = { serviceName: 'api', endpoint: '/test', method: 'GET', statusCode: '200', latencyMs: '0.5', clientId: 'client' };
  for (const statusCode of ['200abc', 200.5, 600, [200], true]) {
    assert.throws(() => service.validateHitData({ ...input, statusCode }), { statusCode: 400 });
  }
  for (const latencyMs of ['14ms', Infinity, '1e500', false, [], ' ', -1]) {
    assert.throws(() => service.validateHitData({ ...input, latencyMs }), { statusCode: 400 });
  }
  await service.ingestApiHit(input);
  assert.equal(event.statusCode, 200);
  assert.equal(event.latencyMs, 0.5);
});
