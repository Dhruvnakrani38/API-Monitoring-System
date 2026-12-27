import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import api, { clientApi } from '../api/api';
import { tabs, Insights, Telemetry } from '../components/ApmInsights';
import { ms, TraceWaterfall } from '../components/TraceWaterfall';
import styles from '../styles/modules/pages/ApmPage.module.scss';

const load = async (route, params) => (await api.get('/apm/' + route, { params })).data.data;
const query = { refetchInterval: 15000, retry: 1 };
const ranges = { '15m': '15 minutes', '1h': '1 hour', '24h': '24 hours', '7d': '7 days', '30d': '30 days' };

export function ApmPage({ currentUser }) {
    const search = new URLSearchParams(globalThis.location?.search);
    const admin = currentUser.role === 'super_admin';
    const [selected, setClient] = useState(search.get('clientId') || '');
    const clients = useQuery({ queryKey: ['clients'], queryFn: () => clientApi.getClients(), enabled: admin });
    const options = clients.data?.data || [];
    const clientId = admin ? selected || options[0]?._id : undefined;
    return (
        <div className={styles.page}>
            <header className={styles.line}>
                <div>
                    <h1>Application performance</h1>
                    <small>Explore request paths, dependencies and runtime health.</small>
                </div>
                {admin && (
                    <label>
                        Client
                        <select value={clientId || ''} onChange={(e) => setClient(e.target.value)}>
                            {options.map((c) => (
                                <option key={c._id} value={c._id}>
                                    {c.name}
                                </option>
                            ))}
                        </select>
                    </label>
                )}
            </header>
            {admin && !clientId ? (
                <p>Select an active client to continue.</p>
            ) : (
                <Workspace
                    key={clientId || currentUser.clientId}
                    clientId={clientId}
                    search={search}
                    canManage={admin || currentUser.role === 'client_admin'}
                />
            )}
        </div>
    );
}

function Workspace({ clientId, search, canManage }) {
    const [range, setRange] = useState('1h');
    const [service, setService] = useState('');
    const [selected, setSelected] = useState(search.get('trace') || '');
    const [tab, setTab] = useState(selected ? 'Traces' : 'Overview');
    const params = { clientId, range, service };
    const report = useQuery({
        ...query,
        queryKey: ['apm', 'overview', params],
        queryFn: () => load('overview', params),
        enabled: tab !== 'Traces',
    });
    const policy = useQuery({
        ...query,
        queryKey: ['apm', 'policy', clientId],
        queryFn: () => load('policy', { clientId }),
    });
    function resetSelection() {
        setSelected('');
    }
    return (
        <>
            <div className={styles.controls}>
                <label>
                    Time range
                    <select
                        value={range}
                        onChange={(e) => {
                            setRange(e.target.value);
                            resetSelection();
                        }}
                    >
                        {Object.entries(ranges).map(([key, val]) => (
                            <option key={key} value={key}>
                                {val}
                            </option>
                        ))}
                    </select>
                </label>
                <form
                    onSubmit={(e) => {
                        e.preventDefault();
                        setService(e.currentTarget.elements.service.value.trim());
                        resetSelection();
                    }}
                >
                    <label>
                        Service
                        <input placeholder="All services" name="service" />
                    </label>
                    <button>Apply</button>
                </form>
            </div>
            {policy.isError && <p role="alert">Unable to load APM. Check your analytics permissions.</p>}
            <nav aria-label="APM views">
                {tabs.map((name) => (
                    <button key={name} aria-pressed={name === tab} onClick={() => setTab(name)}>
                        {name}
                    </button>
                ))}
            </nav>
            {tab === 'Traces' ? (
                <Explorer
                    key={range + service}
                    params={params}
                    selected={selected}
                    select={setSelected}
                    focus={search.get('span')}
                    slow={policy.data?.slow}
                />
            ) : report.isError ? (
                <p role="alert">Unable to load performance data.</p>
            ) : !report.data ? (
                <p>Loading measurements...</p>
            ) : tab === 'Telemetry' ? (
                <Telemetry view={report.data} clientId={clientId} policy={policy.data} canManage={canManage} />
            ) : (
                <Insights
                    view={report.data}
                    tab={tab}
                    policy={policy.data}
                    onTrace={(id) => {
                        setSelected(id);
                        setTab('Traces');
                    }}
                />
            )}
        </>
    );
}

