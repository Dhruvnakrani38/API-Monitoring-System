// Run from an independent monitoring host. Exit 1 on outage, 2 for a backlog warning.
try {
    const response = await fetch(new URL('/ready', process.argv[2]), {
        redirect: 'error', signal: AbortSignal.timeout(5000),
    });
    const { ready, checks } = await response.json();
    if (!response.ok || !ready) throw new Error();
    const { mongoDB, postgreSQL, rabbitMQ, processor } = checks;
    if (rabbitMQ.deadLetters || postgreSQL.failedNotifications || mongoDB.pendingSummaryAgeMs > 60000 ||
        postgreSQL.oldestOverdueMs > 60000 || rabbitMQ.observedBacklogMs > 60000 ||
        (rabbitMQ.depth && processor.lastDeliveryLagMs > 60000)) {
        console.error('Monitoring backlog or failed deliveries');
        process.exitCode = 2;
    } else {
        console.log('Ready');
    }
} catch {
    console.error('Monitoring service unavailable');
    process.exitCode = 1;
}
