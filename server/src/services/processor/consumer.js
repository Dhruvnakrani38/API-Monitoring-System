import { store as traceStore, subscribe as subscribeTraces } from '../apm/pipeline.js';
import { pathToFileURL } from 'node:url';
import { createServer } from 'node:http';
import { readiness } from './readiness.js';
import { startScheduler } from '../synthetics/scheduler.js';
import { transferDelivery } from './delivery.js';
import { z } from 'zod';
import rabbitmq from '../../shared/config/rabbitmq.js';
import mongodb from '../../shared/config/mongodb.js';
import postgres from '../../shared/config/postgres.js';
import config from '../../shared/config/index.js';
import logger from '../../shared/config/logger.js';
import processorContainer from './Dependencies/dependencies.js';
import { EVENT_TYPES } from '../../shared/events/eventContracts.js';
import { RetryStrategy, isRetryable } from '../../shared/events/producer/RetryStrategy.js';
import { CircuitBreaker } from '../../shared/events/producer/CircuitBreaker.js';
import alertsContainer from '../alerts/Dependencies/dependencies.js';
import syntheticsContainer from '../synthetics/Dependencies/dependencies.js';

/**
 * 📦 Zod Schema Validation for Incoming Queue Messages
 * Kaam: Queue se aane wale API hit messages ka format validate karta hai.
 */
const messageSchema = z.object({
    type: z.enum([EVENT_TYPES.API_HIT]),
    data: z.record(z.string(), z.unknown()),
    messageId: z.string().optional(),
    timestamp: z.union([z.string(), z.number()]).optional(),
});

/**
 * ⚙️ EventConsumer Worker Class
 * Kaam: Background worker process jo RabbitMQ Queue se continuously API hits (events) read karta hai aur MongoDB/Postgres me bulk insert & process karta hai.
 * Usage: Background process `npm run processor` dwara execute hota hai. Server main process ko load-free rakhta hai.
 */
class EventConsumer {
    constructor({ processorService, rabbitmq, mongodb, postgres, config, logger, retryStrategy, circuitBreaker, alertEvaluator }) {
        this._processorService = processorService;
        this._rabbitmq = rabbitmq;
        this._mongodb = mongodb;
        this._postgres = postgres;
        this._config = config;
        this._logger = logger;
        this._retryStrategy = retryStrategy;
        this._circuitBreaker = circuitBreaker;
        this._alertEvaluator = alertEvaluator;
        this._recoveryTimer = null;
        this._alertTimer = null;
        this._stopScheduler = null;

        this.isRunning = false;
        this.health = { subscribed: false, heartbeat: null, lastEvaluation: null, lastNotificationPoll: null, lastDeliveryLagMs: null };
        this.channel = null;
        this._stats = { processed: 0, failed: 0, retried: 0, dlqRouted: 0, lastProcessedAt: null };
        this._poisonMessages = new Map(); // Message failure counter for Dead-Letter Queue routing
    }

    /**
     * 🚀 Consumer Start Worker Loop
     * Kaam: Database connect karta hai, RabbitMQ queue subscribe karta hai aur messages process karna start karta hai.
     */
    async start() {
        try {
            await this._connectDatabases();
            await processorContainer.repositories.metricsRepository.ensureSchema();
            await traceStore.init();
            const purge = () => traceStore.purge().catch(() => this._logger.warn('APM retention sweep failed'));
            await purge();
            this._traceTimer = setInterval(purge, 600000);
            this._traceTimer.unref();
            this.channel = await this._rabbitmq.connect();
            const prefetch = this._config.consumer?.prefetch || 10;
            this.channel.prefetch(prefetch); // Concurrent message prefetch limit

            this.channel.on('error', (err) => {
                this._logger.error('Consumer channel error:', err);
                this._circuitBreaker.onFailure();
            });

            this.channel.on('close', () => {
                this.health.subscribed = false;
                this._logger.warn('Consumer channel closed unexpectedly');
                if (this.isRunning) this._reconnect();
            });

            this._logger.info(`Started consuming from queue: ${this._config.rabbitmq.queue}`);
            this.isRunning = true;
            await alertsContainer.repositories.alertRepository.ensureSchema();
            this._stopNotifications = alertsContainer.services.notificationDispatcher.start(
                alertsContainer.repositories.alertRepository, this._logger,
                () => { this.health.lastNotificationPoll = Date.now(); });
            let evaluating = false;
            const evaluate = async () => {
                if (evaluating) return;
                evaluating = true;
                try {
                    if (await this._alertEvaluator.evaluateAll()) this.health.lastEvaluation = Date.now();
                } catch (error) {
                    this._logger.error('Alert evaluation failed', error);
                } finally {
                    evaluating = false;
                }
            };
            await evaluate();
            this._alertTimer = setInterval(evaluate, 30_000);
            await syntheticsContainer.repositories.syntheticRepository.ensureSchema();
            await syntheticsContainer.repositories.journeyRepository.ensureSchema();
            this._stopScheduler = startScheduler(syntheticsContainer.services, this._logger);

            let recovering = false;
            const recover = async () => {
                if (recovering) return;
                recovering = true;
                try {
                    await this._processorService.reconcilePending();
                    this.health.heartbeat = Date.now();
                } catch (error) {
                    this._logger.error('Metrics recovery failed:', error);
                } finally {
                    recovering = false;
                }
            };
            this._recoveryTimer = setInterval(recover, 10_000);
            void recover();

            await this._subscribe(this.channel);
            this._logger.info('Event consumer is running');
        } catch (error) {
            this._logger.error('Failed to start consumer:', error);
            await this._cleanup();
            throw error;
        }
    }

