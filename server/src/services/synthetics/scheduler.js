export function startScheduler({ syntheticService, journeyService }, logger) {
    const tick = () => {
        for (const service of [syntheticService, journeyService]) {
            service.runDue().catch(error => logger.error('Scheduled monitoring failed', error));
        }
    };
    tick();
    const timer = setInterval(tick, 1000);
    return () => clearInterval(timer);
}
