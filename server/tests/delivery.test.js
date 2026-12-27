import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import amqp from 'amqplib';
import { declareQueues, transferDelivery } from '../src/services/processor/delivery.js';

const msg = { content: Buffer.from('hit'), properties: { messageId: 'original', headers: {} } };

test('handoff waits for confirmation even under backpressure and requeues failed transfers', async () => {
    const channel = new EventEmitter();
    let confirm, options;
    const outcomes = [];
    channel.ack = () => outcomes.push('ack');
    channel.nack = (_, __, requeue) => outcomes.push(requeue ? 'requeue' : 'discard');
    channel.sendToQueue = (_, __, opts, cb) => { options = opts; confirm = cb; return false; };
    const retry = () => transferDelivery(channel, 'test', msg, { delay: 1000, retryCount: 1 });
    const ack = retry();
    assert.deepEqual(outcomes, []);
    assert.equal(options.persistent, true);
    assert.equal(options.expiration, '1000');
    confirm();
    await ack;
    const nack = retry();
    confirm(Error('nacked'));
    await assert.rejects(nack, /nacked/);
    const returned = retry();
    channel.emit('return', { properties: options });
    confirm();
    await assert.rejects(returned, /unroutable/);
    assert.deepEqual(outcomes, ['ack', 'requeue', 'requeue']);
});

test('RabbitMQ retains the retry after worker disconnect and confirms final dead-letter delivery',
    { skip: !process.env.PW_TEST_AMQP_URL }, async t => {
        const queue = 'test.' + randomUUID();
        const connect = () => amqp.connect(process.env.PW_TEST_AMQP_URL);
        const monitor = await connect();
        const inspector = await monitor.createChannel();
        t.after(async () => {
            try {
                for (const suffix of ['.retry', '.dlq', '']) await inspector.deleteQueue(queue + suffix);
            } finally { await monitor.close(); }
        });
        await declareQueues(inspector, queue);
        const worker = await connect();
        try {
            const ch = await worker.createConfirmChannel();
            ch.sendToQueue(queue, msg.content, { ...msg.properties, persistent: true });
            await ch.waitForConfirms();
            const original = await ch.get(queue);
            await transferDelivery(ch, queue, original, { delay: 800, retryCount: 0 });
            assert.equal((await inspector.checkQueue(queue + '.retry')).messageCount, 1);
        } finally { await worker.close(); }
        const next = await monitor.createConfirmChannel();
        let delivery;
        for (let i = 0; i < 50 && !delivery; i++) {
            await sleep(100);
            delivery = await next.get(queue);
        }
        assert.ok(delivery);
        assert.equal(delivery.properties.headers['x-retry-count'], 1);
        assert.equal(delivery.properties.messageId, 'original');
        await transferDelivery(next, queue, delivery, { reason: 'MAX_RETRIES_EXCEEDED', error: Error('failed') });
        assert.equal((await next.get(queue + '.dlq')).properties.headers['x-dlq-reason'], 'MAX_RETRIES_EXCEEDED');
        assert.equal(await next.get(queue), false);
    });
