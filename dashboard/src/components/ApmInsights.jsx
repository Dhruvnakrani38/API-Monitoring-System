import { useMutation, useQueryClient } from '@tanstack/react-query';
import api from '../api/api';
import { ms } from './TraceWaterfall';
import styles from '../styles/modules/pages/ApmPage.module.scss';

export const tabs = [
    'Overview',
    'Traces',
    'Service map',
    'Databases',
    'External APIs',
    'Queues',
    'Runtime',
    'Releases',
    'Telemetry',
];
const when = (value) => (value ? new Date(value).toLocaleString() : 'No deliveries');
const pct = (value) => (value == null ? '—' : Number(value).toFixed(1) + '%');
const mib = (bytes) => (bytes / 1048576).toFixed(1) + ' MiB';
const availability = (row) => pct(((row.calls - row.failures) * 100) / row.calls);
const requests = (row) => ((row.requests * 1000) / row.intervalMs).toFixed(2);
const health = (r) => (r.failures === r.calls ? 'Failed' : r.failures ? 'Degraded' : 'Healthy');

function Table({ columns, rows }) {
    if (!rows.length) return <small>No measurements in this window.</small>;
    return (
        <div className={styles.scroll}>
            <table>
                <thead>
                    <tr>
                        {columns.map((c) => (
                            <th key={c}>{c}</th>
                        ))}
                    </tr>
                </thead>
                <tbody>
                    {rows.map((fields, i) => (
                        <tr key={i}>
                            {fields.map((f, j) => (
                                <td key={j}>{f ?? '—'}</td>
                            ))}
                        </tr>
                    ))}
                </tbody>
            </table>
        </div>
    );
}

function Stats({ items }) {
    return (
        <dl className={styles.stats}>
            {Object.entries(items).map(([name, value]) => (
                <div key={name}>
                    <dt>{name}</dt>
                    <dd>{value ?? '—'}</dd>
                </div>
            ))}
        </dl>
    );
}

function Bars({ title, values }) {
    const max = Math.max(1, ...values.map((v) => v.value || 0));
    return (
        <div>
            <div className={styles.line}>
                <h3>{title}</h3>
                <small>Peak {Math.max(0, ...values.map((v) => v.value || 0)).toFixed(2)}</small>
            </div>
            <div className={styles.bars}>
                {values.map(({ value, label }, i) => (
                    <span key={i} title={label} role="img" aria-label={label}>
                        <i style={{ height: (100 * (value || 0)) / max + '%' }} />
                    </span>
                ))}
            </div>
            <div className={styles.line}>
                <small>{values[0]?.label}</small>
                <small>{values.at(-1)?.label}</small>
            </div>
        </div>
    );
}

function History({ view, kinds, title }) {
    const values = Array.from({ length: 24 }, (_, i) => {
        const selected = view.history.filter((h) => h.bucket === i && kinds.includes(h.kind));
        const value = selected.reduce((a, b) => a + b.calls, 0);
        return { value, label: when(view.start + ((view.now - view.start) * i) / 24) + ' · ' + value + ' calls' };
    });
    return <Bars title={title} values={values} />;
}

