import { setTimeout as sleep } from 'node:timers/promises';
import { execFile } from 'node:child_process';

let previous = 0;
while (true) {
    const code = await new Promise(resolve => execFile(process.execPath, ['scripts/check-ready.mjs', 'http://api:5000'],
        { timeout: 8000 }, error => resolve(error ? (error.code === 2 ? 2 : 1) : 0)));
    if (code !== previous) {
        const event = ['recovered', 'unavailable', 'warning'][code];
        try {
            const receipt = await fetch('http://inbox:5070/oncall', {
                method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ event }),
                redirect: 'error', signal: AbortSignal.timeout(3000),
            });
            if (receipt.ok) previous = code;
        } catch { console.error('Local on-call receiver unavailable'); }
    }
    await sleep(2000);
}
