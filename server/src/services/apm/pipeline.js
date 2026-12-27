import postgres from '../../shared/config/postgres.js';
import config from '../../shared/config/index.js';
import logger from '../../shared/config/logger.js';
import { TraceStore } from './repository.js';

export const store = new TraceStore(postgres.getPool());
const queue = config.rabbitmq.queue + '.apm';

export async function declareTraceQueue(channel) {
    // RabbitMQ requires the same immutable overflow policy on every declaration.
    const options = { durable: true, maxLength: 10000, overflow: 'reject-publish' };
    await channel.assertQueue(queue + '.dlq', { durable: true, maxLength: 500, messageTtl: 3600000 });
    await channel.assertQueue(queue + '.retry', {
        ...options,
        messageTtl: 5000,
        deadLetterExchange: '',
        deadLetterRoutingKey: queue,
    });
    await channel.assertQueue(queue, options);
}

export function publish(channel, data, destination = queue) {
    return new Promise((resolve, reject) => {
        if (!channel) return reject(new Error('Trace queue unavailable'));
        const timeout = setTimeout(() => reject(new Error('Trace confirmation timeout')), 4000);
        try {
            channel.sendToQueue(destination, Buffer.from(JSON.stringify(data)), { persistent: true }, (err) => {
                clearTimeout(timeout);
                if (err) reject(err);
                else resolve();
            });
        } catch (err) {
            clearTimeout(timeout);
            reject(err);
        }
    });
}

export async function subscribe(channel) {
    await channel.consume(queue, async (msg) => {
        if (!msg) {
            await channel.close().catch(() => {});
            return;
        }
        let data;
        try {
            data = JSON.parse(msg.content.toString());
            await store.save(data);
            channel.ack(msg);
        } catch {
            // Never acknowledge a failed write until the broker confirms the transfer.
            try {
                if (!data) {
                    channel.nack(msg, false, false);
                    return;
                }
                data.attempt = (data.attempt || 0) + 1;
                const parked = data.attempt > 3;
                await publish(channel, data, queue + (parked ? '.dlq' : '.retry'));
                channel.ack(msg);
                if (parked) {
                    logger.warn('APM batch parked after retries');
                    await store.reject(data.tenant).catch(() => {});
                }
            } catch {
                await channel.close().catch(() => {});
            }
        }
    });
}