function Explorer({ params, selected, select, focus, slow }) {
    const [filters, setFilters] = useState({});
    const [page, setPage] = useState(1);
    const list = useQuery({
        ...query,
        queryKey: ['apm', 'traces', params, filters, page],
        queryFn: () => load('traces', { ...params, ...filters, page }),
    });
    const items = list.data?.items || [];
    const id = selected || items[0]?.trace_id;
    const detail = useQuery({
        ...query,
        enabled: Boolean(id),
        queryKey: ['apm', 'trace', params.clientId, id],
        queryFn: () => load('traces/' + encodeURIComponent(id), { clientId: params.clientId }),
    });
    function apply(e) {
        e.preventDefault();
        setFilters(Object.fromEntries(new FormData(e.currentTarget)));
        setPage(1);
        select('');
    }
    return (
        <>
            <section className={styles.card}>
                <div className={styles.line}>
                    <h2>Trace explorer</h2>
                    <small>Latest first · Updates every 15 seconds</small>
                </div>
                <form onSubmit={apply}>
                    <label>
                        Trace ID
                        <input name="id" placeholder="32 hex characters" pattern="[0-9a-f]{32}" />
                    </label>
                    <label>
                        Operation
                        <input name="name" placeholder="Filter by path" />
                    </label>
                    <label>
                        Result
                        <select name="status">
                            <option value="">All results</option>
                            <option value="failed">Failed</option>
                            <option value="ok">Successful</option>
                        </select>
                    </label>
                    <label>
                        Minimum ms
                        <input name="duration" type="number" min="0" step="any" />
                    </label>
                    <button type="submit">Search</button>
                    <button
                        type="reset"
                        onClick={() => {
                            setFilters({});
                            setPage(1);
                            select('');
                        }}
                    >
                        Reset
                    </button>
                </form>
                {list.isError ? (
                    <p role="alert">Unable to search traces.</p>
                ) : list.isLoading ? (
                    <p>Loading traces...</p>
                ) : (
                    !items.length && (
                        <p>No traces in this window. Check the service filter or expand the time range.</p>
                    )
                )}
                <div className={styles.list}>
                    {items.map((item) => (
                        <button
                            key={item.trace_id}
                            onClick={() => select(item.trace_id)}
                            aria-pressed={item.trace_id === id}
                        >
                            <span>
                                <strong>
                                    {item.root.method}{' '}
                                    {item.root.type === 'http' ? item.root.target : item.root.name}
                                </strong>
                                <small>
                                    {item.root.service} · {item.trace_id.slice(0, 12)}
                                </small>
                            </span>
                            <span>{new Date(item.started).toLocaleString()}</span>
                            <span>{item.spans} spans</span>
                            <strong>{ms(item.elapsed)}</strong>
                            <span className={item.failed ? styles.warn : styles.ok}>
                                {item.failed ? 'Failed' : item.failed_spans ? 'OK with errors' : 'OK'}
                            </span>
                        </button>
                    ))}
                </div>
                {(page > 1 || list.data?.more) && (
                    <div className={styles.line}>
                        <button
                            disabled={page === 1}
                            onClick={() => {
                                setPage(page - 1);
                                select('');
                            }}
                        >
                            Previous
                        </button>
                        Page {page}
                        <button
                            disabled={!list.data?.more}
                            onClick={() => {
                                setPage(page + 1);
                                select('');
                            }}
                        >
                            Next
                        </button>
                    </div>
                )}
            </section>
            {detail.isError ? (
                <p role="alert">Trace unavailable. It may have expired or may still be arriving.</p>
            ) : (
                detail.data && (
                    <TraceWaterfall
                        key={id}
                        trace={detail.data}
                        focus={focus}
                        slow={slow}
                        clientId={params.clientId}
                    />
                )
            )}
        </>
    );
}
