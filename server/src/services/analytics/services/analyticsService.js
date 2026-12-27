import { missingMeasurements } from '../../../shared/utils/measurements.js';
// =====================================================================
// analyticsService.js
// Kaam: Analytics ka core business logic yahan hota hai.
// Isme overall stats, top endpoints, aur time series data nikalna shaamil hai.
// Reusability: AnalyticsController use karta hai, aur metricsRepository se
//              PostgreSQL data fetch karta hai.
// =====================================================================

import logger from '../../../shared/config/logger.js';
import { resolveRange, splitHours } from './timeRange.js';

export class AnalyticsService {
    // Constructor: metricsRepository inject karta hai (PostgreSQL wrapper).
    // Agar nahi mila to error throw hoga.
    constructor(metricsRepo, apiHitRepo) {
        if (!metricsRepo) throw new Error("AnalyticsService requires a metricsRepository")
        this.metricsRepository = metricsRepo;
        this.apiHitRepository = apiHitRepo;
    }

    async measurements(filters) {
        // The raw collection expires after 30 days. A retained subset cannot
        // establish compliance for a longer or older requested period.
        if (filters.startTime && filters.startTime < Date.now() - 30 * 86_400_000) {
            return missingMeasurements('outside_retention');
        }
        try {
            const result = await this.apiHitRepository?.getLatencyPercentilesAndSla(filters);
            return result ?? missingMeasurements('unavailable');
        } catch (error) {
            logger.warn('Failed to calculate SLA', { error: error.message });
            return missingMeasurements('unavailable');
        }
    }

    async window(clientId, filters) {
        const range = resolveRange(filters);
        if (!this.apiHitRepository?.getBoundaryMetrics) return range;
        const { ranges, fullStart, fullEnd } = splitHours(range);
        const edges = await Promise.all(ranges.map(r => this.apiHitRepository.getBoundaryMetrics(clientId, r)));
        return { ...range, fullStart, fullEnd, edges: edges.flat() };
    }

    async getDashboard(clientId, filters) {
        // Share a single clock reading and boundary snapshot across every panel.
        const window = await this.window(clientId, filters);
        const panels = await Promise.allSettled([
            this.getOverallStats(clientId, window),
            this.getTopEndpoints(clientId, { ...window, limit: null }),
            this.getTimeSeries(clientId, { ...window, limit: 24 }),
        ]);
        const [stats, topEndpoints, recentActivity] = panels.map(panel =>
            panel.status === 'fulfilled' ? panel.value : null);
        return {
            stats, topEndpoints, recentActivity,
            recentActitivy: recentActivity, // Older dashboard clients read this spelling.
            timeRange: { start: window.startTime, end: window.endTime },
            partialHistory: window.startTime < Date.now() - 30 * 86_400_000,
        };
    }

    // getOverallStats: Diye gaye clientId aur time range ke liye overall API stats return karta hai.
    // Total hits, error hits, success hits, error rate, avg latency, unique services/endpoints.
    // Reusable: AnalyticsController ke getStats aur getDashboard dono me use hota hai.
    async getOverallStats(clientId, filters = {}) {
        try {
            const window = filters.edges ? filters : await this.window(clientId, filters);
            const { startTime, endTime, edges } = window;
            const stats = await this.metricsRepository.getOverallStats(
                clientId, window.fullStart ?? startTime, window.fullEnd ?? endTime, edges
            );
            const { percentiles, sla } = await this.measurements({ clientId, startTime, endTime });

            const totalHits = parseInt(stats.total_hits) || 0;
            const errorHits = parseInt(stats.error_hits) || 0;
            // Error rate calculate karo (percentage mein)
            const errorRate = totalHits > 0 ? (errorHits / totalHits) * 100 : 0

            return {
                totalHits,
                errorHits,
                successHits: totalHits - errorHits,
                errorRate: totalHits ? parseFloat(errorRate.toFixed(2)) : null,
                avgLatency: totalHits ? Number(stats.avg_latency) : null,
                percentiles,
                sla,
                uniqueServices: parseInt(stats.unique_services) || 0,
                uniqueEndpoints: parseInt(stats.unique_endpoints) || 0,
                timeRange: {
                    start: startTime,
                    end: endTime,
                },
            }
        } catch (error) {
            logger.error('Error getting overall stats:', error)
            throw error
        }
    }

