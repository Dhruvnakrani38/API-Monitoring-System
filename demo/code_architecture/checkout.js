// Local fixture only. No writes to application tables or collections.
module.exports = function checkout(app, sdk) {
    const http = require('node:http');
    const pg = new (require('pg').Pool)({
        connectionString: process.env.DEMO_DATABASE_URL,
        max: 3,
        connectionTimeoutMillis: 3000,
    });
    const mongo = new (require('mongodb').MongoClient)(process.env.DEMO_MONGO_URL, {
        serverSelectionTimeoutMS: 3000,
    });
    const amqp = require('amqplib');
    sdk.trackPool(pg);
    let channel,
        busy = 0;
    async function connect() {
        const conn = await amqp.connect(process.env.DEMO_QUEUE_URL);
        conn.on('error', () => {});
        conn.on('close', () => {
            channel = null;
        });
        const ch = await conn.createChannel();
        ch.on('error', () => {});
        ch.on('close', () => {
            channel = null;
        });
        const queue = 'demo.checkout';
        await ch.assertQueue(queue, { exclusive: true, autoDelete: true });
        await ch.consume(queue, (msg) => {
            if (!msg) return;
            setTimeout(() => {
                try {
                    ch.ack(msg);
                } catch {
                    /* Broker will redeliver after connection loss. */
                }
            }, 15);
        });
        return ch;
    }
    const inventory = (correlationId) =>
        new Promise((resolve, reject) => {
            const req = http.get(
                'http://inventory:3002/api/demo/endpoint-1',
                {
                    headers: { 'x-correlation-id': correlationId },
                    signal: AbortSignal.timeout(3000),
                },
                (res) => {
                    res.on('end', () =>
                        res.statusCode === 200 ? resolve() : reject(new Error('Inventory unavailable'))
                    );
                    res.resume();
                }
            );
            req.on('error', reject);
        });
    app.get('/api/demo/checkout', async (req, res, next) => {
        if (busy >= 3) return res.sendStatus(429);
        busy++;
        try {
            req.user = { id: 'demo-shopper' };
            const id = res.getHeader('X-Correlation-ID');
            await sdk.retry('inventory.lookup', async (attempt) => {
                if (!attempt) throw new Error('Simulated retry');
                await inventory(id);
            });
            await Promise.all([
                mongo.db('pw_demo').collection('catalog').findOne({ sku: 'demo' }),
                pg.query('SELECT pg_sleep(0.23)'),
            ]);
            for (let i = 0; i < 5; i++) await pg.query('SELECT $1::integer', [i]);
            if (!channel)
                channel = connect().catch((err) => {
                    channel = null;
                    throw err;
                });
            (await channel).sendToQueue('demo.checkout', Buffer.from('demo'));
            if (req.query.fail === '1') {
                const err = new Error('Simulated checkout failure');
                err.name = 'CheckoutError';
                throw err;
            }
            res.json({ success: true, traceId: req.pulseTrace?.traceId });
        } catch (err) {
            next(err);
        } finally {
            busy--;
        }
    });
};
