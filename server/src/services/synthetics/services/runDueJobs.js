// Keep capacity for other due jobs while slow requests are still in flight.
const active = new WeakMap();
const concurrency = 5;

export async function runDueJobs(repository, run) {
    const available = concurrency - (active.get(repository) ?? 0);
    if (available <= 0) return;
    // Reserve capacity before waiting on SQL so a slow poll cannot start another batch.
    active.set(repository, concurrency);
    let jobs = [];
    try {
        jobs = await repository.due(available);
    } finally {
        active.set(repository, active.get(repository) - available + jobs.length);
    }
    const results = await Promise.allSettled(jobs.map(async job => {
        try {
            await run(job);
        } finally {
            active.set(repository, active.get(repository) - 1);
        }
    }));
    const failures = results.filter(result => result.status === 'rejected');
    if (failures.length) throw new AggregateError(failures.map(f => f.reason), 'Scheduled jobs failed');
}
