import { z } from 'zod';
import { redact, endpointPath } from '../errors/diagnostics.js';
import AppError from '../../shared/utils/AppError.js';

export const traceId = /^[a-f0-9]{32}$/;
export const spanId = /^[a-f0-9]{16}$/;
const id = (regex) =>
    z
        .string()
        .regex(regex)
        .refine((value) => !/^0+$/.test(value));
const number = z.number().nonnegative().max(1e14);
const label = z
    .string()
    .min(1)
    .max(150)
    .transform((s) =>
        /^[\w.:/-]+$/.test(s) &&
        !/password|bearer|secret|token|api[_-]?key|eyJ|ghp_|sk_live_|github_pat_|xox[baprs]-/i.test(s)
            ? redact(s)
            : '[redacted]'
    );
const time = z.number().refine((t) => t >= Date.now() - 30 * 86400000 && t <= Date.now() + 60000);
const span = z
    .object({
        traceId: id(traceId),
        spanId: id(spanId),
        parentId: id(spanId).optional(),
        type: z.enum(['server', 'http', 'internal', 'postgres', 'mongo', 'publish', 'consume']),
        name: z
            .string()
            .min(1)
            .max(200)
            .transform((n) => (n.startsWith('/') ? endpointPath(n) : label.safeParse(n).data || '[redacted]')),
        target: label.optional(),
        method: z
            .enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS', 'HEAD', 'CONNECT', 'TRACE'])
            .optional(),
        status: z.number().int().min(0).max(599).default(0),
        start: time,
        duration: number.max(86400000),
        failed: z.boolean().default(false),
        fingerprint: z
            .string()
            .regex(/^[a-f0-9]{16}$/)
            .optional(),
        retry: number.int().max(10000).default(0),
        queueMs: number.optional(),
    })
    .refine((s) => s.spanId !== s.parentId);
const runtime = z.object({
    id: z.string().uuid(),
    instance: z.string().uuid(),
    start: time,
    cpu: number,
    rss: number,
    heap: number,
    eventLoop: number,
    gcMs: number,
    gcCount: number,
    active: number.optional(),
    idle: number.optional(),
    waiting: number.optional(),
    intervalMs: number.positive(),
    requests: number,
});
const batch = z
    .object({
        service: label,
        release: label.optional(),
        version: label.optional(),
        spans: z.array(span).max(50),
        runtime: runtime.optional(),
        stats: z
            .object({ dropped: number, rejected: number, sent: number, failed: number, sampledOut: number })
            .optional(),
    })
    .refine((b) => b.spans.length > 0 || b.runtime);
export const settings = z
    .object({
        days: z.number().int().min(1).max(30),
        quota: z.number().int().min(100).max(5000000),
        slow: z.number().int().min(1).max(60000),
    })
    .strict();

export function sanitize(input) {
    const parsed = batch.safeParse(input);
    if (!parsed.success) throw new AppError('Invalid telemetry batch', 400);
    return parsed.data;
}
