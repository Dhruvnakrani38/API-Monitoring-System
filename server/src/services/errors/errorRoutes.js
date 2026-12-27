import express from 'express';
import authenticate from '../../shared/middlewares/authenticate.js';
import AppError from '../../shared/utils/AppError.js';
import ResponseFormatter from '../../shared/utils/responseFormatter.js';
import User from '../../shared/models/User.js';
import Client from '../../shared/models/Client.js';
import ApiHit from '../../shared/models/ApiHits.js';
import ErrorIssue from './ErrorIssue.js';
import { ErrorRepository } from './ErrorRepository.js';

const repo = new ErrorRepository(ApiHit, ErrorIssue);
const router = express.Router();
const member = { isActive: true, isApproved: true, 'permissions.canViewAnalytics': true };
const validId = id => typeof id === 'string' && /^[a-f0-9]{24}$/i.test(id);

router.use(authenticate);
router.use(async (req, res, next) => {
    try {
        const user = await User.findOne({ _id: req.user.userId, isActive: true, isApproved: true },
            'role clientId permissions.canViewAnalytics').lean();
        if (!user || (user.role !== 'super_admin' && !user.permissions?.canViewAnalytics)) {
            throw new AppError('Analytics access required', 403);
        }
        const scope = user.role === 'super_admin' ? req.query.clientId : user.clientId?.toString();
        if (!validId(scope)) throw new AppError('Select an active client', 400);
        if (req.query.clientId && req.query.clientId !== scope) throw new AppError('Invalid client scope', 403);
        const client = await Client.exists({ _id: scope, isActive: true });
        if (!client) throw new AppError('Client unavailable', 403);
        req.scope = { clientId: client._id, userId: user._id, canManage: ['client_admin','super_admin'].includes(user.role) };
        res.set('Cache-Control', 'private, no-store');
        next();
    } catch (error) { next(error); }
});

function handle(action) {
    return async (req, res, next) => {
        try {
            if (req.params.id && !/^[a-f0-9]{64}$/.test(req.params.id)) throw new AppError('Invalid group ID', 400);
            res.json(ResponseFormatter.success(await action(req, req.scope)));
        } catch (error) { next(error); }
    };
}

router.get('/', handle(async (req, { clientId, canManage }) => {
    const result = await repo.list(clientId, req.query);
    const ids = result.items.map(row => row.assigneeId).filter(Boolean);
    const members = await User.find({ ...member, clientId, ...(canManage ? {} : { _id: { $in: ids } }) },
        'username').sort({ username: 1 }).lean();
    return { ...result, members, canManage };
}));
router.get('/requests/:correlationId', handle((req, { clientId }) => repo.related(clientId, req.params.correlationId)));
router.get('/:id', handle((req, { clientId }) => repo.detail(clientId, req.params.id, req.query)));
router.patch('/:id', handle(async (req, { clientId, canManage, userId }) => {
    if (!canManage) throw new AppError('Administrator access required', 403);
    const groupId = req.params.id;
    const { status, assigneeId } = req.body || {};
    if (!await ApiHit.exists({ clientId, 'diagnostic.groupId': groupId })) throw new AppError('Unknown error group', 404);
    if (status === undefined && assigneeId === undefined) throw new AppError('No changes supplied', 400);
    const update = { updatedBy: userId };
    if (status !== undefined) {
        if (!['open', 'investigating', 'resolved'].includes(status)) throw new AppError('Invalid status', 400);
        update.status = status;
    }
    if (assigneeId !== undefined) {
        if (assigneeId !== null && (!validId(assigneeId) ||
            !await User.exists({ _id: assigneeId, clientId, ...member }))) {
            throw new AppError('Select an active member with analytics access', 400);
        }
        update.assigneeId = assigneeId;
    }
    return ErrorIssue.findOneAndUpdate({ clientId, groupId }, { $set: update },
        { upsert: true, new: true, runValidators: true }).lean();
}));

export default router;
