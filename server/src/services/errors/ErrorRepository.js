import AppError from '../../shared/utils/AppError.js';

const categoryNames = ['Database', 'Exception', 'Server HTTP', 'Client HTTP'];
const pageSize = 25;
const duration = { '1h': 3600000, '24h': 86400000, '7d': 604800000, '30d': 2592000000 };
function criteria(clientId, filters, now) {
    const range = filters.range ?? '24h';
    if (typeof range !== 'string' || !Object.hasOwn(duration, range)) throw new AppError('Invalid time range', 400);
    const start = new Date(now.getTime() - duration[range]);
    const match = { clientId, timestamp: { $gte: start, $lte: now }, 'diagnostic.groupId': { $exists: true } };
    for (const key of ['serviceName', 'release', 'version', 'correlationId', 'category']) {
        const value = filters[key];
        if (value == null || value === '') continue;
        if (typeof value !== 'string' || value.length > 255 ||
            (key === 'category' && !categoryNames.includes(value))) throw new AppError('Invalid filter', 400);
        match[key === 'category' ? 'diagnostic.category' : key] = value;
    }
    return { match, start, width: duration[range] / 24 };
}

const sample = {
    traceId: '$traceId', spanId: '$spanId', eventId: '$eventId', timestamp: '$timestamp', serviceName: '$serviceName', method: '$method',
    route: '$diagnostic.route', name: '$diagnostic.name', message: '$diagnostic.message', code: '$diagnostic.code',
    statusCode: '$statusCode', category: '$diagnostic.category', database: '$diagnostic.database',
    reason: '$diagnostic.reason', release: '$release', version: '$version', correlationId: '$correlationId',
    latencyMs: '$latencyMs',
};

export class ErrorRepository {
    constructor(hits, issues) {
        this.hits = hits;
        this.issues = issues;
    }

    async list(clientId, filters = {}, now = new Date()) {
        const { match } = criteria(clientId, filters, now);
        const page = Number(filters.page ?? 1);
        if (!Number.isSafeInteger(page) || page < 1 || page > 100000) throw new AppError('Invalid page', 400);
        // Count each known user once per group. Missing IDs add occurrences, never an invented user.
        const [result] = await this.hits.aggregate([
            { $match: match },
            { $group: {
                _id: { group: '$diagnostic.groupId', user: { $ifNull: ['$diagnostic.userKey', null] } },
                count: { $sum: 1 }, first: { $min: '$timestamp' },
                latest: { $top: { sortBy: { timestamp: -1, eventId: -1 }, output: sample } },
            } },
            { $group: {
                _id: '$_id.group', occurrences: { $sum: '$count' },
                affectedUsers: { $sum: { $cond: ['$_id.user', 1, 0] } },
                unidentified: { $sum: { $cond: ['$_id.user', 0, '$count'] } },
                firstSeen: { $min: '$first' }, lastSeen: { $max: '$latest.timestamp' },
                latest: { $top: { sortBy: { 'latest.timestamp': -1, 'latest.eventId': -1 }, output: '$latest' } },
            } },
            { $facet: {
                totals: [{ $group: { _id: null, groups: { $sum: 1 }, occurrences: { $sum: '$occurrences' } } }],
                items: [{ $sort: { lastSeen: -1, _id: 1 } }, { $skip: (page - 1) * pageSize }, { $limit: pageSize }],
            } },
        ]).allowDiskUse(true);
        const states = await this.issues.find({ clientId, groupId: { $in: result.items.map(i => i._id) } }).lean();
        const byId = new Map(states.map(row => [row.groupId, row]));
        const items = result.items.map(({ _id, ...row }) => {
            const issue = byId.get(_id);
            return { ...row, groupId: _id, status: issue?.status || 'open', assigneeId: issue?.assigneeId || null };
        });
        return { items, page, pageSize, groups: result.totals[0]?.groups || 0, occurrences: result.totals[0]?.occurrences || 0 };
    }

    async detail(clientId, groupId, filters = {}, now = new Date()) {
        const { match, start, width } = criteria(clientId, filters, now);
        match['diagnostic.groupId'] = groupId;
        const [result] = await this.hits.aggregate([
            { $match: match },
            { $facet: {
                samples: [{ $sort: { timestamp: -1, eventId: -1 } }, { $limit: 30 },
                    { $project: { _id: 0, ...sample, frames: '$diagnostic.frames' } }],
                frequency: [{ $group: {
                    _id: { $min: [23, { $floor: { $divide: [{ $subtract: ['$timestamp', start] }, width] } }] },
                    count: { $sum: 1 },
                } }],
                releases: [{ $group: { _id: { release: '$release', version: '$version' }, count: { $sum: 1 } } },
                    { $sort: { count: -1 } }, { $limit: 20 }],
            } },
        ]).allowDiskUse(true);
        if (!result.samples.length) throw new AppError('Error group not found in this window', 404);
        const buckets = Array(24).fill(0);
        for (const item of result.frequency) buckets[item._id] = item.count;
        return { ...result, frequency: buckets, start, bucketMs: width };
    }

    async related(clientId, id) {
        if (typeof id !== 'string' || !id || id.length > 100) throw new AppError('Invalid correlation ID', 400);
        return this.hits.find({ clientId, correlationId: id }, {
            _id: 0, timestamp: 1, serviceName: 1, endpoint: 1, method: 1, statusCode: 1,
            latencyMs: 1, eventId: 1, release: 1, version: 1,
        }).sort({ timestamp: 1 }).limit(100).lean();
    }
}
