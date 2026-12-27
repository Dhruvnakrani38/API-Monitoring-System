import test from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'vite';
import { fileURLToPath } from 'node:url';

test('built dashboard sends login to the configured API origin', async () => {
    const url = 'http://127.0.0.1:5000/api';
    const result = await build({
        configFile: false, envFile: false, logLevel: 'silent',
        define: { 'import.meta.env.VITE_API_BASE_URL': JSON.stringify(url) },
        build: {
            lib: { entry: fileURLToPath(new URL('../src/api/api.js', import.meta.url)), formats: ['es'] },
            write: false, minify: false,
        },
    });
    const { code } = result[0].output.find(item => item.isEntry);
    const { default: client, authApi } = await import('data:text/javascript;base64,' + Buffer.from(code).toString('base64'));
    let destination;
    client.defaults.adapter = async config => {
        destination = client.getUri(config);
        return { data: { success: true }, status: 200, config, headers: {} };
    };
    await authApi.login({});
    assert.equal(destination, url + '/auth/login');
});
