import mongoose from 'mongoose';

const schema = new mongoose.Schema({
    clientId: { type: mongoose.Schema.Types.ObjectId, required: true },
    groupId: { type: String, required: true },
    assigneeId: { type: mongoose.Schema.Types.ObjectId, default: null },
    status: { type: String, enum: ['open', 'investigating', 'resolved'], default: 'open' },
    updatedBy: mongoose.Schema.Types.ObjectId,
}, { timestamps: true });
schema.index({ clientId: 1, groupId: 1 }, { unique: true });
export default mongoose.model('ErrorIssue', schema);
