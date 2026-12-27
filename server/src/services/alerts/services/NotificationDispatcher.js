import { authorizeTarget } from '../../../shared/utils/outboundPolicy.js';
export class NotificationDispatcher {
    constructor() {
        this.timeoutMs = 5000;
    }

    async postJson(targetUrl, payload, deliveryId) {
        try {
            authorizeTarget(targetUrl, 'POST', true);
        } catch {
            return { success: false, statusCode: 403 };
        }
        try {
            const response = await fetch(targetUrl, {
                method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(this.timeoutMs),
                headers: {
                    'Content-Type': 'application/json',
                    'User-Agent': 'PulseWatch-Alert-Notifier/1.0',
                    ...(deliveryId && { 'Idempotency-Key': deliveryId }),
                },
                body: JSON.stringify(payload),
            });
            await response.body?.cancel().catch(() => {});
            return { success: response.ok, statusCode: response.status };
        } catch {
            return { success: false, error: 'Notification request failed' };
        }
    }

    async sendSlack(webhookUrl, { rule, incident, status = 'triggered', deliveryId }) {
        if (!webhookUrl) return;
        const isResolved = status === 'resolved';
        const color = isResolved ? '#2ecc71' : (rule.severity === 'critical' ? '#e74c3c' : '#f39c12');
        const icon = isResolved ? '🟢' : (rule.severity === 'critical' ? '🚨' : '⚠️');
        const title = isResolved ? `[RESOLVED] ${rule.name}` : `[ALERT] ${rule.name}`;

        const payload = {
            attachments: [
                {
                    color,
                    blocks: [
                        {
                            type: 'header',
                            text: { type: 'plain_text', text: `${icon} ${title}`, emoji: true }
                        },
                        {
                            type: 'section',
                            fields: [
                                { type: 'mrkdwn', text: `*Metric:*\n\`${rule.metric}\`` },
                                { type: 'mrkdwn', text: `*Severity:*\n\`${rule.severity?.toUpperCase() || 'WARNING'}\`` },
                                { type: 'mrkdwn', text: `*Condition:*\n${rule.operator} ${rule.threshold}` },
                                { type: 'mrkdwn', text: `*Service:*\n${rule.service_name || rule.serviceName || 'All Services'}` },
                            ]
                        },
                        {
                            type: 'section',
                            text: { type: 'mrkdwn', text: `*Details:* ${incident?.message || (isResolved ? 'Metric recovered below threshold' : 'Threshold exceeded')}` }
                        },
                        {
                            type: 'context',
                            elements: [
                                { type: 'mrkdwn', text: `PulseWatch Monitoring | Timestamp: <!date^${Math.floor(Date.now() / 1000)}^{date_num} {time_secs}|${new Date().toISOString()}>` }
                            ]
                        }
                    ]
                }
            ]
        };

        return this.postJson(webhookUrl, payload, deliveryId);
    }

    /**
     * Dispatch rich embed alert to Discord Webhook
     */
    async sendDiscord(webhookUrl, { rule, incident, status = 'triggered', deliveryId }) {
        if (!webhookUrl) return;
        const isResolved = status === 'resolved';
        const color = isResolved ? 0x2ecc71 : (rule.severity === 'critical' ? 0xe74c3c : 0xf39c12);
        const title = isResolved ? `🟢 [RESOLVED] ${rule.name}` : `🚨 [ALERT] ${rule.name}`;

        const payload = {
            embeds: [
                {
                    title,
                    description: incident?.message || (isResolved ? 'Metric has returned to normal levels.' : 'Alert threshold breached.'),
                    color,
                    fields: [
                        { name: 'Metric', value: `\`${rule.metric}\``, inline: true },
                        { name: 'Condition', value: `${rule.operator} ${rule.threshold}`, inline: true },
                        { name: 'Severity', value: rule.severity?.toUpperCase() || 'WARNING', inline: true },
                        { name: 'Service', value: rule.service_name || rule.serviceName || 'All Services', inline: true },
                        { name: 'Endpoint', value: rule.endpoint || 'All Endpoints', inline: true },
                        { name: 'Status', value: isResolved ? 'Resolved' : 'Active Incident', inline: true }
                    ],
                    footer: { text: 'PulseWatch API Monitoring' },
                    timestamp: new Date().toISOString()
                }
            ]
        };

        return this.postJson(webhookUrl, payload, deliveryId);
    }

    /**
     * Dispatch generic JSON webhook payload
     */
    async sendWebhook(webhookUrl, { rule, incident, status = 'triggered', deliveryId }) {
        if (!webhookUrl) return;

        const payload = {
            event: status === 'resolved' ? 'alert.resolved' : 'alert.triggered',
            timestamp: new Date().toISOString(),
            rule: {
                id: rule.id,
                name: rule.name,
                metric: rule.metric,
                operator: rule.operator,
                threshold: rule.threshold,
                severity: rule.severity,
                serviceName: rule.service_name || rule.serviceName,
                endpoint: rule.endpoint,
            },
            incident: incident ? {
                id: incident.id,
                status: incident.status,
                value: incident.value,
                message: incident.message,
                openedAt: incident.opened_at,
                lastSeenAt: incident.last_seen_at
            } : null
        };

        return this.postJson(webhookUrl, payload, deliveryId);
    }

    async drain(repository) {
        const jobs = await repository.claimNotifications();
        await Promise.all(jobs.map(async job => {
            const { rule, incident, transition: status, channel } = job;
            const method = { slack: 'sendSlack', discord: 'sendDiscord', webhook: 'sendWebhook' }[channel];
            const target = channel === 'webhook' ? rule.webhook_url : rule[channel + '_webhook_url'];
            const deliveryId = ['pulsewatch', rule.client_id, job.id].join('-');
            const result = target && rule.enabled
                ? await this[method](target, { rule, incident, status, deliveryId })
                : { success: false, statusCode: 410 };
            const code = result.statusCode;
            const permanent = code >= 300 && code < 500 && ![408, 425, 429].includes(code);
            await repository.finishNotification(job, result.success, code ?? null, permanent);
        }));
    }

    start(repository, logger, onPoll = () => {}) {
        let running = false;
        const poll = async () => {
            if (running) return;
            running = true;
            try {
                await this.drain(repository);
                onPoll();
            } catch (error) {
                logger.error('Notification polling failed', { code: error.code });
            } finally {
                running = false;
            }
        };
        const timer = setInterval(poll, 1000);
        void poll();
        return () => clearInterval(timer);
    }
}
