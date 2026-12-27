import { useState } from 'react';
import styles from '../styles/modules/pages/ErrorsPage.module.scss';

const date = value => new Date(value).toLocaleString();

export function ErrorSummary({ group, members, editable, onChange }) {
    const unavailable = group.assigneeId && !members.some(user => user._id === group.assigneeId);
    return <>
        <div className={styles.line}>
            <h2>{group.latest.name}</h2>
            <span className={styles.badge}>{group.latest.category}</span>
        </div>
        <div className={styles.fields}>
            <label>Status
                <select disabled={!editable} value={group.status} onChange={e => onChange({ status: e.target.value })}>
                    <option value="open">Open</option>
                    <option value="investigating">Investigating</option>
                    <option value="resolved">Resolved</option>
                </select>
            </label>
            <label>Assigned to
                <select disabled={!editable} value={group.assigneeId || ''}
                    onChange={e => onChange({ assigneeId: e.target.value || null })}>
                    <option value="">Unassigned</option>
                    {unavailable && <option value={group.assigneeId} disabled>Member unavailable</option>}
                    {members.map(user => <option key={user._id} value={user._id}>{user.username}</option>)}
                </select>
            </label>
        </div>
        <dl className={styles.metrics}>
            <div><dt>Occurrences</dt><dd>{group.occurrences}</dd></div>
            <div><dt>Affected users</dt><dd>{group.affectedUsers}</dd></div>
            <div><dt>First seen</dt><dd>{date(group.firstSeen)}</dd></div>
            <div><dt>Last seen</dt><dd>{date(group.lastSeen)}</dd></div>
        </dl>
        {group.unidentified > 0 && <small>{group.unidentified} {group.unidentified === 1 ? 'occurrence has' : 'occurrences have'} no user ID. Only known users are counted.</small>}
    </>;
}

export function Frequency({ detail }) {
    const { frequency, start, bucketMs } = detail;
    const peak = Math.max(...frequency, 1);
    const [selected, setSelected] = useState(null);
    const bucket = selected ?? frequency.indexOf(peak);
    const when = i => date(Date.parse(start) + bucketMs * i);
    const description = i => when(i) + ' to ' + when(i + 1) + ' · ' + frequency[i] + (frequency[i] === 1 ? ' error' : ' errors');
    return <section>
        <h3>Frequency</h3>
        <div className={styles.chart} role="group" aria-label="Errors by time interval">
            {frequency.map((count, i) => <button key={i} title={description(i)} aria-label={description(i)}
                aria-pressed={i === bucket} onClick={() => setSelected(i)} onMouseEnter={() => setSelected(i)}>
                <span style={{ height: (count * 100 / peak) + '%' }} />
            </button>)}
        </div>
        <small>{description(bucket)}</small>
        <h3>Top releases</h3>
        <div className={styles.tags}>
            {detail.releases.map(({ _id, count }, i) => <span key={i}>
                {_id.release || 'Unknown release'} / {_id.version || 'Unknown version'} · {count}
            </span>)}
        </div>
    </section>;
}

export function ErrorSample({ sample, requests, loading, failed }) {
    return <section>
        <div className={styles.line}>
            <strong>{sample.statusCode} · {sample.serviceName}</strong>
            <code>{sample.method} {sample.route}</code>
        </div>
        <small>{[sample.database, sample.reason, sample.code, sample.release, sample.version].filter(Boolean).join(' · ')}</small>
        <p className={styles.message}>{sample.message}</p>
        <h3>Stack trace</h3>
        {sample.frames?.length ? <ol className={styles.trace}>
            {sample.frames.map((frame, i) => <li key={i}>
                <code>{frame.function || '(anonymous)'} · {frame.file}:{frame.line}:{frame.column}</code>
            </li>)}
        </ol> : <small>No stack frames supplied for this occurrence.</small>}
        <h3>Correlation ID</h3>
        <code className={styles.id}>{sample.correlationId}</code>
        <h3>Related requests</h3>
        <small>First 100 retained requests with this ID, across all services.</small>
        {failed ? <p role="alert">Could not load related requests.</p> : loading ? <p>Loading requests...</p> :
            <ol className={styles.trace}>
                {requests?.map(row => <li key={row.eventId} aria-current={row.eventId === sample.eventId}>
                    <strong>{row.statusCode} · {row.serviceName}</strong> <code>{row.method} {row.endpoint}</code>
                    <div><small>{date(row.timestamp)} · {row.latencyMs} ms</small></div>
                </li>)}
            </ol>}
    </section>;
}
