// Allow only operational fields. Never serialize driver errors, splat arguments or request data.
export function safeLog(info) {
    const level = info[Symbol.for('level')];
    const meta = info[Symbol.for('splat')]?.[0];
    let message = typeof info.message === 'string' && !(info instanceof Error) ? info.message : 'Application error';
    // Winston appends the first metadata object's message before running formats.
    if (meta?.message && message.endsWith(' ' + meta.message)) {
        message = message.slice(0, -String(meta.message).length - 1);
    }
    const event = {
        [Symbol.for('level')]: level, level, service: 'api-monitoring',
        message: message.replace(/\b[\w+.-]+:\/\/\S+/gi, '[url]')
            .replace(/\b(?:bearer\s+|(?:authorization|password|token|cookie|secret|api[_-]?key)\s*[:=]).*/gi, '[redacted]')
            .replace(/[\r\n]/g, ' ').slice(0, 250),
    };
    for (const key of ['duration', 'rows', 'status', 'statusCode', 'attempt', 'count', 'code']) {
        if (Number.isFinite(info[key])) event[key] = info[key];
    }
    if (/^(GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS)$/.test(info.method)) event.method = info.method;
    if (/^(?:E[A-Z_]{2,24}|[0-9][A-Z0-9]{4})$/.test(info.code)) event.code = info.code;
    return event;
}
