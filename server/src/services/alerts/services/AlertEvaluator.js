const compare = (value, operator, threshold) => ({
    '>': value > threshold,
    '>=': value >= threshold,
    '<': value < threshold,
    '<=': value <= threshold,
}[operator]);

export class AlertEvaluator {
    constructor({ alertRepository, apiHitRepository, logger, regression }) {
        this.regression = regression;
        this.alertRepository = alertRepository;
        this.apiHitRepository = apiHitRepository;
        this.logger = logger;
    }

    async evaluateAll() {
        let success = true;
        try {
            const rules = await this.alertRepository.listEnabledRules();
            for (const rule of rules) {
                try {
                    await this.evaluateRule(rule);
                } catch (err) {
                    success = false;
                    this.logger?.error?.(`Failed to evaluate alert rule ${rule.id}:`, err);
                }
            }
        } catch (err) {
            success = false;
            this.logger?.error?.('Failed to fetch enabled alert rules:', err);
        }
        return success;
    }

    async evaluateRule(rule) {
        if (rule.metric === 'apm_regression') {
            const delta = await this.regression(rule);
            if (delta == null) return;
            return this.transition(rule, delta);
        }
        const metric = await this.apiHitRepository.getAlertWindowMetric(rule);
        const total = Number(metric.total_hits) || 0;
        const errors = Number(metric.error_hits) || 0;
        const value = rule.metric === 'error_rate'
            ? (total ? (errors / total) * 100 : 0)
            : rule.metric === 'error_count'
                ? errors
                : rule.metric === 'avg_latency'
                    ? Number(metric.avg_latency) || 0
                    : total === 0 ? 1 : 0;
        return this.transition(rule, value);
    }

    async transition(rule, value) {
        const breached = compare(value, rule.operator, Number(rule.threshold));
        const openIncident = await this.alertRepository.findOpenIncident(rule.id);
        const message = `${rule.name}: ${rule.metric} is ${value.toFixed(2)} (threshold ${rule.operator} ${rule.threshold})`;

        // PostgreSQL records the notification in the same transaction as the transition.
        if (breached && !openIncident) {
            await this.alertRepository.openIncident(rule, value, message);
        } else if (breached) {
            await this.alertRepository.touchIncident(openIncident.id, value, message);
        } else if (openIncident) {
            await this.alertRepository.resolveIncident(openIncident.id);
        }
    }
}
