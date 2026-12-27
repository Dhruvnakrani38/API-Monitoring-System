import authenticate from './authenticate.js';
import User from '../models/User.js';
import Client from '../models/Client.js';
import AppError from '../utils/AppError.js';

export const validId = (id) => typeof id === 'string' && /^[a-f0-9]{24}$/i.test(id);

export const analyticsScope = [
    authenticate,
    async (req, res, next) => {
        try {
            const user = await User.findOne(
                { _id: req.user.userId, isActive: true, isApproved: true },
                'role clientId permissions.canViewAnalytics'
            ).lean();
            if (!user || (user.role !== 'super_admin' && !user.permissions?.canViewAnalytics)) {
                throw new AppError('Analytics access required', 403);
            }
            const scope = user.role === 'super_admin' ? req.query.clientId : user.clientId?.toString();
            if (!validId(scope)) throw new AppError('Select an active client', 400);
            if (req.query.clientId && req.query.clientId !== scope)
                throw new AppError('Invalid client scope', 403);
            const client = await Client.exists({ _id: scope, isActive: true });
            if (!client) throw new AppError('Client unavailable', 403);
            req.scope = {
                clientId: client._id,
                userId: user._id,
                canManage: ['client_admin', 'super_admin'].includes(user.role),
            };
            res.set('Cache-Control', 'private, no-store');
            next();
        } catch (error) {
            next(error);
        }
    },
];
