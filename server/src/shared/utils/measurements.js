// An unknown measurement is different from a measured zero.
export function missingMeasurements(status, targetUptime = 99.9, targetLatencyMs = 500) {
    return {
        totalRequests: status === 'no_data' ? 0 : null,
        percentiles: null,
        sla: {
            status, targetUptime, targetLatencyMs,
            uptimePercentage: null, isUptimeCompliant: null,
            latencyCompliancePercentage: null, isLatencyCompliant: null,
        },
    };
}
