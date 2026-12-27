// Initialize before requiring HTTP, Express or instrumented drivers.
const {
    trace,
    context,
    propagation,
    ROOT_CONTEXT,
    SpanStatusCode,
    SpanKind,
    isSpanContextValid,
} = require('@opentelemetry/api');
const {
    NodeTracerProvider,
    ParentBasedSampler,
    TraceIdRatioBasedSampler,
} = require('@opentelemetry/sdk-trace-node');
const { registerInstrumentations } = require('@opentelemetry/instrumentation');
const { HttpInstrumentation } = require('@opentelemetry/instrumentation-http');
const { monitorEventLoopDelay, PerformanceObserver } = require('node:perf_hooks');
const { createHash, randomUUID } = require('node:crypto');
const { PgInstrumentation } = require('@opentelemetry/instrumentation-pg');
const { MongoDBInstrumentation } = require('@opentelemetry/instrumentation-mongodb');
const { AmqplibInstrumentation } = require('@opentelemetry/instrumentation-amqplib');
const { suppressTracing } = require('@opentelemetry/core');

function activeIds() {
    const sc = trace.getActiveSpan()?.spanContext();
    if (!sc || !isSpanContextValid(sc) || !(sc.traceFlags & 1)) return {};
    return { traceId: sc.traceId, spanId: sc.spanId };
}

const millis = ([s, ns]) => s * 1000 + ns / 1e6;
function label(s) {
    return typeof s === 'string' &&
        /^[\w.:/-]{1,120}$/.test(s) &&
        !/password|bearer|secret|token|api[_-]?key|eyJ|ghp_|sk_live_|[a-z0-9]{32}/i.test(s)
        ? s
        : 'unknown';
}

function hash(value) {
    return createHash('sha256').update(value).digest('hex').slice(0, 16);
}

function sqlShape(statement) {
    return String(statement)
        .slice(0, 8192)
        .replace(/\/\*[\s\S]*?\*\/|--[^\n]*/g, ' ')
        .replace(/'(?:''|[^'])*'|\$\d+|\b\d+(?:\.\d+)?\b/g, '?')
        .replace(/\s+/g, ' ')
        .trim()
        .toLowerCase();
}

function mongoShape(cmd, depth = 0) {
    if (!cmd || typeof cmd !== 'object' || depth >= 6) return '?';
    if (Array.isArray(cmd)) return [mongoShape(cmd[0], depth + 1)];
    return Object.keys(cmd)
        .sort()
        .slice(0, 50)
        .map((k) => [k, mongoShape(cmd[k], depth + 1)]);
}

function serialize(span, route) {
    const a = span.attributes;
    const db = a['db.system.name'] || a['db.system'];
    const type =
        db === 'postgresql'
            ? 'postgres'
            : db === 'mongodb'
              ? 'mongo'
              : ['internal', 'server', 'http', 'publish', 'consume'][span.kind];
    const operation = a['pw.operation'] || a['db.operation.name'] || a['db.operation'];
    const collection = label(a['db.mongodb.collection'] || a['db.collection.name']);
    const fingerprint =
        type === 'postgres'
            ? hash(sqlShape(a['db.statement'] || a['db.query.text'] || operation))
            : type === 'mongo'
              ? hash(collection + ':' + operation + ':' + a['db.statement'])
              : undefined;
    const destination = a['pw.queue'] || a['messaging.destination.name'] || a['messaging.destination'];
    const method = a['http.request.method'] || a['http.method'];
    const status = Number(a['http.response.status_code'] || a['http.status_code'] || 0);
    return {
        traceId: span.spanContext().traceId,
        spanId: span.spanContext().spanId,
        parentId: span.parentSpanContext?.spanId,
        start: millis(span.startTime),
        duration: millis(span.duration),
        failed: status >= 400 || span.status.code === SpanStatusCode.ERROR,
        type,
        status,
        method: method && label(method),
        fingerprint,
        queueMs: a['pw.queueMs'],
        name: label(
            fingerprint
                ? operation || type
                : destination
                  ? type
                  : type === 'server'
                    ? route || a['http.route'] || '/'
                    : type === 'http'
                      ? method
                      : span.name
        ),
        target:
            type === 'postgres'
                ? 'PostgreSQL'
                : type === 'mongo'
                  ? collection
                  : destination
                    ? label(destination)
                    : type === 'http'
                      ? label(a['server.address'] || a['net.peer.name'] || a['http.host'])
                      : undefined,
        retry: Number(a['pw.retry'] || a['http.request.resend_count'] || 0),
    };
}