    async _cleanup() {
        try {
            this.isRunning = false;
            this.health.subscribed = false;
            clearInterval(this._traceTimer);
            clearInterval(this._recoveryTimer);
            if (this._alertTimer) {
                clearInterval(this._alertTimer);
                this._alertTimer = null;
            }
            this._stopNotifications?.();
            this._stopScheduler?.();
            this._stopScheduler = null;
            if (this.channel) {
                await this.channel.close();
                this.channel = null
            }
        } catch (error) {
            this._logger.error('Error during cleanup:', error);

        }
    }

    async _connectDatabases() {
        const maxRetries = 5;
        let retries = 0;

        while (retries < maxRetries) {
            try {
                this._logger.info('Connecting to databases...');
                await Promise.all([
                    this._mongodb.connect(),
                    this._postgres.testConnection()
                ]);

                this._logger.info('Database connections established');
                return;

            } catch (error) {
                retries++;
                this._logger.error(`Database connection attempt ${retries} failed:`, error);
                if (retries >= maxRetries) {
                    throw new Error(`Failed to connect to databases after ${maxRetries} attempts`);
                }
                await new Promise(resolve => setTimeout(resolve, 5000 * retries));
            }
        }
    };

    async _reconnect() {
        try {
            await new Promise(resolve => setTimeout(resolve, 5000));
            if (!this.isRunning) return;
            this.channel = await this._rabbitmq.connect()
            const prefetch = this._config.consumer?.prefetch || 10;
            this.channel.prefetch(prefetch);

            this.channel.on('error', (err) => {
                this._logger.error('Consumer channel error:', err);
                this._circuitBreaker.onFailure();
            });

            this.channel.on('close', () => {
                this.health.subscribed = false;
                this._logger.warn('Consumer channel closed unexpectedly');
                if (this.isRunning) this._reconnect();
            });

            await this._subscribe(this.channel);
        } catch (error) {
            this._logger.error('Failed to reconnect:', error);
            if (this.isRunning) {
                setTimeout(() => this._reconnect(), 10000);
            }
        }
    }

    async _subscribe(channel) {
        await subscribeTraces(channel);
        // Delivery tags belong to the original channel, including after a reconnect.
        await channel.consume(this._config.rabbitmq.queue, msg => {
            if (!msg) {
                this.health.subscribed = false;
                void channel.close().catch(() => {});
                return;
            }
            if (msg.properties.timestamp) this.health.lastDeliveryLagMs = Math.max(0, Date.now() - 1000 * msg.properties.timestamp);
            this._handleMessage(msg, channel).catch(error =>
                this._logger.error('Delivery channel failed:', error));
        }, { noAck: false, consumerTag: `consumer-${Date.now()}` });
        this.health.subscribed = true;
    }

    async _handleMessage(msg, channel) {
        if (!this._circuitBreaker.allowRequest()) {
            this._logger.warn('Circuit breaker open, requeuing message');
            channel.nack(msg, false, true);
            return;
        }

        let messageData = null;

        try {
            messageData = this._parseMessage(msg);

            await this._processMessage(messageData);

        } catch (error) {
            return this._handleProcessingError(error, msg, messageData, channel);
        }

        channel.ack(msg);
        this._circuitBreaker.onSuccess();
        this._stats.processed++;
        this._stats.lastProcessedAt = new Date();
        this._poisonMessages.delete(messageData.type);
    }

