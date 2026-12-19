import { Router } from 'express';
import multer from 'multer';
import ExcelJS from 'exceljs';
import mongoose from 'mongoose';
import SearchJob from '../models/SearchJob.js';
import SearchBatch from '../models/SearchBatch.js';
import Business from '../models/Business.js';
import { publishLog } from '../utils/live-logs.js';
import {
    wakeSearchQueue,
    pauseSearchBatch,
    resumeSearchBatch,
    discardSearchBatch
} from '../services/search-queue.service.js';
import {
    getSearchSchedule,
    saveSearchSchedule,
    isSearchScheduleAllowed
} from '../services/search-scheduler.service.js';

const router = Router();
const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 8 * 1024 * 1024, files: 1 }
});

const clean = value => String(value ?? '').replace(/\s+/g, ' ').trim();
const normalizeHeader = value => clean(value)
    .replace(/[ي]/g, 'ی').replace(/[ك]/g, 'ک').toLocaleLowerCase('fa');

function cellValue(cell) {
    if (!cell) return '';
    if (cell.value && typeof cell.value === 'object' && Array.isArray(cell.value.richText)) {
        return clean(cell.value.richText.map(part => part.text || '').join(''));
    }
    return clean(cell.text || cell.value || '');
}

// دریافت تنظیمات زمان‌بندی
router.get('/schedule', async (req, res, next) => {
    try {
        const settings = await getSearchSchedule();
        const allowedNow = await isSearchScheduleAllowed();

        res.json({
            success: true,
            settings,
            allowedNow
        });
    } catch (error) {
        next(error);
    }
});

// ذخیره تنظیمات زمان‌بندی
router.put('/schedule', async (req, res, next) => {
    try {
        const settings = await saveSearchSchedule(req.body || {});
        const allowedNow = await isSearchScheduleAllowed();

        res.json({
            success: true,
            message: settings.enabled
                ? 'تنظیمات زمان‌بندی ذخیره و فعال شد.'
                : 'زمان‌بندی غیرفعال شد.',
            settings,
            allowedNow
        });
    } catch (error) {
        res.status(400).json({
            success: false,
            message: error?.message || 'ذخیره تنظیمات زمان‌بندی ناموفق بود.'
        });
    }
});

router.get('/', async (req, res, next) => {
    try {
        const page = Math.max(1, Number.parseInt(req.query.page, 10) || 1);
        const limit = Math.min(100, Math.max(1, Number.parseInt(req.query.limit, 10) || 50));
        const archivedBatchIds = await SearchBatch.find({ status: 'archived' }).distinct('_id');
        const filter = { status: { $ne: 'discarded' }, $and: [{ batchId: { $nin: archivedBatchIds } }] };
        if (req.query.batchId) {
            if (!mongoose.isValidObjectId(req.query.batchId)) {
                return res.status(400).json({ success: false, message: 'شناسه دسته جست‌وجو نامعتبر است.' });
            }
            filter.batchId = req.query.batchId;
        }
        const [jobs, total] = await Promise.all([
            SearchJob.find(filter).sort({ createdAt: -1, sequence: 1 })
                .skip((page - 1) * limit).limit(limit).lean(),
            SearchJob.countDocuments(filter)
        ]);
        res.json({
            success: true, jobs,
            pagination: { page, limit, total, pages: Math.ceil(total / limit) }
        });
    } catch (error) { next(error); }
});

// تاریخچه تمام فایل‌های ورودی، شامل صف‌های کنارگذاشته‌شده نیز قابل مشاهده و گزارش‌گیری است.
router.get('/batches', async (req, res, next) => {
    try {
        const page = Math.max(1, Number.parseInt(req.query.page, 10) || 1);
        const limit = Math.min(100, Math.max(1, Number.parseInt(req.query.limit, 10) || 20));
        const filter = {};
        if (req.query.status && req.query.status !== 'all') filter.status = String(req.query.status);
        const [batches, total] = await Promise.all([
            SearchBatch.find(filter).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).lean(),
            SearchBatch.countDocuments(filter)
        ]);
        const ids = batches.map(batch => batch._id);
        const stats = ids.length ? await SearchJob.aggregate([
            { $match: { batchId: { $in: ids } } },
            { $group: {
                _id: '$batchId',
                totalFound: { $sum: { $ifNull: ['$totalFound', 0] } },
                totalSaved: { $sum: { $ifNull: ['$totalSaved', 0] } },
                totalJobs: { $sum: 1 }
            } }
        ]) : [];
        const statsById = new Map(stats.map(item => [String(item._id), item]));
        const enriched = batches.map(batch => ({
            ...batch,
            totalFound: statsById.get(String(batch._id))?.totalFound || 0,
            totalSaved: statsById.get(String(batch._id))?.totalSaved || 0,
            actualJobs: statsById.get(String(batch._id))?.totalJobs || 0
        }));
        res.json({ success: true, batches: enriched, pagination: { page, limit, total, pages: Math.ceil(total / limit) } });
    } catch (error) { next(error); }
});

