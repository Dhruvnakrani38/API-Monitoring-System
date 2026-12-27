#!/usr/bin/env node

/**
 * PulseWatch CI/CD Deployment Verification & Health Gate CLI
 * 
 * Usage in CI/CD (GitHub Actions / GitLab CI / Jenkins):
 *   node scripts/pulsewatch-ci.js --url http://localhost:5000 --token <JWT> [--client-id <CLIENT_ID>]
 */

const args = process.argv.slice(2);
function getArg(flag, defaultValue = null) {
    const idx = args.indexOf(flag);
    if (idx !== -1 && idx + 1 < args.length) return args[idx + 1];
    return defaultValue;
}

const targetUrl = getArg('--url', process.env.PULSEWATCH_URL || 'http://localhost:5000');
const token = getArg('--token', process.env.PULSEWATCH_TOKEN);
const clientId = getArg('--client-id', process.env.PULSEWATCH_CLIENT_ID);

console.log('🚀 PulseWatch CI/CD Deployment Verification Gate');
console.log(`📍 PulseWatch Endpoint: ${targetUrl}`);

async function run() {
    if (!token?.trim()) {
        console.error('SKIPPED: A verification token is required.');
        return 2;
    }

    const endpoint = new URL('/api/synthetics/trigger-all', targetUrl);
    if (clientId) endpoint.searchParams.set('clientId', clientId);
    const response = await fetch(endpoint, {
        method: 'POST',
        redirect: 'error',
        headers: { Authorization: token.startsWith('Bearer ') ? token : `Bearer ${token}` },
    });
    if (!response.ok) throw new Error(`Verification returned HTTP ${response.status}`);

    const body = await response.json();
    if (body?.success === false) throw new Error('Verification request failed');
    const report = body?.data ?? body;
    const { totalChecks, passedChecks, allPassed, results, status } = report;
    if (totalChecks === 0 || status === 'skipped') {
        console.error('SKIPPED: No checks ran. Enable at least one synthetic check.');
        return 2;
    }
    if (!Number.isInteger(totalChecks) || totalChecks < 1 || !Array.isArray(results)
        || results.length !== totalChecks || results.some(r => typeof r?.success !== 'boolean')
        || passedChecks !== results.filter(r => r.success).length) {
        throw new Error('Incomplete or inconsistent verification results');
    }
    for (const r of results) {
        console.log(`${r.success ? 'PASS' : 'FAIL'} - ${r.name} (${r.latencyMs ?? '-'} ms)`);
        if (!r.success && r.errorMessage) console.error(r.errorMessage);
    }
    console.log(`${passedChecks} of ${totalChecks} checks passed.`);
    if (allPassed !== true || passedChecks !== totalChecks || (status !== undefined && status !== 'passed')) {
        throw new Error('Synthetic verification failed');
    }
    console.log('PASSED: All synthetic checks succeeded.');
    return 0;
}

run().then(code => { process.exitCode = code; }).catch(error => {
    console.error('FAILED:', error.message);
    process.exitCode = 1;
});
