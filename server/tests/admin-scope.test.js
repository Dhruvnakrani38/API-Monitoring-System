import test from 'node:test';
import assert from 'node:assert/strict';
import { AlertController } from '../src/services/alerts/controller/AlertController.js';
import { SyntheticController } from '../src/services/synthetics/controller/SyntheticController.js';
import { JourneyController } from '../src/services/synthetics/controller/JourneyController.js';

const authService = { checkSuperAdminPermissions: async () => false };
for (const [Type, method] of [[AlertController, 'testWebhook'], [JourneyController, 'triggerRun'],
    [SyntheticController, 'triggerAll']]) {
    test(method + ' rejects an unscoped account and a viewer before sending', async () => {
        const controller = new Type({ authService });
        for (const clientId of [null, 'a'.repeat(24)]) {
            const req = { user: { clientId, role: 'viewer' }, query: {}, body: {} };
            let error;
            await controller[method](req, {}, err => { error = err; });
            assert.equal(error?.statusCode, 403);
        }
    });
}