    async getTopEndpoints(clientId, options = {}) {
        try {
            const { limit = 10 } = options;
            const window = options.edges ? options : await this.window(clientId, options);
            const endpoints = await this.metricsRepository.getTopEndpoints(
                clientId, limit, window.fullStart ?? window.startTime, window.fullEnd ?? window.endTime, window.edges
            );

            // Raw DB data ko clean format me map karo
            return endpoints.map((endpoint) => ({
                serviceName: endpoint.service_name,
                endpoint: endpoint.endpoint,
                method: endpoint.method,
                totalHits: parseInt(endpoint.total_hits),
                avgLatency: parseFloat(endpoint.avg_latency).toFixed(2),
                errorHits: parseInt(endpoint.error_hits),
                errorRate: parseFloat(
                    (parseInt(endpoint.error_hits) / parseInt(endpoint.total_hits)) * 100
                ).toFixed(2),
            }))
        } catch (error) {
            logger.error('Error getting top endpoints:', error);
            throw error;
        }
    }

    async getEndpointDetails(filters = {}) {
        if (!this.apiHitRepository) throw new Error('AnalyticsService requires an apiHitRepository for endpoint details');

        const details = await this.apiHitRepository.getEndpointDetails(filters);
        const { percentiles, sla } = await this.measurements(filters);

        const summary = details.summary || {};
        const totalRequests = Number(summary.totalRequests) || 0;
        const failedRequests = Number(summary.failedRequests) || 0;

        return {
            summary: {
                totalRequests,
                successfulRequests: Number(summary.successfulRequests) || 0,
                failedRequests,
                failureRate: totalRequests ? Number(((failedRequests / totalRequests) * 100).toFixed(2)) : null,
                averageLatency: totalRequests ? Number(Number(summary.averageLatency).toFixed(2)) : null,
                minimumLatency: totalRequests ? Number(Number(summary.minimumLatency).toFixed(2)) : null,
                maximumLatency: totalRequests ? Number(Number(summary.maximumLatency).toFixed(2)) : null,
                percentiles,
                sla,
            },
            statusBreakdown: details.statusBreakdown.map((item) => ({
                statusCode: Number(item._id),
                count: Number(item.count),
            })),
            recentFailures: details.recentFailures,
        };
    }

    // getTimeSeries: Time-based metrics return karta hai (charts ke liye).
    // Filter: clientId, serviceName, endpoint, startTime, endTime, limit.
    // Dashboard ke chart data ke liye use hota hai.
    async getTimeSeries(clientId, filters = {}) {
        try {
            const { serviceName, endpoint, limit = 100 } = filters;
            const window = filters.edges ? filters : await this.window(clientId, filters);
            const metrics = await this.metricsRepository.getMetrics({
                clientId, serviceName, endpoint, limit,
                startTime: window.fullStart ?? window.startTime,
                endTime: window.fullEnd ?? window.endTime,
                edges: window.edges,
            });

            // Raw DB rows ko clean format me map karo
            return metrics.map((metric) => ({
                serviceName: metric.service_name,
                endpoint: metric.endpoint,
                method: metric.method,
                totalHits: parseInt(metric.total_hits),
                errorHits: parseInt(metric.error_hits),
                avgLatency: parseFloat(metric.avg_latency).toFixed(2),
                minLatency: parseFloat(metric.min_latency).toFixed(2),
                maxLatency: parseFloat(metric.max_latency).toFixed(2),
                timeBucket: metric.time_bucket,
            }))
        } catch (error) {
            logger.error('Error getting time series:', error);
            throw error;
        }
    }

}