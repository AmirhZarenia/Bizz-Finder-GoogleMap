import { Router } from 'express';
import mongoose from 'mongoose';
import Business from '../models/Business.js';
import SearchJob from '../models/SearchJob.js';
import { exportBusinesses } from '../exporters/excel.exporter.js';

const router = Router();

function buildFilter(query, defaultCity = true) {
    const filter = {};
    if (query.jobId) {
        if (!mongoose.isValidObjectId(query.jobId)) throw new Error('شناسه عملیات جست‌وجو نامعتبر است.');
        filter.searchJobIds = new mongoose.Types.ObjectId(query.jobId);
    }
    if (!query.jobId && query.scope !== 'global' && query.city !== 'all') {
        if (query.city) filter.city = String(query.city);
        else if (defaultCity) filter.city = 'شیراز';
    }
    if (query.category && query.category !== 'all') filter.category = String(query.category);
    if (query.status && query.status !== 'all') filter.verificationStatus = String(query.status);
    if (query.q) filter.$text = { $search: String(query.q).slice(0, 100) };
    return filter;
}

function parseDateOnly(value) {
    if (!value) return null;
    const raw = String(value);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(raw)) return undefined;

    const date = new Date(`${raw}T00:00:00.000Z`);
    if (Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== raw) return undefined;
    return date;
}

function applyCreatedAtFilter(filter, query) {
    const fromRaw = query.fromDate;
    const toRaw = query.toDate;
    const fromDate = parseDateOnly(fromRaw);
    const toDate = parseDateOnly(toRaw);

    if (fromRaw && !fromDate) return 'تاریخ شروع نامعتبر است.';
    if (toRaw && !toDate) return 'تاریخ پایان نامعتبر است.';
    if (fromDate && toDate && fromDate.getTime() > toDate.getTime()) {
        return 'تاریخ شروع نمی‌تواند بعد از تاریخ پایان باشد.';
    }

    const dateRange = {};
    if (fromDate) dateRange.$gte = fromDate;
    if (toDate) dateRange.$lt = new Date(toDate.getTime() + 86400000);
    if (Object.keys(dateRange).length) filter.createdAt = dateRange;

    return null;
}

router.get('/', async (req, res, next) => {
    try {
        const page = Math.max(1, Number.parseInt(req.query.page, 10) || 1);
        const limit = Math.min(100, Math.max(1, Number.parseInt(req.query.limit, 10) || 20));
        const filter = buildFilter(req.query);
        const dateError = applyCreatedAtFilter(filter, req.query);
        if (dateError) return res.status(400).json({ success: false, message: dateError });
        const [items, total] = await Promise.all([
            Business.find(filter).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).lean(),
            Business.countDocuments(filter)
        ]);
        res.json({ success: true, items, pagination: { page, limit, total, pages: Math.ceil(total / limit) } });
    } catch (error) { next(error); }
});

router.get('/stats', async (req, res, next) => {
    try {
        const global = req.query.scope === 'global' || req.query.city === 'all';
        const match = global ? {} : { city: String(req.query.city || 'شیراز') };
        const [total, pending, verified, rejected, categories] = await Promise.all([
            Business.countDocuments(match),
            Business.countDocuments({ ...match, verificationStatus: 'pending' }),
            Business.countDocuments({ ...match, verificationStatus: 'verified' }),
            Business.countDocuments({ ...match, verificationStatus: 'rejected' }),
            Business.aggregate([
                { $match: match },
                { $group: { _id: '$category', count: { $sum: 1 } } },
                { $sort: { count: -1 } }, { $limit: 100 }
            ])
        ]);
        res.json({ success: true, scope: global ? 'global' : 'city', stats: { total, pending, verified, rejected }, categories: categories.map(item => ({ name: item._id, count: item.count })) });
    } catch (error) { next(error); }
});

router.patch('/:id/verification', async (req, res, next) => {
    try {
        const { status } = req.body;
        if (!['pending', 'verified', 'rejected'].includes(status)) return res.status(400).json({ success: false, message: 'وضعیت تأیید نامعتبر است.' });
        const business = await Business.findByIdAndUpdate(req.params.id, { $set: { verificationStatus: status, lastCheckedAt: new Date() } }, { new: true, runValidators: true });
        if (!business) return res.status(404).json({ success: false, message: 'کسب‌وکار پیدا نشد.' });
        res.json({ success: true, business });
    } catch (error) { next(error); }
});

router.get('/export.xlsx', async (req, res, next) => {
    try {
        if (req.query.jobId && !mongoose.isValidObjectId(req.query.jobId)) {
            return res.status(400).json({ success: false, message: 'شناسه عملیات جست‌وجو نامعتبر است.' });
        }
        if (req.query.batchId && !mongoose.isValidObjectId(req.query.batchId)) {
            return res.status(400).json({ success: false, message: 'شناسه کمپین نامعتبر است.' });
        }
        if (req.query.batchId && req.query.jobId) {
            return res.status(400).json({ success: false, message: 'برای خروجی، کمپین یا یک عملیات مشخص را انتخاب کن؛ نه هر دو.' });
        }

        const filter = buildFilter(req.query.batchId ? { ...req.query, scope: 'global', city: 'all' } : req.query);
        let batchJobIds = [];
        if (req.query.batchId) {
            const jobs = await SearchJob.find({ batchId: req.query.batchId }).select('_id').lean();
            const jobIds = jobs.map(job => job._id);
            batchJobIds = jobIds.map(id => String(id));
            filter.searchJobIds = { $in: jobIds };
        }
        const dateError = applyCreatedAtFilter(filter, req.query);
        if (dateError) return res.status(400).json({ success: false, message: dateError });
        const businesses = await Business.find(filter).sort({ name: 1 }).lean();
        const selectedJobId = req.query.jobId ? String(req.query.jobId) : null;
        const selectedBatchId = req.query.batchId ? String(req.query.batchId) : null;
        const exportRows = businesses.map(business => {
            const refs = business.searchJobRefs || [];
            const relation = selectedJobId
                ? refs.find(ref => String(ref.jobId) === selectedJobId)
                : selectedBatchId
                    ? refs.find(ref => batchJobIds.includes(String(ref.jobId)))
                    : null;
            return relation
                ? { ...business, city: relation.city || business.city, category: relation.category || business.category }
                : business;
        });
        await exportBusinesses(exportRows, res);
    } catch (error) { next(error); }
});

export default router;
