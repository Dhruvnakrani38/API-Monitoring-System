import express from 'express';
import rateLimit from 'express-rate-limit';
import { analyticsScope } from '../../shared/middlewares/analyticsScope.js';
import validateApiKey from '../../shared/middlewares/validateApiKey.js';
import rabbitmq from '../../shared/config/rabbitmq.js';
import ApiHit from '../../shared/models/ApiHits.js';
import AppError from '../../shared/utils/AppError.js';
import ResponseFormatter from '../../shared/utils/responseFormatter.js';
import { overview } from './analytics.js';
import { sanitize } from './contracts.js';
import { store, publish } from './pipeline.js';

const router = express.Router();
router.post(
    '/collect',
    validateApiKey,
    rateLimit({ windowMs: 60000, max: 1200, keyGenerator: (req) => String(req.client._id) }),
    async (req, res, next) => {
        const tenant = String(req.client._id);
        try {
            const batch = sanitize(req.body);
            await publish(rabbitmq.getChannel(), { tenant, batch, queued: Date.now() });
            res.status(202).json({ success: true, accepted: batch.spans.length });
        } catch (err) {
            await store.reject(tenant).catch(() => {});
            next(err instanceof AppError ? err : new AppError('Trace collector unavailable', 503));
        }
    }
);

router.use(analyticsScope);
function handle(action) {
    return async (req, res, next) => {
        try {
            res.json(ResponseFormatter.success(await action(String(req.scope.clientId), req)));
        } catch (err) {
            next(err);
        }
    };
}

router.get(
    '/overview',
    handle((tenant, req) => overview(store.pool, tenant, req.query))
);
router.get(
    '/policy',
    handle((tenant) => store.policy(tenant))
);
router.patch(
    '/policy',
    handle((tenant, req) => {
        if (!req.scope.canManage) throw new AppError('Administrator access required', 403);
        return store.policy(tenant, req.body);
    })
);
router.get(
    '/traces',
    handle(async (tenant, req) => {
        const rows = await store.list(tenant, req.query);
        return { items: rows.slice(0, 25), more: rows.length > 25 };
    })
);
router.get(
    '/traces/:id',
    handle(async (tenant, req) => {
        const result = await store.detail(tenant, req.params.id);
        const errors = await ApiHit.find(
            { clientId: req.scope.clientId, traceId: req.params.id, 'diagnostic.groupId': { $exists: true } },
            { _id: 0, spanId: 1, correlationId: 1, 'diagnostic.groupId': 1, 'diagnostic.name': 1 }
        )
            .limit(100)
            .lean();
        return { ...result, errors };
    })
);
export default router;
