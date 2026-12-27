const { randomUUID } = require('node:crypto');
const axios = require('axios');
const http = require('http');
const https = require('https');
const httpAgent = new http.Agent({ keepAlive: true, maxSockets: 512 });
const httpsAgent = new https.Agent({ keepAlive: true, maxSockets: 512 });
const deliveryStats = { attempted: 0, accepted: 0, failed: 0, inFlight: 0, peakInFlight: 0, outcomes: {} };

const statsReporter = setInterval(() => {
    if (deliveryStats.attempted === 0) return;
    console.log('[PulseWatch delivery]', JSON.stringify({ ...deliveryStats }));
    deliveryStats.attempted = 0;
    deliveryStats.accepted = 0;
    deliveryStats.failed = 0;
    deliveryStats.peakInFlight = deliveryStats.inFlight;
    deliveryStats.outcomes = {};
}, 5000);
statsReporter.unref();

/**
 * Monitoring middleware for API performance tracking
 * Reusable across different client applications
 */
const monitoringMiddleware = (options = {}) => {
    const {
        apiKey = process.env.PULSEWATCH_API_KEY || process.env.MONITORING_API_KEY,
        url = process.env.PULSEWATCH_URL || 'http://localhost:5000',
        endpoint: configuredEndpoint = process.env.MONITORING_ENDPOINT,
        serviceName = process.env.PULSEWATCH_SERVICE_NAME || process.env.SERVICE_NAME || 'my-service',
        enableLogging = process.env.MONITORING_LOGGING === 'true',
        timeout = Number(process.env.PULSEWATCH_TIMEOUT_MS || 15000),
        enabled = process.env.MONITORING_ENABLED !== 'false',
        ignore = []
    } = options;
    const endpoint = configuredEndpoint || `${url.replace(/\/+$/, '')}/api/hit`;

    // If monitoring is disabled or no API key, return pass-through middleware
    if (!enabled || !apiKey) {
        if (enableLogging && !apiKey) {
            console.warn('PulseWatch monitoring disabled: set PULSEWATCH_API_KEY');
        }
        return (req, res, next) => next();
    }

    return (req, res, next) => {
        if (ignore.includes(req.path)) return next();

        const incoming = req.get('x-correlation-id') || req.get('x-request-id');
        const correlationId = /^[a-z0-9][a-z0-9_.:+-]{0,99}$/i.test(incoming || '') &&
            !/(?:^|[.:])(?:eyJ[\w-]*\.|sk_(?:live|test)_|ghp_|github_pat_|xox[baprs]-|(?:password|token|secret|authorization|api[_-]?key):)/i.test(incoming)
            ? incoming : randomUUID();
        res.setHeader('X-Correlation-ID', correlationId);
        const ids = req.pulseTrace || {};
        if (ids.traceId) res.setHeader('X-Trace-ID', ids.traceId);
        const startTime = Date.now();

        res.once('finish', () => {
            const error = res.locals.pulsewatchError;
            const monitoringData = {
                traceId: ids.traceId, spanId: ids.spanId,
                serviceName, endpoint: req.path, method: req.method, statusCode: res.statusCode,
                latencyMs: Date.now() - startTime, correlationId,
                release: options.release || process.env.PULSEWATCH_RELEASE,
                version: options.version || process.env.PULSEWATCH_VERSION,
                userId: (error || res.statusCode >= 400) && req.user?.id != null
                    ? String(req.user.id).slice(0, 256) : undefined,
                error,
            };
            setImmediate(() => sendMonitoringData(monitoringData, { apiKey, endpoint, enableLogging, timeout }));
        });

        next();
    };
};

async function sendMonitoringData(data, options) {
    deliveryStats.attempted += 1;
    deliveryStats.inFlight += 1;
    deliveryStats.peakInFlight = Math.max(deliveryStats.peakInFlight, deliveryStats.inFlight);

    try {
        if (options.enableLogging) {
            console.log('Sending monitoring data:', {
                endpoint: data.endpoint,
                method: data.method,
                statusCode: data.statusCode,
                latencyMs: data.latencyMs
            });
        }

        const response = await axios.post(options.endpoint, data, {
            headers: {
                'x-api-key': options.apiKey,
                'Content-Type': 'application/json'
            },
            timeout: options.timeout,
            maxRedirects: 0,
            httpAgent,
            httpsAgent,
        });
        deliveryStats.accepted += response.status >= 200 && response.status < 300 ? 1 : 0;
        const outcome = String(response.status);
        deliveryStats.outcomes[outcome] = (deliveryStats.outcomes[outcome] || 0) + 1;

        if (options.enableLogging) {
            console.log('Monitoring data sent successfully');
        }
    } catch (error) {
        deliveryStats.failed += 1;
        const outcome = String(error.response?.status || error.code || error.message);
        deliveryStats.outcomes[outcome] = (deliveryStats.outcomes[outcome] || 0) + 1;
        // Fail silently to not disrupt the main application
        if (options.enableLogging) {
            if (error.response) {
                console.error('Failed to send monitoring data:', error.response.status, error.response.data?.message || error.response.statusText);
            } else {
                console.error('Failed to send monitoring data:', error.message);
            }
        }
    } finally {
        deliveryStats.inFlight -= 1;
    }
}

// Register after application routes and before the final Express error handler.
monitoringMiddleware.captureError = (error, req, res, next) => {
    const limit = (value, size) => typeof value === 'string' ? value.slice(0, size) : undefined;
    res.locals.pulsewatchError = {
        name: limit(error?.name, 100),
        code: Number.isSafeInteger(error?.code) ? error.code : limit(error?.code, 100),
        // Omit the exception header, directory names and non-frame lines before transmission.
        stack: limit(error?.stack, 16000)?.split(/\r?\n/).map(line => {
            const frame = line.trim().match(/^at\s+(?:async\s+)?(?:([\w.$<>]+)\s+\()?([^()?#]+):(\d{1,8}):(\d{1,6})\)?$/);
            if (!frame) return '';
            const file = frame[2].split(/[\\/]/).pop();
            if (!/^[\w.-]{1,100}$/.test(file)) return '';
            return 'at ' + (frame[1] || '<anonymous>') + ' (' + file + ':' + frame[3] + ':' + frame[4] + ')';
        }).filter(Boolean).slice(0, 24).join('\n'),
        message: limit(error?.message, 2048)?.split(/[\r\n]/, 1)[0]
            .replace(/\b(?:password|passwd|pwd|secret|token|api[_-]?key|authorization|cookie|access[_-]?token|refresh[_-]?token|session[_-]?id|client[_-]?secret)\b["']?\s*[:=].*/i, '[redacted]')
            .replace(/\b(?:bearer|basic)\s+\S+|[\w+.-]+:\/\/\S+|[\w.+-]+@[\w.-]+|\b(?:sk_live_|sk_test_|ghp_|github_pat_|xox[baprs]-|eyJ)[\w.-]+/gi, '[redacted]')
            .replace(/\b(?:select|insert into|delete from|update|alter table)\s+.*/i, '[SQL redacted]'),
    };
    next(error);
};

module.exports = monitoringMiddleware;