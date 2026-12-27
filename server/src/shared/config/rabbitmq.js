import { declareTraceQueue } from '../../services/apm/pipeline.js';
import { declareQueues } from '../../services/processor/delivery.js';
import amqp from "amqplib"
import config from "./index.js"
import logger from "./logger.js"

class RabbitMQConnection {
    constructor() {
        this.connection = null;
        this.channel = null;
        this.connecting = null;
    }

    async connect() {
        if (this.channel) return this.channel;
        if (!this.connecting) {
            this.connecting = this.open().finally(() => { this.connecting = null; });
        }
        return this.connecting;
    }

    async open() {
        const connection = await amqp.connect(config.rabbitmq.url);
        const reset = () => {
            if (this.connection === connection) {
                this.channel = null;
                this.connection = null;
            }
        };
        connection.on('error', error => {
            reset();
            logger.error('RabbitMQ connection error', error);
        });
        connection.on('close', reset);
        try {
            const channel = await connection.createConfirmChannel();
            channel.on('error', err => logger.error('Delivery channel error', err));
            channel.on('close', () => {
                if (this.channel !== channel) return;
                reset();
                connection.close().catch(() => {});
            });
            await declareQueues(channel, config.rabbitmq.queue);
            await declareTraceQueue(channel);
            this.connection = connection;
            this.channel = channel;
            logger.info('RabbitMQ connected', { queue: config.rabbitmq.queue });
            return channel;
        } catch (error) {
            await connection.close().catch(() => {});
            throw error;
        }
    }

    getChannel() {
        return this.channel;
    }


    getStatus() {
        if (!this.connection || !this.channel) return "disconnected";
        if (this.connection.closing) return "closing";
        return "connected"
    }

    async close() {
        try {
            if (this.connection) {
                await this.connection.close();
                this.connection = null;
            }

            logger.info("RabbitMQ connection closed")
        } catch (error) {
            logger.error("Error in closing RabbitMQ connection:", error)
        }
    }
}

export default new RabbitMQConnection()