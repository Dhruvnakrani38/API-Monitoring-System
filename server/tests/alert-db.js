import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { AlertRepository } from '../src/services/alerts/repository/AlertRepository.js';

export const integration = { skip: !process.env.PW_TEST_PG_URL };
export async function alertDb(t) {
    const schema = 'test_' + randomUUID().replaceAll('-', '');
    const postgres = new pg.Pool({ connectionString: process.env.PW_TEST_PG_URL, options: '-c search_path=' + schema });
    await postgres.query('CREATE SCHEMA ' + schema);
    t.after(() => postgres.query('DROP SCHEMA ' + schema + ' CASCADE').finally(() => postgres.end()));
    const repo = new AlertRepository({ postgres });
    await repo.ensureSchema();
    const rule = await repo.createRule({ name: 'test', clientId: 'tenant', metric: 'error_count',
        operator: '>=', threshold: 1, windowMinutes: 5, enabled: true, severity: 'warning' });
    return { postgres, repo, rule };
}