export function Insights({ view, tab, policy, onTrace }) {
    const { services, dependencies, databases, releases, runtime } = view;
    const count = services.reduce((sum, r) => sum + r.calls, 0);
    const failures = services.reduce((sum, r) => sum + r.failures, 0);
    const incoming = services.reduce((sum, r) => sum + r.requests, 0);
    if (tab === 'Overview')
        return (
            <section className={styles.card}>
                <h2>Performance overview</h2>
                <Stats
                    items={{
                        Services: services.length,
                        'Recorded spans': count,
                        'Failed spans': failures,
                        'Sampled requests / s': ((incoming * 1000) / (view.now - view.start)).toFixed(3),
                    }}
                />
                <History view={view} kinds={['server']} title="Sampled HTTP requests" />
                <Table
                    columns={['Service', 'Spans', 'Requests', 'Failures', 'Mean', 'p95', 'Retries']}
                    rows={services.map((s) => [
                        s.service,
                        s.calls,
                        s.requests,
                        s.failures,
                        ms(s.mean),
                        ms(s.p95),
                        s.retries,
                    ])}
                />
                <small>
                    Timing statistics include all recorded operations. Request rates depend on trace sampling.
                </small>
            </section>
        );
    if (tab === 'Service map')
        return (
            <section className={styles.card}>
                <h2>Observed dependencies</h2>
                <small>
                    Arrows follow the direction of calls or message delivery. Health reflects recorded failures.
                </small>
                {!dependencies.length && <p>Waiting for dependency spans.</p>}
                {dependencies.map((d, i) => {
                    const pair = d.kind === 'consume' ? [d.target, d.service] : [d.service, d.target];
                    return (
                        <div className={styles.edge} key={i}>
                            <strong>{pair[0]}</strong>
                            <span>
                                {d.kind} · {d.calls} calls
                                <i aria-hidden="true" />
                                <small className={d.failures ? styles.warn : styles.ok}>
                                    {health(d)} · {availability(d)} · p95 {ms(d.p95)}
                                </small>
                            </span>
                            <strong>{pair[1]}</strong>
                        </div>
                    );
                })}
            </section>
        );
    if (tab === 'Databases')
        return (
            <section className={styles.card}>
                <h2>Database performance</h2>
                <History view={view} kinds={['postgres', 'mongo']} title="Database operations" />
                <small>
                    Slow at {policy?.slow ?? 200} ms. Possible N+1 counts traces with five or more matching calls
                    under a parent.
                </small>
                <Table
                    columns={[
                        'Operation',
                        'Service',
                        'Database / Collection',
                        'Fingerprint',
                        'Calls',
                        'Slow',
                        'Failures',
                        'Possible N+1',
                        'Mean',
                        'p95',
                        'Slowest',
                    ]}
                    rows={databases.map((d) => [
                        d.operation,
                        d.service,
                        d.target,
                        d.fingerprint,
                        d.calls,
                        d.slow,
                        d.failures,
                        d.repeated,
                        ms(d.mean),
                        ms(d.p95),
                        <button onClick={() => onTrace(d.example)}>Trace</button>,
                    ])}
                />
            </section>
        );
    if (tab === 'Queues' || tab === 'External APIs') {
        const kinds = tab === 'Queues' ? ['publish', 'consume'] : ['http'];
        return (
            <section className={styles.card}>
                <h2>{tab === 'Queues' ? 'RabbitMQ deliveries' : 'Outgoing HTTP requests'}</h2>
                <History view={view} kinds={kinds} title="Operation frequency" />
                <Table
                    columns={[
                        'Service',
                        'Dependency',
                        'Kind',
                        'Calls',
                        'Failures',
                        'Success',
                        'Retries',
                        'Mean',
                        'p95',
                        ...(tab === 'Queues' ? ['Mean queue delay'] : []),
                    ]}
                    rows={dependencies
                        .filter((d) => kinds.includes(d.kind))
                        .map((d) => [
                            d.service,
                            d.target,
                            d.kind,
                            d.calls,
                            d.failures,
                            availability(d),
                            d.retries,
                            ms(d.mean),
                            ms(d.p95),
                            ...(tab === 'Queues' ? [ms(d.delay)] : []),
                        ])}
                />
            </section>
        );
    }
    if (tab === 'Runtime')
        return (
            <>
                {!runtime.length && <section className={styles.card}>Waiting for process measurements.</section>}
                {runtime.map(({ latest: r, samples, growth }) => (
                    <section key={r.instance} className={styles.card}>
                        <div className={styles.line}>
                            <h2>
                                {r.service} · {r.instance.slice(0, 8)}
                            </h2>
                            <small>
                                {when(r.start)} · {r.release}
                            </small>
                        </div>
                        {growth && (
                            <b>
                                Possible memory leak · Heap grew over six consecutive measurements. Inspect the
                                process.
                            </b>
                        )}
                        <Stats
                            items={{
                                'CPU (100% per core)': pct(r.cpu),
                                'Resident memory': mib(r.rss),
                                'Heap used': mib(r.heap),
                                'Max event loop delay': ms(r.eventLoop),
                                'GC time': ms(r.gcMs),
                                'GC cycles': r.gcCount,
                                'Requests / s': requests(r),
                                'Active connections': r.active,
                                'Idle connections': r.idle,
                                'Waiting for pool': r.waiting,
                            }}
                        />
                        <Bars
                            title="Heap used (MiB)"
                            values={samples.map((s) => ({
                                value: s.heap / 1048576,
                                label: when(s.start) + ' · ' + mib(s.heap),
                            }))}
                        />
                    </section>
                ))}
            </>
        );
    if (tab === 'Releases')
        return (
            <section className={styles.card}>
                <h2>Release comparison</h2>
                <small>
                    HTTP server latency by deployment. Change compares p95 with the next older release by last
                    observation for that service.
                </small>
                <Table
                    columns={[
                        'Service',
                        'Release',
                        'Version',
                        'Requests',
                        'Failures',
                        'Mean',
                        'p95',
                        'Change',
                        'Last seen',
                    ]}
                    rows={releases.map((r, i) => {
                        const prior = releases.slice(i + 1).find((s) => s.service === r.service);
                        return [
                            r.service,
                            r.release,
                            r.version,
                            r.calls,
                            r.failures,
                            ms(r.mean),
                            ms(r.p95),
                            prior?.p95 ? pct((100 * (r.p95 - prior.p95)) / prior.p95) : '—',
                            when(r.last),
                        ];
                    })}
                />
                <a href="/alerts">Configure an APM p95 regression alert for consecutive time windows</a>
            </section>
        );
    return null;
}

