import AppError from '../../../shared/utils/AppError.js';

function date(value) {
    if (value == null || value === '') return null;
    if (value instanceof Date) return new Date(value.getTime());
    if (!['string', 'number'].includes(typeof value)) throw new AppError('Invalid time format', 400);
    return new Date(/^\d+$/.test(String(value)) ? Number(value) : value);
}

export function resolveRange({ startTime, endTime } = {}) {
    const end = date(endTime) ?? new Date();
    const start = date(startTime) ?? new Date(end.getTime() - 86_400_000);
    if (!Number.isFinite(start.getTime()) || !Number.isFinite(end.getTime())) {
        throw new AppError('Invalid time format', 400);
    }
    if (start > end) throw new AppError('Invalid time range: start > end', 400);
    return { startTime: start, endTime: end };
}

// Match the processor's local hourly buckets. Only the edge hours need raw hits.
export function splitHours({ startTime, endTime }) {
    const first = new Date(startTime);
    first.setMinutes(0, 0, 0);
    const last = new Date(endTime);
    last.setMinutes(0, 0, 0);
    const ranges = [];
    const next = new Date(first);
    next.setHours(next.getHours() + 1);
    const lastEnd = new Date(last);
    lastEnd.setMinutes(59, 59, 999);
    if (first < startTime) {
        ranges.push({ start: startTime, end: new Date(Math.min(endTime, next.getTime() - 1)) });
    }
    if (endTime < lastEnd && (first < last || first.getTime() === startTime.getTime())) {
        ranges.push({ start: last, end: endTime });
    }
    return {
        fullStart: first < startTime ? next : first,
        fullEnd: endTime < lastEnd ? new Date(last.getTime() - 1) : lastEnd,
        ranges,
    };
}