function start(options = {}) {
    const service = label(options.service || process.env.PULSEWATCH_SERVICE_NAME || 'demo-api');
    const release = options.release || process.env.PULSEWATCH_RELEASE;
    const version = options.version || process.env.PULSEWATCH_VERSION;
    const apiKey = options.apiKey || process.env.PULSEWATCH_API_KEY;
    const url = (options.url || process.env.PULSEWATCH_URL || 'http://localhost:5000').replace(/\/+$/, '');
    const rate = Number(options.sampleRate ?? process.env.PULSEWATCH_SAMPLE_RATE ?? 1);
    const max = Number.isInteger(options.maxQueue) && options.maxQueue > 0 ? options.maxQueue : 2048;
    const size = Number.isInteger(options.batchSize) ? Math.min(50, Math.max(1, options.batchSize)) : 50;
    const stats = { dropped: 0, rejected: 0, sent: 0, failed: 0, sampledOut: 0 };
    const queue = [];
    const pools = new Set();
    const instance = randomUUID();
    let pending,
        requests = 0,
        gcMs = 0,
        gcCount = 0;
    const delay = monitorEventLoopDelay({ resolution: 20 });
    const gc = new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) {
            gcMs += entry.duration;
            gcCount++;
        }
    });
    const runtimeEnabled = options.runtime !== false;
    let lastCpu = process.cpuUsage(),
        lastAt = performance.now();
    function measure() {
        const now = performance.now(),
            cpu = process.cpuUsage(),
            memory = process.memoryUsage();
        const intervalMs = Math.max(1, now - lastAt);
        const sample = {
            id: randomUUID(),
            instance,
            start: Date.now(),
            intervalMs,
            requests,
            cpu: (cpu.user + cpu.system - lastCpu.user - lastCpu.system) / (intervalMs * 10),
            rss: memory.rss,
            heap: memory.heapUsed,
            eventLoop: Math.max(0, delay.max / 1e6 - 20),
            gcMs,
            gcCount,
        };
        if (pools.size) {
            sample.active = sample.idle = sample.waiting = 0;
            for (const pool of pools) {
                sample.active += Math.max(0, pool.totalCount - pool.idleCount);
                sample.idle += pool.idleCount;
                sample.waiting += pool.waitingCount;
            }
        }
        lastAt = now;
        lastCpu = cpu;
        requests = 0;
        gcMs = 0;
        gcCount = 0;
        delay.reset();
        pending = sample;
        return sample;
    }
    if (runtimeEnabled) {
        gc.observe({ entryTypes: ['gc'] });
        delay.enable();
    }
    const routes = new WeakMap();
    let sending;
    const send =
        options.send ||
        (async (batch) => {
            const res = await fetch(url + '/api/apm/collect', {
                method: 'POST',
                headers: { 'content-type': 'application/json', 'x-api-key': apiKey },
                body: JSON.stringify(batch),
                redirect: 'error',
                signal: AbortSignal.timeout(2500),
            });
            await res.body?.cancel();
            if (!res.ok)
                throw Object.assign(new Error('Collector rejected batch'), { rejected: res.status < 500 });
        });
    async function drain() {
        // Limit each flush to the backlog at entry. A down collector must not block the application.
        let left = queue.length;
        while (left > 0 || pending) {
            const runtime = pending;
            pending = undefined;
            const spans = queue.splice(0, Math.min(left, size));
            left -= spans.length;
            try {
                await context.with(suppressTracing(context.active()), () =>
                    send({
                        service,
                        release: release && label(release),
                        version: version && label(version),
                        spans,
                        runtime,
                        stats: { ...stats },
                    })
                );
                stats.sent += spans.length;
            } catch (err) {
                stats[err.rejected ? 'rejected' : 'failed'] += spans.length;
                stats.dropped += spans.length;
                break;
            }
        }
    }
    function flush() {
        if (!sending)
            sending = drain().finally(() => {
                sending = null;
            });
        return sending;
    }
    const processor = {
        onStart() {},
        onEnd(span) {
            if (queue.length >= max) {
                stats.dropped++;
                return;
            }
            try {
                queue.push(serialize(span, routes.get(span)?.route?.path));
            } catch {
                stats.dropped++;
                return;
            }
            if (queue.length === size) setImmediate(flush);
        },
        forceFlush: flush,
        async shutdown() {
            if (sending) await sending;
            await flush();
        },
    };
    const ratio = new TraceIdRatioBasedSampler(Number.isFinite(rate) ? Math.max(0, Math.min(rate, 1)) : 1);
    const sampler = new ParentBasedSampler({ root: ratio });
    const provider = new NodeTracerProvider({
        sampler: {
            shouldSample(...args) {
                const result = sampler.shouldSample(...args);
                if (!result.decision) stats.sampledOut++;
                return result;
            },
            toString: () => sampler.toString(),
        },
        spanProcessors: [processor],
    });
    provider.register();
    const instruments = [
        new HttpInstrumentation({
            disableIncomingRequestInstrumentation: options.express === true,
            ignoreIncomingRequestHook: (req) => {
                if (req.url === '/api/health') return true;
                requests++;
                return false;
            },
            ignoreOutgoingRequestHook: (req) => /^\/api\/(?:hit|apm\/collect)(?:\?|$)/.test(req.path || ''),
            requestHook(span, req) {
                if (span.kind === SpanKind.SERVER) {
                    routes.set(span, req);
                    const sc = span.spanContext();
                    if (sc.traceFlags & 1) req.pulseTrace = { traceId: sc.traceId, spanId: sc.spanId };
                }
            },
        }),
        new PgInstrumentation({
            ignoreConnectSpans: true,
            requestHook(span, { query }) {
                const op = sqlShape(query.text).split(' ')[0];
                span.setAttribute(
                    'pw.operation',
                    /^(select|insert|update|delete|with|begin|commit|rollback|create)$/.test(op)
                        ? op.toUpperCase()
                        : 'SQL'
                );
            },
        }),
        new MongoDBInstrumentation({
            enhancedDatabaseReporting: false,
            dbStatementSerializer: (cmd) => hash(JSON.stringify(mongoShape(cmd))),
        }),
        new AmqplibInstrumentation({
            useLinksForConsume: false,
            publishHook(span, info) {
                span.setAttribute('pw.queue', info.routingKey || info.exchange);
                if (info.options?.headers) info.options.headers['pw-enqueued'] = Date.now();
            },
            consumeHook(span, { msg }) {
                span.setAttribute('pw.queue', msg.fields.routingKey);
                const sent = Number(msg.properties.headers?.['pw-enqueued']);
                if (sent > 0 && sent <= Date.now()) span.setAttribute('pw.queueMs', Date.now() - sent);
                if (msg.fields.redelivered) span.setAttribute('pw.retry', 1);
            },
            consumeEndHook(span, info) {
                if (info.rejected) span.setStatus({ code: SpanStatusCode.ERROR });
            },
        }),
    ];
    const unregister = registerInstrumentations({ tracerProvider: provider, instrumentations: instruments });
    const timer = setInterval(flush, options.interval ?? 2000);
    timer.unref();
    const runtimeTimer =
        runtimeEnabled &&
        setInterval(() => {
            measure();
            void flush();
        }, options.runtimeInterval || 30000);
    if (runtimeTimer) runtimeTimer.unref();
    const tracer = provider.getTracer('pulsewatch');
    // Express can avoid the generic HTTP hooks and read the final route template directly.
    function middleware(req, res, next) {
        if (!options.express || req.path === '/api/health') return next();
        requests++;
        const parent = req.headers.traceparent ? propagation.extract(ROOT_CONTEXT, req.headers) : ROOT_CONTEXT;
        const span = tracer.startSpan(req.method, { kind: SpanKind.SERVER }, parent);
        if (span.isRecording()) {
            const { traceId, spanId } = span.spanContext();
            req.pulseTrace = { traceId, spanId };
            const finish = () => {
                res.off('finish', finish);
                res.off('close', finish);
                const status = res.writableFinished ? res.statusCode : 499;
                span.setAttributes({
                    'http.method': req.method,
                    'http.status_code': status,
                    'http.route': typeof req.route?.path === 'string' ? req.route.path : '/unmatched',
                });
                if (status >= 400) span.setStatus({ code: SpanStatusCode.ERROR });
                span.end();
            };
            res.once('finish', finish);
            res.once('close', finish);
        } else span.end();
        return context.with(trace.setSpan(parent, span), next);
    }
    async function operation(name, fn, retry = 0) {
        return tracer.startActiveSpan(label(name), async (span) => {
            try {
                span.setAttribute('pw.retry', retry);
                return await fn();
            } catch (err) {
                span.setStatus({ code: SpanStatusCode.ERROR });
                throw err;
            } finally {
                span.end();
            }
        });
    }
    async function retry(name, fn, retries = 1) {
        if (!Number.isInteger(retries) || retries < 0 || retries > 100)
            throw new RangeError('Invalid retry count');
        for (let attempt = 0; ; attempt++) {
            try {
                return await operation(name, () => fn(attempt), attempt);
            } catch (error) {
                if (attempt >= retries) throw error;
            }
        }
    }
    return {
        middleware,
        activeIds,
        operation,
        retry,
        stats,
        flush,
        measure,
        trackPool(pool) {
            pools.add(pool);
            return () => pools.delete(pool);
        },
        async shutdown() {
            clearInterval(runtimeTimer);
            delay.disable();
            gc.disconnect();
            clearInterval(timer);
            unregister();
            await provider.shutdown();
            propagation.disable();
            trace.disable();
            context.disable();
        },
    };
}

module.exports = { start, activeIds, serialize };
