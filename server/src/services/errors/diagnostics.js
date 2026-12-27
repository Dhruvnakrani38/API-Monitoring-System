import { createHash } from 'node:crypto';
import AppError from '../../shared/utils/AppError.js';

const digest = parts => createHash('sha256').update(JSON.stringify(parts)).digest('hex');
const text = value => typeof value === 'string' ? value : '';
const secret = /(?:^|[.:])(?:eyJ[\w-]*\.|sk_(?:live|test)_|ghp_|github_pat_|xox[baprs]-|(?:password|token|secret|authorization|api[_-]?key):)/i;
const tag = value => /^[a-z\d][a-z\d._:+-]{0,99}$/i.test(text(value)) && !secret.test(value) ? value : undefined;
const routeId = /^(?:\d+|[a-f0-9]{24}|[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12})$/i;

// Service names are also exact keys for alert rules. A UUID suffix is normal for local probes.
export function serviceLabel(value) {
    const name = text(value).trim();
    return /^[\w.-]{1,255}$/.test(name) && !secret.test(name) ? name : redact(name).slice(0, 255);
}

export function endpointPath(value) {
    const path = text(value).split(/[?#]/, 1)[0].replace(/^[a-z][\w+.-]*:\/\/[^/]*/i, '');
    const parts = path.slice(0, 2048).split('/');
    return parts.map((part, i) => {
        if (/^(?:reset-password|password-reset|password|tokens?|secrets?|api[_-]?keys?)$/i.test(parts[i - 1]) ||
            /%40|%3[dD]|%3[aA]/.test(part)) return '[redacted]';
        if (routeId.test(part) && part.length > 5) return ':id';
        return redact(part);
    }).join('/').slice(0, 400);
}

// Only accept a short diagnostic summary. Discard multiline dumps and arbitrary nested metadata.
export function redact(input) {
    return text(input).split(/[\r\n]/, 1)[0].slice(0, 2048)
        .replace(/\b(?:authorization|set-cookie|cookie|x-api-key|password|passwd|pwd|secret|token|api[_-]?key|access[_-]?token|refresh[_-]?token|session[_-]?id|client[_-]?secret)\b["']?\s*[:=].*/gi, '[redacted]')
        .replace(/\b(?:bearer|basic)\s+\S+|(?:[\w+.-]+):\/\/\S+|[\w.+-]+@[\w.-]+|\b(?:sk_(?:live|test)_|ghp_|github_pat_|xox[baprs]-|eyJ)[\w.-]+/gi, '[redacted]')
        .replace(/\b(?:\d{1,3}\.){3}\d{1,3}\b|\b\d{6,}\b|[a-z0-9_-]{32,}/gi, '[redacted]')
        .replace(/\b(?:select|insert into|delete from|update|alter table)\s+.*/i, '[SQL redacted]')
        .replace(/\?.*/, '[query redacted]').trim().slice(0, 400);
}

function frames(stack) {
    const lines = text(stack).slice(0, 16000).split(/\r?\n/);
    const out = [];
    for (const line of lines) {
        // Keep function, file basename and position. Drop local directories, URLs and arguments.
        const match = line.trim().match(/^at\s+(?:async\s+)?(?:([\w.$<>]+)\s+\()?([^()?#]+):(\d{1,8}):(\d{1,6})\)?$/);
        if (!match) continue;
        const file = match[2].split(/[\\/]/).pop();
        if (!/^[\w.-]{1,100}$/.test(file)) continue;
        out.push({ function: redact(match[1]).slice(0, 90) || '<anonymous>', file: redact(file),
            line: Number(match[3]), column: Number(match[4]) });
        if (out.length === 24) break;
    }
    return out;
}

function identifyDatabase(name, code, summary) {
    const hint = [name, code, summary].join(' ');
    if (/mongo(?:ose|db|server|network|bulk|timeout)|E11000/i.test(hint)) return 'MongoDB';
    if (/postgres|pgerror|sqlstate/i.test(hint) || /^(?:08|22|23|40|42|53|57)[0-9A-Z]{3}$/.test(code || '')) return 'PostgreSQL';
    if (/mysql|ER_DUP_ENTRY/i.test(hint)) return 'MySQL';
    if (/redis/i.test(hint)) return 'Redis';
    if (/database|sql(?:ite|error)|deadlock/i.test(hint)) return 'Database';
    return undefined;
}

function databaseReason(code, summary) {
    if (/timeout|timed out|57014|ETIMEDOUT/i.test(summary)) return 'Timeout';
    if (/duplicate|unique|23505|11000|ER_DUP_ENTRY/i.test(summary)) return 'Duplicate key';
    if (/deadlock|40P01/i.test(summary)) return 'Deadlock';
    if (/connection|ECONN|network/i.test(summary) || code?.startsWith('08')) return 'Connection';
    if (code?.startsWith('23') || /constraint/i.test(summary)) return 'Constraint';
    return 'Query or driver';
}

export function capture(hit, status, eventId) {
    const error = hit.error;
    if (error != null && (typeof error !== 'object' || Array.isArray(error))) {
        throw new AppError('Expected an error object', 400);
    }
    const context = {
        ...(typeof hit.traceId === 'string' && /^(?!0+$)[a-f0-9]{32}$/.test(hit.traceId) &&
            typeof hit.spanId === 'string' && /^(?!0+$)[a-f0-9]{16}$/.test(hit.spanId)
            ? { traceId: hit.traceId, spanId: hit.spanId } : {}),
        correlationId: tag(hit.correlationId) || eventId,
        release: tag(hit.release), version: tag(hit.version),
    };
    if (!error && status < 400) return context;
    const name = tag(error?.name) || tag(error?.type) || (error ? 'Error' : 'HTTP ' + status);
    const trace = frames(error?.stack);
    const message = redact(error?.message) || name;
    const code = tag(Number.isSafeInteger(error?.code) ? String(error.code) : error?.code);
    const database = identifyDatabase(name, code, text(error?.message).slice(0, 400));
    const category = database ? 'Database' : error ? 'Exception' : status >= 500 ? 'Server HTTP' : 'Client HTTP';
    const reason = database ? databaseReason(code, [name, code, message].join(' ')) : undefined;
    const route = hit.endpoint.split('/').map(part => routeId.test(part) ? ':id' : part).join('/');
    const first = trace[0];
    // Keep a group stable across releases, line shifts and request-specific values.
    const signature = first ? [first.function, first.file] : message.replace(/\b\d+\b/g, '#');
    const groupId = digest([String(hit.clientId), hit.serviceName, hit.method.toUpperCase(), route,
        status, category, name, code, database, reason, signature]);
    const user = hit.userId;
    const userKey = (typeof user === 'string' && user.trim() && user.length <= 256) || Number.isSafeInteger(user)
        ? digest([String(hit.clientId), String(user)]) : undefined;
    return { ...context, diagnostic: { groupId, route, category, database, reason, name, code, message, frames: trace, userKey } };
}
