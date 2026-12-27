import mongoose from 'mongoose';

/**
 * MongoDB schema for raw API hit events
 * Stores every individual API call
 */
const apiHitSchema = new mongoose.Schema(
    {
        eventId: {
            type: String,
            required: true,
            unique: true,
            index: true,
        },
        // Only new, unprojected records have this field. Legacy hits stay untouched.
        metricsPendingSince: Date,
        traceId: String,
        spanId: String,
        correlationId: String,
        release: String,
        version: String,
        diagnostic: {
            type: new mongoose.Schema({
                groupId: String, route: String, category: String, database: String, reason: String,
                name: String, code: String, message: String, userKey: String,
                frames: [new mongoose.Schema({
                    function: String, file: String, line: Number, column: Number
                }, { _id: false })],
            }, { _id: false }),
            default: undefined,
        },
        timestamp: {
            type: Date,
            required: true,
        },
        serviceName: {
            type: String,
            required: true,
            index: true,
        },
        endpoint: {
            type: String,
            required: true,
            index: true,
        },
        method: {
            type: String,
            required: true,
            enum: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS', 'HEAD'],
        },
        statusCode: {
            type: Number,
            required: true,
            index: true,
        },
        latencyMs: {
            type: Number,
            required: true,
        },
        clientId: {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'Client',
            required: true,
            index: true,
        },
        apiKeyId: {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'ApiKey',
            required: true,
            index: true,
        },
        ip: {
            type: String,
            required: true,
        },
        userAgent: {
            type: String,
            default: '',
        },
    },
    {
        timestamps: true,
        collection: 'api_hits',
    }
);

apiHitSchema.index({ metricsPendingSince: 1 }, { sparse: true });

apiHitSchema.index({ clientId: 1, 'diagnostic.groupId': 1, timestamp: -1 },
    { partialFilterExpression: { 'diagnostic.groupId': { $exists: true } } });
apiHitSchema.index({ clientId: 1, traceId: 1 }, { partialFilterExpression: { traceId: { $exists: true } } });
apiHitSchema.index({ clientId: 1, correlationId: 1, timestamp: -1 });

// Create compound indexes for common queries
apiHitSchema.index({ clientId: 1, serviceName: 1, endpoint: 1, timestamp: -1 });
apiHitSchema.index({ clientId: 1, timestamp: -1, statusCode: 1 });
apiHitSchema.index({ apiKeyId: 1, timestamp: -1 });
apiHitSchema.index({ timestamp: 1 }, { expireAfterSeconds: 2592000 });

const ApiHit = mongoose.model('ApiHit', apiHitSchema);

export default ApiHit;
