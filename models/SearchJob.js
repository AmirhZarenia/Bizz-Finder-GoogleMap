import mongoose from 'mongoose';

const searchJobSchema = new mongoose.Schema({
    title: { type: String, required: true, trim: true },
    city: { type: String, default: 'شیراز', trim: true },
    category: { type: String, default: 'همه کسب‌وکارها', trim: true },
    source: { type: String, required: true },
    batchId: { type: mongoose.Schema.Types.ObjectId, ref: 'SearchBatch', default: null, index: true },
    sequence: { type: Number, default: 0 },
    retryCount: { type: Number, default: 0 },
    strictPolygon: { type: Boolean, default: false },
    polygon: {
        type: [{ _id: false, lat: { type: Number, required: true }, lng: { type: Number, required: true } }],
        default: []
    },
    status: {
        type: String,
        enum: ['pending', 'running', 'paused', 'completed', 'failed', 'cancelled', 'discarded'],
        default: 'pending',
        index: true
    },
    totalFound: { type: Number, default: 0 },
    totalSaved: { type: Number, default: 0 },
    lastRunAt: Date,
    errorMessage: { type: String, default: '' },
    startedAt: Date,
    completedAt: Date
}, { timestamps: true });

searchJobSchema.index({ status: 1, createdAt: 1, sequence: 1 });
searchJobSchema.index({ batchId: 1, sequence: 1 });

export default mongoose.models.SearchJob || mongoose.model('SearchJob', searchJobSchema);
