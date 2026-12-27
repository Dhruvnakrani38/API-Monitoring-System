import { useState } from 'react';
import styles from '../styles/modules/pages/ApmPage.module.scss';

export const ms = (value) =>
    value == null ? '—' : Number(value).toLocaleString(undefined, { maximumFractionDigits: 2 }) + ' ms';
const db = (s) => ['postgres', 'mongo'].includes(s.type);

// Subtract the union of direct child intervals. Concurrent operations overlap.
export function analyze(spans, slow) {
    const byId = new Map(spans.map((s) => [s.spanId, s]));
    const children = new Map();
    const counts = new Map();
    for (const s of spans) {
        if (!children.has(s.parentId)) children.set(s.parentId, []);
        children.get(s.parentId).push(s);
        if (db(s) && s.fingerprint) {
            const key = [s.service, s.fingerprint, s.parentId].join('|');
            counts.set(key, (counts.get(key) || 0) + 1);
        }
    }
    const start = Math.min(...spans.map((s) => s.start));
    const total = Math.max(...spans.map((s) => s.start + s.duration)) - start;
    const rows = spans.map((s) => {
        let self = s.duration,
            cursor = s.start;
        for (const child of (children.get(s.spanId) || []).sort((a, b) => a.start - b.start)) {
            const end = Math.min(s.start + s.duration, child.start + child.duration);
            self -= Math.max(0, end - Math.max(cursor, child.start));
            cursor = Math.max(cursor, end);
        }
        let parent = byId.get(s.parentId),
            depth = 0;
        while (parent && depth < 10) {
            depth++;
            parent = byId.get(parent.parentId);
        }
        const n = counts.get([s.service, s.fingerprint, s.parentId].join('|'));
        return {
            ...s,
            depth,
            self: Math.max(0, self),
            slow: db(s) && s.duration >= slow,
            repeated: n >= 5 ? n : 0,
        };
    });
    return { start, total, rows, hot: rows.reduce((a, b) => (a.self >= b.self ? a : b)) };
}

export function exportTrace(trace) {
    const blob = new Blob([JSON.stringify({ spans: trace.spans, truncated: trace.truncated }, null, 2)], {
        type: 'application/json',
    });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'trace-' + trace.spans[0].traceId + '.json';
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

export function TraceWaterfall({ trace, slow = 200, clientId, focus }) {
    const { rows, hot, total, start } = analyze(trace.spans, slow);
    const [selected, setSelected] = useState(focus);
    const current = rows.find((s) => s.spanId === selected) || hot;
    return (
        <section className={styles.card}>
            <div className={styles.line}>
                <h2>Trace waterfall</h2>
                <button onClick={() => exportTrace(trace)}>Export JSON</button>
            </div>
            <code>{current.traceId}</code>
            <div className={styles.line}>
                <span>
                    {ms(total)} · {rows.length} spans
                </span>
                <span>
                    Largest self time{' '}
                    <strong>
                        {hot.name} · {ms(hot.self)}
                    </strong>
                </span>
            </div>
            {trace.truncated && <p role="alert">Showing the first 2,000 spans. Durations may be incomplete.</p>}
            {rows.some((s) => s.repeated) && (
                <p className={styles.warn}>Possible N+1 query · At least five matching calls under one parent.</p>
            )}
            <div className={styles.scroll}>
                <div className={styles.waterfall}>
                    <div>
                        <small>Service / Operation</small>
                        <small>0 ms → {ms(total)}</small>
                        <small>Duration</small>
                    </div>
                    {rows.map((s) => (
                        <button
                            key={s.spanId}
                            onClick={() => setSelected(s.spanId)}
                            aria-pressed={current.spanId === s.spanId}
                        >
                            <span style={{ paddingLeft: 12 * Math.min(6, s.depth) }}>
                                <small>
                                    {s.service} · {s.type}
                                </small>
                                {s.type === 'server' || s.type === 'http' ? s.method : null}{' '}
                                {s.type === 'http' ? s.target || s.name : s.name}
                                {s.failed && <b> Failed</b>}
                                {s.slow && <b> Slow</b>}
                                {s.retry > 0 && <b> Retry {s.retry}</b>}
                            </span>
                            <span className={styles.track}>
                                <span
                                    data-kind={s.failed ? 'failed' : s.slow ? 'slow' : s.type}
                                    style={{
                                        left: (100 * (s.start - start)) / (total || 1) + '%',
                                        width: (100 * s.duration) / (total || 1) + '%',
                                    }}
                                />
                            </span>
                            <strong>{ms(s.duration)}</strong>
                        </button>
                    ))}
                </div>
            </div>
            <dl className={styles.stats}>
                {Object.entries({
                    'Span ID': current.spanId,
                    Parent: current.parentId || 'Root',
                    'Self time': ms(current.self),
                    Dependency: current.target,
                    Release: current.release,
                    Version: current.version,
                    Status: current.status || (current.failed ? 'Failed' : 'OK'),
                    'Queue delay': current.queueMs != null ? ms(current.queueMs) : null,
                    'Query fingerprint': current.fingerprint,
                    'Time offset': ms(current.start - start),
                }).map(
                    ([label, value]) =>
                        value && (
                            <div key={label}>
                                <dt>{label}</dt>
                                <dd>{value}</dd>
                            </div>
                        )
                )}
            </dl>
            {trace.errors?.map((e) => (
                <a
                    key={e.spanId + e.correlationId}
                    href={
                        '/errors?' +
                        new URLSearchParams({
                            correlationId: e.correlationId,
                            group: e.diagnostic.groupId,
                            span: e.spanId,
                            ...(clientId && { clientId }),
                        })
                    }
                >
                    View {e.diagnostic.name} · {e.spanId}
                </a>
            ))}
        </section>
    );
}
