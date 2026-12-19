import mongoose from 'mongoose';

const searchBatchSchema = new mongoose.Schema({
    title: { type: String, required: true, trim: true },
    source: { type: String, default: 'google-maps' },
    originalFileName: { type: String, default: '' },
    fileSize: { type: Number, default: 0 },
    status: {
        type: String,
        enum: ['pending', 'running', 'paused', 'completed', 'failed', 'archived'],
        default: 'pending',
        index: true
    },
    categories: { type: [String], default: [] },
    regions: { type: [String], default: [] },
    totalJobs: { type: Number, default: 0 },
    completedJobs: { type: Number, default: 0 },
    failedJobs: { type: Number, default: 0 },
    pausedJobs: { type: Number, default: 0 },
    totalFound: { type: Number, default: 0 },
    totalSaved: { type: Number, default: 0 },
    currentJobId: { type: mongoose.Schema.Types.ObjectId, ref: 'SearchJob', default: null },
    pauseRequested: { type: Boolean, default: false },
    archivedAt: { type: Date, default: null, index: true },
    errorMessage: { type: String, default: '' },
    startedAt: Date,
    completedAt: Date
}, { timestamps: true });

searchBatchSchema.index({ createdAt: -1 });

export default mongoose.models.SearchBatch || mongoose.model('SearchBatch', searchBatchSchema);
