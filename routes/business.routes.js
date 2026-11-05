import { Router } from 'express';
import mongoose from 'mongoose';
import Business from '../models/Business.js';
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

router.get('/', async (req, res, next) => {
    try {
        const page = Math.max(1, Number.parseInt(req.query.page, 10) || 1);
        const limit = Math.min(100, Math.max(1, Number.parseInt(req.query.limit, 10) || 20));
        const filter = buildFilter(req.query);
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
        const filter = buildFilter(req.query);
        const businesses = await Business.find(filter).sort({ name: 1 }).lean();
        const exportRows = req.query.jobId
            ? businesses.map(business => {
                const relation = (business.searchJobRefs || []).find(ref => String(ref.jobId) === String(req.query.jobId));
                return relation ? { ...business, city: relation.city || business.city, category: relation.category || business.category } : business;
            })
            : businesses;
        await exportBusinesses(exportRows, res);
    } catch (error) { next(error); }
});

export default router;
