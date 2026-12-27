// Read-only inventory of enabled local jobs. Print identifiers only.
import pg from 'pg';
import { authorizeTarget } from '../src/shared/utils/outboundPolicy.js';
if (process.env.PW_LOCAL_ONLY !== '1' || new URL(process.env.DATABASE_URL).hostname !== 'postgres') {
    throw new Error('Run inside the local stack');
}
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
try {
    const { rows } = await pool.query(`
        SELECT 'check' AS kind,id,url,method,headers,body FROM synthetic_checks WHERE enabled
        UNION ALL SELECT 'step',s.id,s.url,s.method,s.headers,s.body FROM synthetic_journeys j
          LEFT JOIN synthetic_journey_steps s ON j.id=s.journey_id WHERE j.enabled
        UNION ALL SELECT 'hook',id,d.url,'POST',NULL,NULL FROM alert_rules r CROSS JOIN LATERAL
          (VALUES(r.webhook_url),(r.discord_webhook_url),(r.slack_webhook_url)) d(url)
          WHERE r.enabled AND NULLIF(d.url,'') IS NOT NULL`);
    for (const row of rows) {
        let approved = true;
        try { authorizeTarget(row.url, row.method, row.kind === 'hook'); } catch { approved = false; }
        if (row.kind === 'hook' && !/^http:\/\/inbox:5070\/(slack|discord|webhook)$/.test(row.url)) approved = false;
        if (row.kind !== 'hook' && (!['GET','HEAD'].includes(row.method) || row.body ||
            Object.keys(row.headers || {}).length || /[?#{}]/.test(row.url))) approved = false;
        if (!approved) process.exitCode = 1;
        console.log(row.kind, row.id, approved ? 'local' : 'review required');
    }
    console.log('Enabled destinations reviewed', rows.length);
} finally { await pool.end(); }
