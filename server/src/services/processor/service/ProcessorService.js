import logger from '../../../shared/config/logger.js';

export class ProcessorService {
    constructor({ apiHitRepository, metricsRepository }) {
        if (!apiHitRepository || !metricsRepository) throw new Error('ProcessorService requires apiHitRepository and metricsRepository');
        this.apiHitRepository = apiHitRepository;
        this.metricsRepository = metricsRepository;
    };

    getTimeBucket(timestamp, interval = 'hour') {
        const date = new Date(timestamp);

        switch (interval) {
            case 'hour':
                date.setMinutes(0, 0, 0);
                break;
            case 'day':
                date.setHours(0, 0, 0, 0);
                break;
            case 'minute':
                date.setSeconds(0, 0);
                break;
            default:
                date.setMinutes(0, 0, 0);
        }

        return date;
    };

    async processEvent(eventData) {
        const hit = await this.apiHitRepository.save(eventData);
        if (hit) await this.applyMetrics(hit);
    }

    async applyMetrics(hit) {
        await this.metricsRepository.upsertEndpointMetrics({
            eventId: hit.eventId,
            clientId: hit.clientId.toString(),
            serviceName: hit.serviceName,
            endpoint: hit.endpoint,
            method: hit.method,
            totalHits: 1,
            errorHits: hit.statusCode >= 400 ? 1 : 0,
            avgLatency: hit.latencyMs,
            minLatency: hit.latencyMs,
            maxLatency: hit.latencyMs,
            timeBucket: this.getTimeBucket(hit.timestamp),
        });
        await this.apiHitRepository.markMetricsApplied(hit.eventId);
    }

    // Recover abandoned writes even if a delivery exhausted its broker retries.
    async reconcilePending(before = new Date(Date.now() - 60_000), limit = 100) {
        const pending = await this.apiHitRepository.pendingMetrics(before, limit);
        for (const hit of pending) {
            try {
                await this.applyMetrics(hit);
            } catch (error) {
                // Move a failed record behind the rest of the backlog.
                await this.apiHitRepository.deferMetrics(hit.eventId);
                logger.error('Pending metrics update failed', { eventId: hit.eventId, error: error.message });
            }
        }
    }

    async cleanupOldEvents(daysToKeeep = 30) {
        try {
            let cutoffDate = new Date();
            cutoffDate.setDate(cutoffDate.getDate() - daysToKeeep);

            const deletedCount = await this.apiHitRepository.deleteOldHits(cutoffDate)
            return deletedCount;
        } catch (error) {
            logger.error('Error during cleanup:', error);
            throw error;
        }
    }
}