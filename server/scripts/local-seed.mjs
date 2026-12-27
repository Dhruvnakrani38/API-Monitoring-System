import mongoose from 'mongoose';
import bcrypt from 'bcryptjs';

if (process.env.PW_LOCAL_ONLY !== '1' || new URL(process.env.MONGO_URI).hostname !== 'mongo') {
    throw new Error('Run inside the isolated local stack only');
}
const db = await mongoose.createConnection(process.env.MONGO_URI, { dbName: 'pw_local' }).asPromise();
try {
    const { _id: clientId } = await db.collection('clients').findOneAndUpdate({ slug: 'local-demo' },
        { $setOnInsert: { name: 'Local Demo', isActive: true } }, { upsert: true, returnDocument: 'after' });
    await db.collection('users').updateOne({ username: 'localadmin' }, { $setOnInsert: {
        email: 'localadmin@example.invalid', password: await bcrypt.hash(process.env.PW_LOCAL_PASSWORD, 10),
        role: 'client_admin', clientId, isActive: true, isApproved: true, approvalStatus: 'approved',
        permissions: { canViewAnalytics: true, canManageApiKeys: true }
    } }, { upsert: true });
    await db.collection('api_keys').updateOne({ keyId: 'local-demo-key' }, { $setOnInsert: {
        name: 'Demo telemetry', keyValue: process.env.PW_DEMO_KEY, clientId, isActive: true, permissions: { canIngest: true }
    } }, { upsert: true });
} finally { await db.close(); }
