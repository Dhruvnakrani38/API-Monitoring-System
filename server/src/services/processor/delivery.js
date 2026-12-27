import { randomUUID } from 'node:crypto';

export async function declareQueues(channel, queue) {
    await channel.assertQueue(queue + '.dlq', { durable: true });
    await channel.assertQueue(queue, {
        durable: true,
        arguments: { 'x-dead-letter-exchange': '', 'x-dead-letter-routing-key': queue + '.dlq' },
    });
    // Expiry sends the persistent delivery back to the main queue without a worker timer.
    await channel.assertQueue(queue + '.retry', {
        durable: true,
        arguments: { 'x-dead-letter-exchange': '', 'x-dead-letter-routing-key': queue },
    });
}

// A confirm can also acknowledge an unroutable publish. Check mandatory returns first.
const pending = new WeakMap();
function confirmations(channel) {
    if (!pending.has(channel)) {
        const published = new Map();
        channel.on('return', msg => {
            const id = msg.properties.headers?.['x-transfer-id'];
            published.get(id)?.(new Error('RabbitMQ returned an unroutable delivery'));
        });
        pending.set(channel, published);
    }
    return pending.get(channel);
}

export async function transferDelivery(channel, queue, msg, { delay, retryCount, reason, error }) {
    const retry = delay != null;
    const destination = queue + (retry ? '.retry' : '.dlq');
    const id = randomUUID();
    const published = confirmations(channel);
    const options = {
        ...msg.properties,
        mandatory: true,
        persistent: true,
        expiration: retry ? String(delay) : undefined,
        headers: {
            ...msg.properties.headers,
            'x-transfer-id': id,
            'x-original-queue': queue,
            ...(retry ? {
                'x-retry-count': retryCount + 1, 'x-retry-timestamp': Date.now(), 'x-retry-delay': delay,
            } : {
                'x-dlq-reason': reason, 'x-dlq-error': error.message, 'x-dlq-timestamp': Date.now(),
            }),
        },
    };
    try {
        await new Promise((resolve, reject) => {
            published.set(id, reject);
            channel.sendToQueue(destination, msg.content, options, err => err ? reject(err) : resolve());
        });
    } catch (err) {
        // If the channel closed, RabbitMQ already owns the unacknowledged original.
        try { channel.nack(msg, false, true); } catch { /* closed delivery channel */ }
        throw err;
    } finally {
        published.delete(id);
    }
    channel.ack(msg);
}