    _parseMessage(msg) {
        try {
            const content = msg.content.toString();
            const messageData = JSON.parse(content);

            const parsed = messageSchema.safeParse(messageData);
            if (!parsed.success) {
                throw new Error(`Schema validation failed: ${parsed.error.issues.map(i => i.message).join(', ')}`);
            }

            return {
                ...parsed.data,
                messageId: msg.properties.messageId || messageData.messageId || "unknown",
                retryCount: parseInt(msg.properties.headers?.['x-retry-count'] || 0)
            }
        } catch (error) {
            throw new Error(`Message parsing failed: ${error.message}`);
        }
    };

    async _processMessage(messageData) {
        switch (messageData.type) {
            case EVENT_TYPES.API_HIT:
                await this._processorService.processEvent(messageData.data)
                break;

            default:
                throw new Error(`Unknown event type: ${messageData.type}`);
        }
    };

    async _handleProcessingError(error, msg, messageData, channel) {
        const retryCount = messageData?.retryCount || 0;
        this._circuitBreaker.onFailure();
        this._stats.failed++;

        const eventType = messageData?.type || 'unknown';
        const poisonCount = (this._poisonMessages.get(eventType) || 0) + 1;
        this._poisonMessages.set(eventType, poisonCount);
        if (poisonCount >= 10) {
            this._logger.error('Poison message pattern detected', { eventType, consecutiveFailures: poisonCount });
        };

        const retry = isRetryable(error) && this._retryStrategy.shouldRetry(retryCount);
        const options = retry
            ? { retryCount, delay: this._retryStrategy.delay(retryCount) }
            : { reason: retryCount >= this._retryStrategy.maxRetries ? 'MAX_RETRIES_EXCEEDED' : 'NON_RETRYABLE' };
        await transferDelivery(channel, this._config.rabbitmq.queue, msg, options);
        if (retry) this._stats.retried++;
        else this._stats.dlqRouted++;
    }

    async stop() {
        try {
            await this._cleanup();

            await Promise.all([
                this._rabbitmq.close(),
                this._mongodb.disconnect(),
                this._postgres.close()
            ]);
        } catch (error) {
            this._logger.error('Error stopping consumer:', error);
            throw error;
        }
    }
}

const retryStrategy = new RetryStrategy({
    maxRetries: config.rabbitmq.retryAttempts,
    baseDelayMs: config.rabbitmq.retryDelay,
    maxDelayMs: 30_000,
    jitterFactor: 0.3,
});

const circuitBreaker = new CircuitBreaker({
    failureThreshold: 5,
    cooldownMs: 30_000,
    halfOpenMaxAttempts: 3,
    logger,
});

const consumer = new EventConsumer({
    processorService: processorContainer.services.processorService,
    rabbitmq,
    mongodb,
    postgres,
    config,
    logger,
    retryStrategy,
    circuitBreaker,
    alertEvaluator: alertsContainer.services.alertEvaluator,
});

export const checkReadiness = readiness({ mongodb, postgres, rabbitmq,
    queue: config.rabbitmq.queue, worker: () => consumer.health });

const standalone = process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url;

async function startConsumerWithRetry() {
    const startupRetry = new RetryStrategy({ maxRetries: 5, baseDelayMs: 5000, maxDelayMs: 30_000 });
    let attempt = 0;

    while (startupRetry.shouldRetry(attempt) || attempt === 0) {
        try {
            logger.info(`Starting consumer (attempt ${attempt + 1})`);
            await consumer.start();
            logger.info('Consumer started successfully');
            return;
        } catch (error) {
            attempt++;
            logger.error(`Consumer start attempt ${attempt} failed:`, error);

            if (!startupRetry.shouldRetry(attempt)) {
                logger.error('Max retries reached for consumer startup');
                // A permanently unsubscribed process cannot recover without a restart.
                process.exit(1);
            }

            await startupRetry.wait(attempt - 1);
        }
    }
}

if (standalone) {
    const shutdown = async () => {
        await consumer.stop();
        process.exit(0);
    };
    process.once('SIGINT', shutdown);
    process.once('SIGTERM', shutdown);
    process.on('uncaughtException', error => {
        logger.error('Worker crashed', error);
        process.exit(1);
    });
    createServer(async (_req, res) => {
        const report = await checkReadiness();
        res.writeHead(report.ready ? 200 : 503, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(report));
    }).listen(Number(process.env.PW_WORKER_HEALTH_PORT || 5001), '127.0.0.1');
    startConsumerWithRetry();
}

export { startConsumerWithRetry };
export default consumer;