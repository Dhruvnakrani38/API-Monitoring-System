import { capture, redact, endpointPath, serviceLabel } from '../../errors/diagnostics.js';
import logger from '../../../shared/config/logger.js';
import AppError from '../../../shared/utils/AppError.js';
import { v4 as uuidv4 } from 'uuid';

/**
 * Service class responsible for handling the business logic of ingesting API hit data. The IngestService class takes an EventProducer as a dependency, which is used to publish API hit events to RabbitMQ. The ingestApiHit method validates the incoming hit data, constructs an event object, and attempts to publish it using the EventProducer. If the circuit breaker rejects the request, it returns a response indicating that the service is temporarily unavailable. The validateHitData method ensures that all required fields are present and valid before processing the hit data.
 * @class IngestService
 * @constructor
 * @param {Object} dependencies - The dependencies required by the IngestService.
 * @param {EventProducer} dependencies.eventProducer - The event producer instance for publishing events to RabbitMQ.
 */
export class IngestService {
    constructor({ eventProducer }) {
        if (!eventProducer) throw new Error('IngestService requires eventProducer');
        this.eventProducer = eventProducer;
    };

    /**
     * Ingests an API hit by validating the hit data and publishing an event to RabbitMQ.
     * @param {Object} hitData - The API hit data to be ingested.
     * @returns {Promise<Object>} - The result of the ingestion, including the event ID and status.
     */
    async ingestApiHit(hitData) {
        try {
            const { statusCode, latencyMs } = this.validateHitData(hitData);

            const eventId = uuidv4();
            if (typeof hitData.serviceName !== 'string' || typeof hitData.endpoint !== 'string') {
                throw new AppError('Service and endpoint must be strings', 400);
            }
            const serviceName = serviceLabel(hitData.serviceName);
            const endpoint = endpointPath(hitData.endpoint);
            if (!serviceName || !endpoint) throw new AppError('Service and endpoint are required', 400);
            const context = capture({ ...hitData, serviceName, endpoint }, statusCode, eventId);
            const event = {
                eventId,
                ...context,
                timestamp: new Date(),
                serviceName,
                endpoint,
                method: hitData.method.toUpperCase(),
                statusCode,
                latencyMs,
                clientId: hitData.clientId,
                apiKeyId: hitData.apiKeyId,
                ip: hitData.ip || 'unknown',
                userAgent: redact(hitData.userAgent),
            }

            const published = await this.eventProducer.publishApiHit(event);

            if (!published) {
                // Circuit breaker rejected the request
                logger.warn('API hit rejected by circuit breaker', {
                    eventId: event.eventId,
                    endpoint: event.endpoint,
                    method: event.method,
                    clientId: event.clientId,
                });

                return {
                    eventId: event.eventId,
                    status: 'rejected',
                    reason: 'service_unavailable',
                    timestamp: event.timestamp,
                };
            }

            logger.debug('API hit ingested', {
                eventId: event.eventId,
                endpoint: event.endpoint,
                method: event.method,
                clientId: event.clientId,
            });

            return {
                eventId: event.eventId,
                correlationId: context.correlationId,
                status: 'queued',
                timestamp: event.timestamp,
            };
        } catch (error) {
            logger.error('Error ingesting API hit:', error);
            throw error;
        }
    }

    /**
     * Validates the API hit data to ensure all required fields are present and valid.
     * @param {Object} hitData - The API hit data to be validated.
     * @throws {AppError} - If any required fields are missing or invalid.
     */
    validateHitData(hitData) {
        const requiredFields = [
            'serviceName',
            'endpoint',
            'method',
            'statusCode',
            'latencyMs',
            'clientId',
        ];

        const missingFields = requiredFields.filter((field) => (
            hitData[field] === undefined || hitData[field] === null || hitData[field] === ''
        ));

        if (missingFields.length > 0) {
            throw new AppError(`Missing required fields: ${missingFields.join(",")}`, 400)
        };

        const validMethods = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS', 'HEAD'];

        if (typeof hitData.method !== 'string' || !validMethods.includes(hitData.method.toUpperCase())) {
            throw new AppError('Invalid HTTP method', 400)
        };

        // Keep decimal strings compatible, but reject partial parses and coercion of arrays or booleans.
        const numeric = value => {
            if (typeof value === 'number') return value;
            if (typeof value !== 'string' || !/^(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(value.trim())) return NaN;
            return Number(value);
        };
        const statusCode = numeric(hitData.statusCode);
        if (!Number.isInteger(statusCode) || statusCode < 100 || statusCode > 599) {
            throw new AppError('Expected an HTTP status code from 100 to 599', 400);
        }
        const latencyMs = numeric(hitData.latencyMs);
        if (!Number.isFinite(latencyMs) || latencyMs < 0) {
            throw new AppError('Expected a finite, nonnegative latency in milliseconds', 400);
        }
        return { statusCode, latencyMs };
    }
}
