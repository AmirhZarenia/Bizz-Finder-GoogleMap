import mongoose from 'mongoose';

const businessSchema = new mongoose.Schema({
    name: { type: String, required: true, trim: true, maxlength: 250 },
    category: { type: String, default: 'نامشخص', trim: true },
    city: { type: String, default: 'شیراز', trim: true },
    address: { type: String, default: '' },
    phone: { type: String, default: '' },
    website: { type: String, default: '' },
    sourceUrl: { type: String, default: '' },
    source: { type: String, required: true, trim: true },
    sourceRecordId: { type: String, default: '' },
    // یک کسب‌وکار می‌تواند در چند عملیات جست‌وجو دیده شده باشد.
    searchJobIds: [{ type: mongoose.Schema.Types.ObjectId, ref: 'SearchJob', index: true }],
    searchJobRefs: [{
        _id: false,
        jobId: { type: mongoose.Schema.Types.ObjectId, ref: 'SearchJob', required: true },
        city: { type: String, default: '' },
        category: { type: String, default: '' }
    }],
    latitude: { type: Number, default: null, index: true },
    longitude: { type: Number, default: null, index: true },
    polygonSignature: { type: String, default: '', index: true },
    boundaryVerified: { type: Boolean, default: false, index: true },
    verificationStatus: {
        type: String,
        enum: ['pending', 'verified', 'rejected'],
        default: 'pending'
    },
    lastCheckedAt: { type: Date, default: null }
}, { timestamps: true });

businessSchema.index({ city: 1, category: 1 });
businessSchema.index({ name: 'text', address: 'text' });
businessSchema.index({ latitude: 1, longitude: 1 });
businessSchema.index({ searchJobIds: 1 });

export default mongoose.models.Business || mongoose.model('Business', businessSchema);
