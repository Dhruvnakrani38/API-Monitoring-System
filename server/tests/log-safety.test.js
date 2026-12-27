import test from 'node:test';
import assert from 'node:assert/strict';
import { Writable } from 'node:stream';
import winston from 'winston';
import { safeLog } from '../src/shared/config/safeLog.js';

test('real Winston events exclude secrets from errors, SQL, nested headers, URLs and formatting arguments', () => {
    let output = '';
    const stream = new Writable({ write(chunk, _, done) { output += chunk; done(); } });
    const logger = winston.createLogger({
        format: winston.format.combine(winston.format(safeLog)(), winston.format.json()),
        transports: [new winston.transports.Stream({ stream })],
    });
    logger.error('Database failure', Object.assign(new Error('privateMarker'), { code: 'ECONNRESET' }));
    logger.warn('Hook https://hooks.example/privateMarker', { headers: { authorization: 'privateMarker' },
        text: { values: ['privateMarker'] }, message: 'privateMarker', cookie: 'privateMarker' });
    logger.info('Mongo mongodb+srv://u:privateMarker@db');
    logger.info('HTTP %s', 'privateMarker');
    logger.info('Bearer privateMarker', { status: 200 });
    assert.doesNotMatch(output, /privateMarker/);
    assert.match(output, /Database failure/);
    assert.match(output, /ECONNRESET/);
    assert.match(output, /200/);
});
