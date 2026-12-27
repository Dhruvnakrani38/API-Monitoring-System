import { randomBytes } from 'node:crypto';
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';

const settings = ['PW_POSTGRES', 'PW_MONGO', 'PW_BROKER', 'PW_SIGNING_KEY', 'PW_DEMO_KEY', 'PW_LOCAL_PASSWORD', 'PW_PGADMIN'];
const file = new URL('../.env.pwlocal', import.meta.url);
const pgAdminEmail = () => 'admin-' + randomBytes(8).toString('hex') + '@example.com';
// Preserve credentials already associated with persistent Docker volumes.
if (process.argv.includes('--ensure-pgadmin')) {
    const current = readFileSync(file, 'utf8');
    const missing = [];
    if (!/^PW_PGADMIN=/m.test(current)) missing.push('PW_PGADMIN=' + randomBytes(18).toString('hex'));
    if (!/^PW_PGADMIN_EMAIL=/m.test(current)) missing.push('PW_PGADMIN_EMAIL=' + pgAdminEmail());
    if (missing.length) {
        const prefix = current.endsWith('\n') ? '' : '\n';
        appendFileSync(file, prefix + missing.join('\n') + '\n');
    }
    process.exit(0);
}
const data = settings.map(key => key + '=' + randomBytes(key === 'PW_LOCAL_PASSWORD' ? 12 : 32).toString('hex'));
data.push('PW_PGADMIN_EMAIL=' + pgAdminEmail());
writeFileSync(file, data.join('\n') + '\n', { mode: 0o600, flag: 'wx' });
console.log('Created .env.pwlocal for the isolated stack. Keep this file private and retain it with the volumes.');
