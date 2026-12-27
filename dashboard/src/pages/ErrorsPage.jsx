import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { QUERY_KEYS } from '../constants';
import api, { clientApi } from '../api/api';
import { ErrorSummary, Frequency, ErrorSample } from '../components/ErrorDetails';
import styles from '../styles/modules/pages/ErrorsPage.module.scss';

const link = () => new URLSearchParams(globalThis.location?.search || '');
const ranges = { '1h': 'Last hour', '24h': 'Last 24 hours', '7d': 'Last 7 days', '30d': 'Last 30 days' };
const fields = { serviceName: 'Service', release: 'Release', version: 'Version', correlationId: 'Correlation ID' };
const load = async (path, params) => (await api.get('/errors' + path, { params })).data.data;
const refresh = { refetchInterval: 15000, retry: 1 };

export function ErrorsPage({ currentUser }) {
    const admin = currentUser?.role === 'super_admin';
    const [selected, setSelected] = useState(link().get('clientId') || '');
    const clients = useQuery({ queryKey: ['clients'], queryFn: () => clientApi.getClients(), enabled: admin });
    const choices = clients.data?.data || [];
    const clientId = admin ? selected || choices[0]?._id : undefined;
    const scope = clientId || currentUser?.clientId || currentUser?._id;
    return <div className={styles.page}>
        <div className={styles.line}>
            <div>
                <h1>Errors</h1>
                <small>Investigate exceptions and HTTP failures. Counts and dates reflect the selected filters.</small>
            </div>
            {admin && <label>Client
                <select value={clientId || ''} onChange={e => setSelected(e.target.value)}>
                    {choices.map(client => <option key={client._id} value={client._id}>{client.name}</option>)}
                </select>
            </label>}
        </div>
        {admin && !clientId ? <p>{clients.isError ? 'Unable to load clients.' : clients.isLoading ? 'Loading clients...' : 'No clients available.'}</p>
            : <Investigation key={scope} scope={scope} clientId={clientId} />}
    </div>;
}

function Investigation({ scope, clientId }) {
    const [filters, setFilters] = useState(() => link().get('correlationId') ? { range:'30d', correlationId:link().get('correlationId') } : { range: '24h' });
    const [page, setPage] = useState(1);
    const [selected, setSelected] = useState(link().get('group') || '');
    const queryClient = useQueryClient();
    const params = { ...filters, clientId };
    const prefix = [...QUERY_KEYS.ERRORS, scope];
    const list = useQuery({
        queryKey: [...prefix, 'list', filters, page], ...refresh,
        queryFn: () => load('', { ...params, page }),
    });
    const data = list.data;
    const group = data?.items.find(row => row.groupId === selected) || data?.items[0];
    const update = useMutation({
        mutationFn: ({ id, change }) => api.patch('/errors/' + id, change, { params: { clientId } }),
        onSuccess: () => queryClient.invalidateQueries({ queryKey: [...prefix, 'list'] }),
    });
    function apply(event) {
        event.preventDefault();
        const values = Object.fromEntries(new FormData(event.currentTarget));
        for (const name of Object.keys(fields)) values[name] = values[name].trim();
        setFilters(values);
        setPage(1);
        setSelected('');
    }
    return <>
        <form className={styles.filters} onSubmit={apply}>
            <label>Time range
                <select name="range" defaultValue={filters.range}>
                    {Object.entries(ranges).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
                </select>
            </label>
            <label>Category
                <select name="category">
                    <option value="">All categories</option>
                    {['Exception','Database','Server HTTP','Client HTTP'].map(key => <option key={key}>{key}</option>)}
                </select>
            </label>
            {Object.entries(fields).map(([name, label]) => <label key={name}>{label}
                <input name={name} defaultValue={filters[name] || ""} placeholder="Exact match" maxLength={255} />
            </label>)}
            <div className={styles.actions}>
                <button type="submit">Apply filters</button>
                <button type="button" onClick={event => { const form = event.currentTarget.form; form.reset(); form.elements.range.value = "24h"; for (const key of Object.keys(fields)) form.elements[key].value = ""; setFilters({ range: '24h' }); setPage(1); setSelected(''); }}>Reset</button>
            </div>
        </form>
        {list.isError && <p role="alert">Could not load errors. Check your analytics access or retry.</p>}
        {list.isLoading && <p>Loading error groups...</p>}
        {data && <div className={styles.columns}>
            <div className={styles.panel}>
                <div className={styles.line}>
                    <h2>{data.groups} {data.groups === 1 ? 'group' : 'groups'}</h2>
                    <small>{data.occurrences} {data.occurrences === 1 ? 'occurrence' : 'occurrences'}</small>
                </div>
                <div className={styles.groups}>
                    {data.items.map(row => <button key={row.groupId} aria-pressed={group.groupId === row.groupId}
                        onClick={() => setSelected(row.groupId)}>
                        <span className={styles.line}><strong>{row.latest.name}</strong><span className={styles.badge}>{row.occurrences}</span></span>
                        <code>{row.latest.method} {row.latest.route}</code>
                        <small>{row.latest.serviceName} · {row.status} · {new Date(row.lastSeen).toLocaleString()}</small>
                    </button>)}
                    {!group && <p>No errors on this page. Try a broader filter or time range.</p>}
                </div>
                {(page > 1 || data.groups > data.pageSize) && <div className={styles.line}>
                    <button disabled={page === 1} onClick={() => setPage(page - 1)}>Previous</button>
                    <small>Page {page}</small>
                    <button disabled={page * data.pageSize >= data.groups} onClick={() => setPage(page + 1)}>Next</button>
                </div>}
            </div>
            {group && <div className={styles.panel}>
                <ErrorSummary group={group} members={data.members} editable={data.canManage && !update.isPending}
                    onChange={change => update.mutate({ id: group.groupId, change })} />
                {update.isError && <p role="alert">Could not update this error. Check permissions and try again.</p>}
                <Occurrences key={group.groupId} groupId={group.groupId} params={params} prefix={prefix} />
            </div>}
        </div>}
    </>;
}

function Occurrences({ groupId, params, prefix }) {
    const [eventId, setEventId] = useState('');
    const detail = useQuery({
        queryKey: [...prefix, 'detail', groupId, params], ...refresh,
        queryFn: () => load('/' + groupId, params),
    });
    const samples = detail.data?.samples || [];
    const sample = samples.find(item => item.eventId === eventId) ||
        samples.find(item => item.spanId === link().get('span')) || samples[0];
    const id = sample?.correlationId;
    const linked = useQuery({
        queryKey: [...prefix, 'requests', id], enabled: Boolean(id), ...refresh,
        queryFn: () => load('/requests/' + encodeURIComponent(id), { clientId: params.clientId }),
    });
    if (detail.isError) return <p role="alert">Could not load this group in the selected window.</p>;
    if (!sample) return <p>Loading occurrences...</p>;
    return <>
        <Frequency detail={detail.data} />
        <label>Recent occurrences (up to 30)
            <select value={sample.eventId} onChange={e => setEventId(e.target.value)}>
                {samples.map(item => <option key={item.eventId} value={item.eventId}>
                    {new Date(item.timestamp).toLocaleString()} · {item.correlationId}
                </option>)}
            </select>
        </label>
        {sample.traceId && <a href={'/apm?' + new URLSearchParams({trace:sample.traceId,span:sample.spanId,
            ...(params.clientId && {clientId:params.clientId})})}>Open trace waterfall</a>}
        <ErrorSample sample={sample} requests={linked.data} loading={linked.isLoading} failed={linked.isError} />
    </>;
}
