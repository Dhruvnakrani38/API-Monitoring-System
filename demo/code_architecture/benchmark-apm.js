// Run directly with Node. No credentials or application services are required.
const { once } = require('node:events');
const { fork } = require('node:child_process');
const assert = require('node:assert/strict');

async function app() {
    const tracing =
        process.argv[2] === 'traced'
            ? require('./tracing').start({
                  url: process.argv[3],
                  apiKey: 'local-fixture',
                  sampleRate: Number(process.env.BENCH_RATE || 1),
                  express: true,
              })
            : null;
    const express = require('express');
    const app = express();
    if (tracing) app.use(tracing.middleware);
    const server = app
        .get('/work/:ms', (req, res) => {
            const done = () => res.json({ ok: true });
            if (req.params.ms === '0') done();
            else setTimeout(done, Number(req.params.ms));
        })
        .listen(0, '127.0.0.1');
    await once(server, 'listening');
    process.send(server.address().port);
    process.once('message', async () => {
        server.close();
        await tracing?.shutdown();
        process.exit(0);
    });
}

async function benchmark() {
    let received = 0;
    const sink = require('node:http')
        .createServer((req, res) => {
            let input = '';
            req.on('data', (d) => (input += d));
            req.on('end', () => {
                received += JSON.parse(input).spans.length;
                res.writeHead(202).end();
            });
        })
        .listen(0, '127.0.0.1');
    await once(sink, 'listening');
    const workers = [];
    try {
        for (const mode of ['plain', 'traced']) {
            const child = fork(__filename, [mode, 'http://127.0.0.1:' + sink.address().port]);
            const [port] = await once(child, 'message');
            workers.push({ child, port });
        }
        async function run(index, latency, count) {
            const samples = [];
            await Promise.all(
                Array.from({ length: 8 }, async () => {
                    for (let i = 0; i < count; i++) {
                        const at = performance.now();
                        const result = await fetch('http://127.0.0.1:' + workers[index].port + '/work/' + latency);
                        assert.ok((await result.json()).ok);
                        samples.push(performance.now() - at);
                    }
                })
            );
            return samples;
        }
        for (const latency of [0, 10]) {
            const times = [[], []];
            for (const i of [0, 1]) await run(i, latency, 25);
            for (const i of [0, 1, 1, 0, 1, 0, 0, 1]) times[i].push(...(await run(i, latency, 50)));
            times.forEach((t) => t.sort((a, b) => a - b));
            for (const p of [0.5, 0.95]) {
                const [base, traced] = times.map((t) => t[Math.ceil(t.length * p) - 1]);
                console.log({
                    delay: latency,
                    n: times[0].length,
                    percentile: p,
                    plainMs: +base.toFixed(2),
                    tracedMs: +traced.toFixed(2),
                    overheadPct: +((traced / base - 1) * 100).toFixed(2),
                });
            }
        }
    } finally {
        await Promise.all(
            workers.map(async ({ child }) => {
                const exit = once(child, 'exit');
                child.send('stop');
                await exit;
            })
        );
        sink.close();
    }
    console.log('Received ' + received + ' of 3600 benchmark spans');
    if (Number(process.env.BENCH_RATE || 1) === 1) assert.equal(received, 3600);
}
(process.send ? app() : benchmark()).catch((err) => {
    console.error(err);
    process.exitCode = 1;
});