export function Telemetry({ policy, view, clientId, canManage }) {
    const cache = useQueryClient();
    const save = useMutation({
        mutationFn: (values) => api.patch('/apm/policy', values, { params: { clientId } }),
        onSuccess: () => cache.invalidateQueries({ queryKey: ['apm'] }),
    });
    if (!policy) return <p>Loading collection settings...</p>;
    return (
        <section className={styles.card}>
            <h2>Collector health</h2>
            <Stats
                items={{
                    'Stored spans': policy.used + ' / ' + policy.quota,
                    Accepted: policy.accepted,
                    Duplicates: policy.duplicates,
                    'Dropped spans': policy.dropped,
                    'Rejected batches': policy.rejected,
                    'Last processing delay': ms(policy.delay_ms),
                    'Last delivery': when(policy.last_delivery),
                }}
            />
            <small>
                Collector counters span the client lifetime. SDK counters below are per process, as of its latest
                sample in the selected window.
            </small>
            <Table
                columns={[
                    'Service',
                    'Process',
                    'Sent',
                    'Dropped',
                    'Rejected',
                    'Transport failures',
                    'Sampled out',
                    'Last report',
                ]}
                rows={view.runtime.map(({ latest: r }) => [
                    r.service,
                    r.instance.slice(0, 8),
                    r.stats?.sent,
                    r.stats?.dropped,
                    r.stats?.rejected,
                    r.stats?.failed,
                    r.stats?.sampledOut,
                    when(r.start),
                ])}
            />
            <h3>Collection settings</h3>
            <small>
                Reducing retention expires old data. New spans above the quota are dropped. Configure head sampling
                with PULSEWATCH_SAMPLE_RATE in the monitored process.
            </small>
            <form
                key={[policy.days, policy.quota, policy.slow].join('-')}
                onSubmit={(e) => {
                    e.preventDefault();
                    const input = new FormData(e.currentTarget);
                    save.mutate(Object.fromEntries([...input].map(([k, v]) => [k, Number(v)])));
                }}
            >
                {[
                    ['days', 'Retention days', 1, 30],
                    ['quota', 'Span quota', 100, 5000000],
                    ['slow', 'Slow query ms', 1, 60000],
                ].map(([name, label, min, max]) => (
                    <label key={name}>
                        {label}
                        <input
                            disabled={!canManage}
                            type="number"
                            min={min}
                            max={max}
                            name={name}
                            defaultValue={policy[name]}
                            required
                        />
                    </label>
                ))}
                {canManage && <button disabled={save.isPending}>Save settings</button>}
            </form>
            {save.isError && <p role="alert">Settings could not be saved.</p>}
            {save.isSuccess && <small role="status">Settings saved.</small>}
        </section>
    );
}