router.post('/batch/upload', upload.single('file'), async (req, res, next) => {
    try {
        if (!req.file) {
            return res.status(400).json({ success: false, message: 'فایل اکسل را انتخاب کن.' });
        }
        if (!/\.xlsx$/i.test(req.file.originalname || '')) {
            return res.status(400).json({ success: false, message: 'فعلاً فقط فایل Excel با پسوند .xlsx پشتیبانی می‌شود.' });
        }

        const workbook = new ExcelJS.Workbook();
        await workbook.xlsx.load(req.file.buffer);
        const sheet = workbook.worksheets[0];
        if (!sheet || sheet.rowCount < 1) {
            return res.status(400).json({ success: false, message: 'فایل اکسل خالی است.' });
        }

        const firstRow = sheet.getRow(1);
        let categoryColumn = 1;
        let regionColumn = 2;
        let startRow = 1;
        const headers = [];
        for (let col = 1; col <= Math.max(2, sheet.columnCount); col++) headers.push(normalizeHeader(cellValue(firstRow.getCell(col))));
        const categoryHeaderIndex = headers.findIndex(value => /دسته\s*بندی|دسته‌بندی|کتگوری|دسته|category|categories/.test(value));
        const regionHeaderIndex = headers.findIndex(value => /منطقه|شهر|محدوده|region|city|area/.test(value));
        if (categoryHeaderIndex >= 0 && regionHeaderIndex >= 0) {
            categoryColumn = categoryHeaderIndex + 1;
            regionColumn = regionHeaderIndex + 1;
            startRow = 2;
        }

        const categories = new Set();
        const regions = new Set();
        for (let rowNumber = startRow; rowNumber <= sheet.rowCount; rowNumber++) {
            const row = sheet.getRow(rowNumber);
            const category = cellValue(row.getCell(categoryColumn));
            const region = cellValue(row.getCell(regionColumn));

            // دسته‌بندی و منطقه مستقل جمع‌آوری می‌شوند؛ لازم نیست هر دو
            // در یک ردیف پر باشند. این حالت برای فهرست‌هایی که طول متفاوت
            // دارند یا سلول‌های منطقه خالی/ادغام‌شده دارند ضروری است.
            if (category && category.length <= 150) categories.add(category);
            if (region && region.length <= 150) regions.add(region);
        }

        const categoryList = [...categories];
        const regionList = [...regions];
        if (!categoryList.length || !regionList.length) {
            return res.status(400).json({
                success: false,
                message: 'از دو ستون فایل نتوانستم دسته‌بندی و منطقه استخراج کنم. ستون اول باید دسته‌بندی و ستون دوم منطقه باشد.'
            });
        }

        const totalJobs = categoryList.length * regionList.length;
        if (totalJobs > 10000) {
            return res.status(400).json({ success: false, message: `تعداد ترکیب‌ها (${totalJobs}) بیش از حد مجاز ۱۰۰۰۰ عملیات است.` });
        }

        const batch = await SearchBatch.create({
            title: clean(req.file.originalname) || 'فهرست جست‌وجوی اکسل',
            originalFileName: clean(req.file.originalname),
            fileSize: Number(req.file.size) || 0,
            source: 'google-maps',
            status: 'pending',
            categories: categoryList,
            regions: regionList,
            totalJobs
        });

        const jobs = [];
        let sequence = 0;
        // ترتیب دقیق: منطقه اول، تمام دسته‌بندی‌ها؛ سپس منطقه دوم و ...
        for (const region of regionList) {
            for (const category of categoryList) {
                sequence++;
                jobs.push({
                    title: `جست‌وجوی ${category} در ${region}`,
                    city: region,
                    category,
                    source: 'google-maps',
                    batchId: batch._id,
                    sequence,
                    status: 'pending'
                });
            }
        }
        await SearchJob.insertMany(jobs, { ordered: true });

        publishLog('success', `فایل اکسل ثبت شد: ${regionList.length} منطقه × ${categoryList.length} دسته‌بندی = ${totalJobs} جست‌وجو`, {
            batchId: String(batch._id)
        });

        res.status(202).json({
            success: true,
            message: `تعداد ${totalJobs} عملیات جست‌وجو به ترتیب منطقه و دسته‌بندی ساخته شد.`,
            batch: batch.toObject(),
            summary: { categories: categoryList.length, regions: regionList.length, totalJobs }
        });
    } catch (error) { next(error); }
});

