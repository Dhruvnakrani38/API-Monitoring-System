import { Card, CardContent } from './ui';
import { TrendingUp, Clock, AlertTriangle, CheckCircle2, Layers, Zap, Gauge, ShieldCheck } from 'lucide-react';
import panel from '../styles/modules/pages/PageComponents.module.scss';
import styles from '../styles/modules/StatsGrid.module.scss';

// Ye component summary metrics ko icon aur progress styling wale cards mein badalta hai.
function StatsGrid({ stats }) {
    if (!stats) return <p role="status" className={panel.slaBanner}>Dashboard statistics are unavailable.</p>;
    if (!stats.totalHits) return <p role="status" className={panel.slaBanner}>
        {stats.sla?.status === 'unavailable' ? 'Measurements are unavailable.' : 'No requests in this range.'}
    </p>;
    const measured = stats.percentiles && ['compliant', 'breached'].includes(stats.sla?.status)
        && Number.isFinite(stats.sla.uptimePercentage) && Number.isFinite(stats.sla.latencyCompliancePercentage);
    const successRate = 100 - stats.errorRate;

    // Har metric ke liye display value, icon aur color classes taiyar karo.
    const statCards = [
        {
            title: 'Total Hits',
            value: stats.totalHits.toLocaleString(),
            subtitle: 'Last 24 hours',
            icon: TrendingUp,
            gradientClass: styles.gradientBlue,
            bgClass: styles.bgBlue,
            textClass: styles.textBlue,
            progressClass: styles.progressBlue,
        },
        {
            title: 'Average Latency',
            value: `${stats.avgLatency.toFixed(2)} ms`,
            subtitle: 'Response time',
            icon: Clock,
            gradientClass: styles.gradientPurple,
            bgClass: styles.bgPurple,
            textClass: styles.textPurple,
            progressClass: styles.progressPurple,
        },
        {
            title: 'Error Rate',
            value: `${stats.errorRate.toFixed(1)}%`,
            subtitle: `${stats.errorHits.toLocaleString()} errors`,
            icon: AlertTriangle,
            gradientClass: styles.gradientRed,
            bgClass: styles.bgRed,
            textClass: styles.textRed,
            progressClass: styles.progressRed,
        },
        {
            title: 'Success Rate',
            value: `${successRate.toFixed(1)}%`,
            subtitle: `${stats.successHits.toLocaleString()} success`,
            icon: CheckCircle2,
            gradientClass: styles.gradientGreen,
            bgClass: styles.bgGreen,
            textClass: styles.textGreen,
            progressClass: styles.progressGreen,
        },
        ...(measured ? [{
            title: 'P95 Tail Latency',
            value: `${stats.percentiles.p95.toFixed(1)} ms`,
            subtitle: `P99: ${stats.percentiles.p99.toFixed(1)}ms · P50: ${stats.percentiles.p50.toFixed(1)}ms`,
            icon: Gauge,
            gradientClass: styles.gradientPurple,
            bgClass: styles.bgPurple,
            textClass: styles.textPurple,
            progressClass: styles.progressPurple,
        },
        {
            title: 'SLA Availability',
            value: `${stats.sla.uptimePercentage.toFixed(2)}%`,
            subtitle: `Target: ${stats.sla?.targetUptime ?? 99.9}% (${stats.sla.isUptimeCompliant ? 'Meeting SLA' : 'Breached'})`,
            icon: ShieldCheck,
            gradientClass: stats.sla.isUptimeCompliant ? styles.gradientGreen : styles.gradientRed,
            bgClass: stats.sla.isUptimeCompliant ? styles.bgGreen : styles.bgRed,
            textClass: stats.sla.isUptimeCompliant ? styles.textGreen : styles.textRed,
            progressClass: stats.sla.isUptimeCompliant ? styles.progressGreen : styles.progressRed,
        }] : []),
        {
            title: 'Unique Services',
            value: stats.uniqueServices,
            subtitle: 'Active services',
            icon: Layers,
            gradientClass: styles.gradientIndigo,
            bgClass: styles.bgIndigo,
            textClass: styles.textIndigo,
            progressClass: styles.progressIndigo,
        },
        {
            title: 'Unique Endpoints',
            value: stats.uniqueEndpoints,
            subtitle: 'API endpoints',
            icon: Zap,
            gradientClass: styles.gradientYellow,
            bgClass: styles.bgYellow,
            textClass: styles.textYellow,
            progressClass: styles.progressYellow,
        },
    ];

    return (
        <>
        <div className={styles.container}>
            {/* Configured metrics ko individual cards mein render karo. */}
            {statCards.map((stat) => {
                const Icon = stat.icon;
                return (
                    <Card
                        key={stat.title}
                        className={styles.statCard}
                        style={{ animationDelay: `${statCards.indexOf(stat) * 100}ms` }}
                    >
                        <CardContent className={styles.cardContent}>
                            <div className={styles.contentLayout}>
                                <div className={styles.textContent}>
                                    <p className={styles.title}>
                                        {stat.title}
                                    </p>
                                    <h3 className={`${styles.value} ${stat.gradientClass}`}>
                                        {stat.value}
                                    </h3>
                                    <p className={styles.subtitle}>
                                        {stat.subtitle}
                                    </p>
                                </div>
                                <div className={`${styles.iconContainer} ${stat.bgClass}`}>
                                    <Icon className={stat.textClass} />
                                </div>
                            </div>

                            <div className={`${styles.progressBar} ${stat.progressClass}`} />
                        </CardContent>
                    </Card>
                );
            })}
        </div>
        {measured ? (
                <div className={panel.slaBanner}>
                    <div className={panel.slaItem}>
                        <span className={panel.slaLabel}>Uptime SLA Compliance</span>
                        <div className={panel.slaValueRow}>
                            <span className={panel.slaValue}>{stats.sla.uptimePercentage.toFixed(2)}%</span>
                            <span className={`${panel.slaBadge} ${stats.sla.isUptimeCompliant ? panel.badgeSuccess : panel.badgeDanger}`}>
                                {stats.sla.isUptimeCompliant ? `Meeting ${stats.sla?.targetUptime ?? 99.9}% Target` : 'SLA Breached'}
                            </span>
                        </div>
                    </div>
                    <div className={panel.slaDivider} />
                    <div className={panel.slaItem}>
                        <span className={panel.slaLabel}>Latency SLA (≤ 500ms)</span>
                        <div className={panel.slaValueRow}>
                            <span className={panel.slaValue}>{stats.sla.latencyCompliancePercentage.toFixed(1)}%</span>
                            <span className={`${panel.slaBadge} ${stats.sla.isLatencyCompliant ? panel.badgeSuccess : panel.badgeDanger}`}>
                                {stats.sla.isLatencyCompliant ? 'Compliant' : 'High Latency'}
                            </span>
                        </div>
                    </div>
                    <div className={panel.slaDivider} />
                    <div className={panel.slaItem}>
                        <span className={panel.slaLabel}>Latency Percentiles</span>
                        <div className={panel.percentilesRow}>
                            <span title="Median response time">P50: <b>{stats.percentiles.p50.toFixed(1)}ms</b></span>
                            <span title="90% of requests faster than">P90: <b>{stats.percentiles.p90.toFixed(1)}ms</b></span>
                            <span title="95% of requests faster than">P95: <b>{stats.percentiles.p95.toFixed(1)}ms</b></span>
                            <span title="Worst 1% of requests">P99: <b>{stats.percentiles.p99.toFixed(1)}ms</b></span>
                        </div>
                    </div>
                </div>
            ) : (
                <p role="status" className={panel.slaBanner}>
                    {stats.sla?.status === 'no_data'
                        ? 'No samples for SLA or latency percentiles in this range.'
                        : 'SLA and latency percentiles are unavailable.'}
                </p>
            )}
        </>
    );
}

export default StatsGrid;
