import { randomBytes } from 'node:crypto';
import { writeFileSync } from 'node:fs';

const settings = ['PW_POSTGRES', 'PW_MONGO', 'PW_BROKER', 'PW_SIGNING_KEY', 'PW_DEMO_KEY', 'PW_LOCAL_PASSWORD'];
const file = new URL('../.env.pwlocal', import.meta.url);
const data = settings.map(key => key + '=' + randomBytes(key === 'PW_LOCAL_PASSWORD' ? 12 : 32).toString('hex'));
writeFileSync(file, data.join('\n') + '\n', { mode: 0o600, flag: 'wx' });
console.log('Created .env.pwlocal for the isolated stack. Keep this file private and retain it with the volumes.');