router.get('/batch/:id', async (req, res, next) => {
    try {
        if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ success: false, message: 'شناسه نامعتبر است.' });
        const batch = await SearchBatch.findById(req.params.id).lean();
        if (!batch) return res.status(404).json({ success: false, message: 'کمپین پیدا نشد.' });
        const jobs = await SearchJob.find({ batchId: batch._id }).sort({ sequence: 1 }).lean();
        const totalFound = jobs.reduce((sum, job) => sum + (Number(job.totalFound) || 0), 0);
        const totalSaved = jobs.reduce((sum, job) => sum + (Number(job.totalSaved) || 0), 0);
        const jobIds = jobs.map(job => job._id);
        const businessStats = jobIds.length
            ? await Business.aggregate([
                { $match: { searchJobIds: { $in: jobIds } } },
                { $group: {
                    _id: null,
                    uniqueBusinesses: { $sum: 1 },
                    businessesWithPhone: {
                        $sum: {
                            $cond: [
                                { $gt: [
                                    { $strLenCP: { $trim: { input: { $ifNull: ['$phone', ''] } } } },
                                    0
                                ] },
                                1,
                                0
                            ]
                        }
                    }
                } }
            ])
            : [];
        const uniqueBusinesses = businessStats[0]?.uniqueBusinesses || 0;
        const businessesWithPhone = businessStats[0]?.businessesWithPhone || 0;
        const stats = {
            totalJobs: jobs.length,
            completedJobs: jobs.filter(job => job.status === 'completed').length,
            failedJobs: jobs.filter(job => job.status === 'failed').length,
            pausedJobs: jobs.filter(job => job.status === 'paused').length,
            pendingJobs: jobs.filter(job => job.status === 'pending').length,
            runningJobs: jobs.filter(job => job.status === 'running').length,
            discardedJobs: jobs.filter(job => job.status === 'discarded').length,
            cancelledJobs: jobs.filter(job => job.status === 'cancelled').length,
            totalFound,
            totalSaved,
            uniqueBusinesses,
            businessesWithPhone,
            businessesWithoutPhone: Math.max(0, uniqueBusinesses - businessesWithPhone)
        };
        res.json({ success: true, batch: { ...batch, ...stats }, stats, jobs });
    } catch (error) { next(error); }
});

router.post('/batch/:id/pause', async (req, res, next) => {
    try {
        const batch = await pauseSearchBatch(req.params.id);
        if (!batch) return res.status(404).json({ success: false, message: 'دسته جست‌وجو پیدا نشد.' });
        publishLog('warn', 'درخواست توقف صف جست‌وجو ثبت شد.', { batchId: String(batch._id) });
        res.json({ success: true, batch, message: 'توقف فوری انجام شد؛ نتایج ذخیره‌شده حفظ شدند.' });
    } catch (error) { next(error); }
});

router.post('/batch/:id/discard', async (req, res, next) => {
    try {
        const batch = await discardSearchBatch(req.params.id);
        if (!batch) return res.status(404).json({ success: false, message: 'دسته جست‌وجو پیدا نشد.' });
        res.json({
            success: true,
            batch,
            message: 'صف و جست‌وجوهای آن کنار گذاشته شدند؛ اطلاعات کسب‌وکارهای ذخیره‌شده حذف نشدند.'
        });
    } catch (error) { next(error); }
});

router.post('/batch/:id/resume', async (req, res, next) => {
    try {
        const batch = await resumeSearchBatch(req.params.id);
        if (!batch) return res.status(404).json({ success: false, message: 'دسته جست‌وجو پیدا نشد.' });
        publishLog('info', 'ادامه صف جست‌وجو درخواست شد.', { batchId: String(batch._id) });
        res.json({ success: true, batch, message: 'ادامه صف از اولین عملیات تکمیل‌نشده آغاز شد.' });
    } catch (error) { next(error); }
});

router.post('/', async (req, res, next) => {
    try {
        const city = clean(req.body.city || 'شیراز');
        const category = clean(req.body.category || 'همه کسب‌وکارها');
        const source = clean(req.body.source || 'google-maps');
        if (source !== 'google-maps') return res.status(400).json({ success: false, message: 'در این مرحله فقط Google Maps پشتیبانی می‌شود.' });
        if (!city || !category) return res.status(400).json({ success: false, message: 'منطقه و دسته‌بندی را مشخص کن.' });

        const job = await SearchJob.create({
            title: `جست‌وجوی ${category} در ${city}`,
            city, category, source, status: 'pending', totalFound: 0, totalSaved: 0
        });
        publishLog('info', `کار جست‌وجو در صف ثبت شد: ${category} در ${city}`, { jobId: String(job._id) });
        wakeSearchQueue();
        res.status(202).json({ success: true, message: 'کار در صف ثبت شد.', job });
    } catch (error) { next(error); }
});

export default router;