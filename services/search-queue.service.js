import mongoose from 'mongoose';
import SearchJob from '../models/SearchJob.js';
import SearchBatch from '../models/SearchBatch.js';
import Business from '../models/Business.js';
import { searchBusinesses } from './source.service.js';
import { restartGoogleMaps, closeReviewBrowser } from './browser.service.js';
import { publishLog } from '../utils/live-logs.js';
import { isSearchScheduleAllowed } from './search-scheduler.service.js';


const MAX_CAPTCHA_RESTARTS = 2;
let workerRunning = false;
let workerScheduled = false;
const activeExecutions = new Map();


// این علامت مشخص می‌کند Job در اثر خاموشی ناگهانی باید از ابتدا اجرا شود.
const RESTART_FROM_BEGINNING_MARKER = '__RESTART_FROM_BEGINNING__';

// در اجرای خودکار، Worker فقط اجازه اجرای همین دسته را دارد.
let workerBatchFilter = null;

const clean = value => String(value ?? '').replace(/\s+/g, ' ').trim();

function normalizeUrl(value) {
    const raw = clean(value);
    if (!raw) return '';
    try {
        const url = new URL(raw);
        url.search = '';
        url.hash = '';
        return url.toString().replace(/\/$/, '');
    } catch {
        return raw;
    }
}

function cancellationKind(signal) {
    const reason = String(signal?.reason || '');
    return reason === 'discard' ? 'discard' : 'pause';
}

function throwIfAborted(signal) {
    if (signal?.aborted) {
        const error = new Error(signal.reason === 'discard' ? 'این صف کنار گذاشته شد.' : 'صف طبق درخواست کاربر متوقف شد.');
        error.name = 'AbortError';
        error.reason = signal.reason;
        throw error;
    }
}

async function saveOrUpdateBusiness(item, job) {
    const name = clean(item?.name);
    const rawSourceUrl = clean(item?.sourceUrl);
    const sourceUrl = normalizeUrl(rawSourceUrl);
    if (!name || !sourceUrl) return 'skipped';

    const incoming = { name, source: 'google-maps', sourceUrl };
    for (const field of ['address', 'phone', 'website']) {
        const value = clean(item?.[field]);
        if (value) incoming[field] = value;
    }

    const sourceMatch = { source: 'google-maps', $or: [{ sourceUrl }, { sourceUrl: rawSourceUrl }] };
    let business = await Business.findOne(sourceMatch);
    if (!business) {
        try {
            await Business.create({
                ...incoming,
                city: clean(job.city),
                category: clean(job.category),
                searchJobIds: [job._id],
                searchJobRefs: [{ jobId: job._id, city: clean(job.city), category: clean(job.category) }],
                verificationStatus: 'pending',
                lastCheckedAt: new Date()
            });
            return 'created';
        } catch (error) {
            business = await Business.findOne(sourceMatch);
            if (!business) throw error;
        }
    }

    let changed = false;
    for (const [field, value] of Object.entries(incoming)) {
        if (value && business[field] !== value) {
            business[field] = value;
            changed = true;
        }
    }
    const jobId = String(job._id);
    if (!(business.searchJobIds || []).some(id => String(id) === jobId)) {
        business.searchJobIds = [...(business.searchJobIds || []), job._id];
        changed = true;
    }
    if (!(business.searchJobRefs || []).some(ref => String(ref.jobId) === jobId)) {
        business.searchJobRefs = [...(business.searchJobRefs || []), {
            jobId: job._id, city: clean(job.city), category: clean(job.category)
        }];
        changed = true;
    }
    if (changed) {
        business.lastCheckedAt = new Date();
        await business.save();
        return 'updated';
    }
    return 'existing';
}

export async function refreshBatchCounters(batchId) {
    if (!batchId) return null;
    const batch = await SearchBatch.findById(batchId);
    if (!batch || batch.status === 'archived' || batch.archivedAt) return batch;

    const [completedJobs, failedJobs, pausedJobs, pendingJobs, runningJobs, totals] = await Promise.all([
        SearchJob.countDocuments({ batchId, status: 'completed' }),
        SearchJob.countDocuments({ batchId, status: 'failed' }),
        SearchJob.countDocuments({ batchId, status: 'paused' }),
        SearchJob.countDocuments({ batchId, status: 'pending' }),
        SearchJob.countDocuments({ batchId, status: 'running' }),
        SearchJob.aggregate([
            { $match: { batchId: new mongoose.Types.ObjectId(String(batchId)) } },
            { $group: {
                _id: null,
                totalFound: { $sum: { $ifNull: ['$totalFound', 0] } },
                totalSaved: { $sum: { $ifNull: ['$totalSaved', 0] } }
            } }
        ])
    ]);

    batch.completedJobs = completedJobs;
    batch.failedJobs = failedJobs;
    batch.pausedJobs = pausedJobs;
    batch.totalFound = totals[0]?.totalFound || 0;
    batch.totalSaved = totals[0]?.totalSaved || 0;

    if (runningJobs > 0) batch.status = 'running';
    else if (batch.pauseRequested || pausedJobs > 0) batch.status = 'paused';
    else if (pendingJobs > 0) batch.status = 'pending';
    else if (failedJobs > 0) batch.status = 'failed';
    else {
        batch.status = 'completed';
        batch.pauseRequested = false;
        batch.completedAt = new Date();
        batch.currentJobId = null;
    }
    await batch.save();
    return batch;
}

async function executeJob(job, signal) {
    const discoveredUrls = new Set();
    const savedUrls = new Set();

    throwIfAborted(signal);
    if (job.batchId) {
        const batchBeforeStart = await SearchBatch.findById(job.batchId).lean();
        if (!batchBeforeStart || batchBeforeStart.status === 'archived' || batchBeforeStart.pauseRequested) {
            return batchBeforeStart?.status === 'archived' ? 'discarded' : 'paused';
        }
    }

    job.status = 'running';
    const restartFromBeginning =
        job.errorMessage === RESTART_FROM_BEGINNING_MARKER;
    job.startedAt = new Date();
    job.lastRunAt = job.startedAt;
    job.completedAt = undefined;
    job.errorMessage = '';
    job.totalFound = restartFromBeginning
        ? 0
        : Number(job.totalFound) || 0;

    job.totalSaved = restartFromBeginning
        ? 0
        : Number(job.totalSaved) || 0;

    if (restartFromBeginning) {
        job.retryCount = 0;
    }

    job.errorMessage = '';
    await job.save();

    if (job.batchId) {
        await SearchBatch.findByIdAndUpdate(job.batchId, {
            status: 'running', currentJobId: job._id,
            startedAt: new Date(), errorMessage: ''
        });
    }

    publishLog('info', `شروع جست‌وجو ${job.batchId ? `(${job.sequence}) ` : ''}: ${job.category} در ${job.city}`, {
        jobId: String(job._id), batchId: job.batchId ? String(job.batchId) : null
    });

    for (let attempt = 0; attempt <= MAX_CAPTCHA_RESTARTS; attempt++) {
        try {
            throwIfAborted(signal);
            const result = await searchBusinesses({
                city: job.city,
                category: job.category,
                signal,

                // فقط تلاش اول جست‌وجوی بازیابی‌شده از ابتدا شروع می‌شود.
                resetCheckpoint: restartFromBeginning && attempt === 0,

                onBusiness: async item => {
                    throwIfAborted(signal);
                    const url = normalizeUrl(item?.sourceUrl);
                    if (!url) return;
                    discoveredUrls.add(url);
                    const outcome = await saveOrUpdateBusiness(item, job);
                    if (outcome !== 'skipped') savedUrls.add(url);
                    job.totalFound = Math.max(Number(job.totalFound) || 0, discoveredUrls.size);
                    job.totalSaved = savedUrls.size;
                    await job.save();
                }
            });

            throwIfAborted(signal);
            for (const item of result.businesses || []) {
                const url = normalizeUrl(item?.sourceUrl);
                if (!url) continue;
                discoveredUrls.add(url);
                const outcome = await saveOrUpdateBusiness(item, job);
                if (outcome !== 'skipped') savedUrls.add(url);
            }

            job.totalFound = Math.max(Number(result.totalFound) || 0, discoveredUrls.size);
            job.totalSaved = savedUrls.size;

            if (result.captchaDetected || result.detailsBlocked) {
                if (attempt < MAX_CAPTCHA_RESTARTS) {
                    job.retryCount = attempt + 1;
                    await job.save();
                    publishLog('warn', `کپچا شناسایی شد؛ پیشرفت ذخیره شد. راه‌اندازی مجدد مرورگر (${attempt + 1}/${MAX_CAPTCHA_RESTARTS})`, {
                        jobId: String(job._id)
                    });
                    await restartGoogleMaps();
                    continue;
                }

                job.status = 'paused';
                job.errorMessage = 'پس از دو بار راه‌اندازی مجدد مرورگر، کپچا همچنان وجود دارد. صف برای بررسی دستی متوقف شد.';
                job.completedAt = new Date();
                await job.save();
                if (job.batchId) {
                    await SearchBatch.findByIdAndUpdate(job.batchId, {
                        status: 'paused', pauseRequested: true,
                        errorMessage: job.errorMessage, currentJobId: null
                    });
                }
                publishLog('error', job.errorMessage, { jobId: String(job._id) });
                return 'paused';
            }

            job.status = 'completed';
            job.completedAt = new Date();
            job.errorMessage = '';
            job.retryCount = attempt;
            await job.save();
            publishLog('success', `پایان جست‌وجو | ${job.category} در ${job.city} | پیدا: ${job.totalFound} | مرتبط با این عملیات: ${job.totalSaved}`, {
                jobId: String(job._id)
            });
            return 'completed';
        } catch (error) {
            if (signal?.reason === 'schedule') {
                job.status = 'pending';
                job.completedAt = undefined;
                job.errorMessage = 'پایان ساعت مجاز؛ ادامه جست‌وجو به بازه بعدی موکول شد.';
                job.totalFound = Math.max(Number(job.totalFound) || 0, discoveredUrls.size);
                job.totalSaved = Math.max(Number(job.totalSaved) || 0, savedUrls.size);
                await job.save();

                if (job.batchId) {
                    await SearchBatch.findByIdAndUpdate(job.batchId, {
                        $set: {
                            status: 'pending',
                            currentJobId: null,
                            errorMessage: '',
                            pauseRequested: false
                        }
                    });
                }

                publishLog('warn', 'جست‌وجو به دلیل پایان ساعت کاری متوقف شد؛ پیشرفت ذخیره شد و در بازه بعدی ادامه پیدا می‌کند.', {
                    jobId: String(job._id),
                    batchId: job.batchId ? String(job.batchId) : null
                });

                return 'scheduled';
            }

            if (signal?.aborted || error?.name === 'AbortError') {
                const kind = cancellationKind(signal);
                const archived = kind === 'discard' || (job.batchId && await SearchBatch.exists({ _id: job.batchId, status: 'archived' }));
                job.status = archived ? 'discarded' : 'paused';
                job.totalFound = Math.max(Number(job.totalFound) || 0, discoveredUrls.size);
                job.totalSaved = savedUrls.size;
                job.errorMessage = archived ? 'صف کنار گذاشته شد.' : 'عملیات جاری با توقف فوری متوقف شد؛ نتایج ذخیره‌شده حفظ شدند.';
                job.completedAt = new Date();
                await job.save();
                publishLog('warn', job.errorMessage, { jobId: String(job._id), batchId: job.batchId ? String(job.batchId) : null });
                return archived ? 'discarded' : 'paused';
            }

            job.status = 'failed';
            job.totalFound = Math.max(Number(job.totalFound) || 0, discoveredUrls.size);
            job.totalSaved = savedUrls.size;
            job.errorMessage = String(error?.message || error).slice(0, 2000);
            job.completedAt = new Date();
            await job.save();
            publishLog('error', `عملیات ناموفق شد: ${job.errorMessage}`, { jobId: String(job._id) });
            if (job.batchId) {
                const batch = await SearchBatch.findById(job.batchId);
                if (batch && batch.status !== 'archived') {
                    batch.status = 'failed';
                    batch.errorMessage = job.errorMessage;
                    batch.completedAt = new Date();
                    await batch.save();
                }
            }
            return 'failed';
        }
    }
    return 'paused';
}

async function findNextRunnableJob(batchId = null) {
    // در اجرای خودکار، فقط جست‌وجوهای دسته انتخاب‌شده مجاز هستند.
    if (batchId) {
        return SearchJob.find({
            batchId,
            status: 'pending'
        })
            .sort({ createdAt: 1, sequence: 1 })
            .limit(1)
            .lean();
    }

    const runnableBatchIds = await SearchBatch.find({
        status: { $in: ['pending', 'running'] },
        pauseRequested: false,
        archivedAt: null
    }).distinct('_id');

    return SearchJob.find({
        status: 'pending',
        $or: [
            { batchId: null },
            { batchId: { $in: runnableBatchIds } }
        ]
    })
        .sort({ createdAt: 1, sequence: 1 })
        .limit(1)
        .lean();
}

async function workerLoop() {
    if (workerRunning) return;

    workerRunning = true;

    // اگر اجرای خودکار برای یک دسته خاص باشد،
    // همین محدودیت تا پایان اجرای آن حفظ می‌شود.
    const targetBatchId = workerBatchFilter;

    try {
        while (true) {
            // خارج از بازه مجاز، عملیات جدیدی شروع نمی‌شود.
            if (!(await isSearchScheduleAllowed())) {
                publishLog(
                    'info',
                    'اجرای عملیات جدید به دلیل خارج بودن از ساعت مجاز متوقف شد.'
                );
                break;
            }

            const candidates = await findNextRunnableJob(targetBatchId);
            const candidate = candidates[0];

            if (!candidate) break;

            const job = await SearchJob.findById(candidate._id);

            if (!job || job.status !== 'pending') continue;

            if (job.batchId) {
                const batch = await SearchBatch.findById(job.batchId).lean();

                if (
                    !batch ||
                    batch.status === 'archived' ||
                    batch.pauseRequested ||
                    !['pending', 'running'].includes(batch.status)
                ) {
                    continue;
                }
            }

            // پیش از تغییر وضعیت جاب، زمان‌بندی دوباره بررسی می‌شود.
            if (!(await isSearchScheduleAllowed())) {
                publishLog(
                    'info',
                    'شروع عملیات جدید به بازه مجاز بعدی موکول شد.'
                );
                break;
            }

            const controller = new AbortController();

            let finish;

            const done = new Promise(resolve => {
                finish = resolve;
            });

            const key = job.batchId
                ? String(job.batchId)
                : `job:${job._id}`;

            const execution = {
                controller,
                jobId: String(job._id),
                done
            };

            activeExecutions.set(key, execution);

            let result;

            try {
                result = await executeJob(job, controller.signal);
            } finally {
                finish();

                if (activeExecutions.get(key) === execution) {
                    activeExecutions.delete(key);
                }
            }

            if (result === 'scheduled') {
                if (job.batchId) {
                    await refreshBatchCounters(job.batchId);
                }

                break;
            }

            if (job.batchId) {
                const batch = await refreshBatchCounters(job.batchId);

                if (result === 'paused' || result === 'discarded') {
                    break;
                }

                // شکست یک جست‌وجو نباید بقیه جست‌وجوهای همان صف را متوقف کند.
                if (batch?.pauseRequested || batch?.status === 'archived') {
                    break;
                }
            }

            // دور بعدی حلقه دوباره ساعت مجاز را بررسی می‌کند.
        }
    } catch (error) {
        publishLog(
            'error',
            `خطای Worker صف: ${error?.message || error}`
        );
    } finally {
        workerRunning = false;

        try {
            const scheduleAllowed = await isSearchScheduleAllowed();

            if (!scheduleAllowed) return;

            // اگر Worker برای یک دسته خاص اجرا شده،
            // فقط همان دسته را بررسی می‌کنیم.
            if (targetBatchId) {
                const pendingJobs = await SearchJob.exists({
                    batchId: targetBatchId,
                    status: 'pending'
                });

                if (pendingJobs) {
                    wakeSearchQueue(targetBatchId);
                } else {
                    if (workerBatchFilter === targetBatchId) {
                        workerBatchFilter = null;
                    }
                }

                return;
            }

            // رفتار عادی صف برای اجرای دستی
            const runnableBatchIds = await SearchBatch.find({
                status: { $in: ['pending', 'running'] },
                pauseRequested: false,
                archivedAt: null
            }).distinct('_id');

            const pendingJobs = await SearchJob.exists({
                status: 'pending',
                $or: [
                    { batchId: null },
                    { batchId: { $in: runnableBatchIds } }
                ]
            });

            if (pendingJobs) {
                wakeSearchQueue();
            }
        } catch (error) {
            publishLog(
                'error',
                `بررسی صف پس از پایان Worker ناموفق بود: ${error?.message || error}`
            );
        }
    }
}

export function wakeSearchQueue(batchId = null) {
    if (batchId) {
        workerBatchFilter = String(batchId);
    }

    if (workerRunning || workerScheduled) return;

    workerScheduled = true;

    setImmediate(() => {
        workerScheduled = false;

        workerLoop().catch(error => {
            publishLog(
                'error',
                `Worker: ${error?.message || error}`
            );
        });
    });
}

export async function recoverSearchQueue() {
    const archivedBatches = await SearchBatch.find({
        status: 'archived'
    }).distinct('_id');

    const pausedBatches = await SearchBatch.find({
        status: 'paused'
    }).distinct('_id');

    // دسته‌های آرشیوشده نباید دوباره اجرا شوند.
    if (archivedBatches.length) {
        await SearchJob.updateMany(
            {
                batchId: { $in: archivedBatches },
                status: { $in: ['pending', 'running', 'paused', 'failed'] }
            },
            {
                $set: {
                    status: 'discarded',
                    completedAt: new Date(),
                    errorMessage: 'صف کنار گذاشته شده است.'
                }
            }
        );
    }

    // اگر کاربر قبلاً صف را دستی متوقف کرده باشد،
    // آن صف همچنان متوقف باقی می‌ماند.
    if (pausedBatches.length) {
        await SearchJob.updateMany(
            {
                batchId: { $in: pausedBatches },
                status: 'running'
            },
            {
                $set: {
                    status: 'paused',
                    completedAt: new Date(),
                    errorMessage: 'سرور هنگام اجرای عملیات متوقف شده بود.'
                }
            }
        );
    }

    // جست‌وجوهای در حال اجرای مستقل از دسته
    // بعد از خاموشی از ابتدا آماده اجرا می‌شوند.
    await SearchJob.updateMany(
        {
            batchId: null,
            status: 'running'
        },
        {
            $set: {
                status: 'pending',
                completedAt: null,
                errorMessage: RESTART_FROM_BEGINNING_MARKER
            }
        }
    );

    // جست‌وجوهای در حال اجرای دسته‌های فعال
    // به pending برمی‌گردند و علامت شروع از ابتدا می‌گیرند.
    await SearchJob.updateMany(
        {
            batchId: {
                $nin: [...archivedBatches, ...pausedBatches]
            },
            status: 'running'
        },
        {
            $set: {
                status: 'pending',
                completedAt: null,
                errorMessage: RESTART_FROM_BEGINNING_MARKER
            }
        }
    );

    // دسته‌هایی که هنگام خاموشی در حال اجرا بودند،
    // دوباره آماده اجرا می‌شوند.
    await SearchBatch.updateMany(
        {
            status: 'running',
            pauseRequested: false,
            archivedAt: null
        },
        {
            $set: {
                status: 'pending',
                currentJobId: null
            }
        }
    );

    await SearchBatch.updateMany(
        {
            status: 'running',
            pauseRequested: true,
            archivedAt: null
        },
        {
            $set: {
                status: 'paused',
                currentJobId: null
            }
        }
    );

    publishLog(
        'success',
        'بازیابی صف انجام شد؛ جست‌وجوهای قطع‌شده برای شروع از ابتدا آماده شدند.'
    );
}

export async function resumeLatestIncompleteBatch() {
    const batches = await SearchBatch.find({
        status: 'pending',
        pauseRequested: false,
        archivedAt: null
    })
        .sort({ createdAt: -1 })
        .select('_id title')
        .lean();

    // از جدیدترین دسته شروع می‌کنیم.
    for (const batch of batches) {
        const pendingJob = await SearchJob.exists({
            batchId: batch._id,
            status: 'pending'
        });

        if (!pendingJob) continue;

        publishLog(
            'success',
            `شروع خودکار آخرین دسته ناتمام: ${batch.title}`
        );

        // Worker فقط همین دسته را اجرا می‌کند.
        wakeSearchQueue(batch._id);

        return batch;
    }

    publishLog(
        'info',
        'هیچ دسته ناتمام قابل اجرایی برای شروع خودکار وجود ندارد.'
    );

    return null;
}

async function abortBatchExecution(batchId, reason) {
    const execution = activeExecutions.get(String(batchId));
    if (!execution) return;
    execution.controller.abort(reason);
    // بستن مرورگر باعث می‌شود عملیات Puppeteer جاری نیز فوراً قطع شود.
    await closeReviewBrowser().catch(error => {
        publishLog('warn', `بستن مرورگر پس از درخواست توقف ناموفق بود: ${error?.message || error}`, { batchId: String(batchId) });
    });
    await execution.done;
}

export async function pauseSearchBatch(batchId) {
    if (!mongoose.isValidObjectId(batchId)) throw new Error('شناسه دسته جست‌وجو نامعتبر است.');
    const batch = await SearchBatch.findById(batchId);
    if (!batch || batch.status === 'archived') return null;

    batch.pauseRequested = true;
    batch.status = 'paused';
    await batch.save();

    await abortBatchExecution(batchId, 'pause');
    await SearchJob.updateMany(
        { batchId, status: 'pending' },
        { $set: { status: 'paused', errorMessage: 'در انتظار ادامه صف متوقف شد.' } }
    );
    await refreshBatchCounters(batchId);
    publishLog('warn', 'توقف فوری صف انجام شد؛ داده‌های کسب‌وکار ذخیره‌شده حفظ شدند.', { batchId: String(batchId) });
    return SearchBatch.findById(batchId).lean();
}

export async function discardSearchBatch(batchId) {
    if (!mongoose.isValidObjectId(batchId)) throw new Error('شناسه دسته جست‌وجو نامعتبر است.');
    const batch = await SearchBatch.findById(batchId);
    if (!batch) return null;
    if (batch.status === 'archived') return batch.toObject();

    // ابتدا دسته از چرخه انتخاب Worker خارج می‌شود تا هیچ جاب تازه‌ای شروع نشود.
    batch.status = 'archived';
    batch.archivedAt = new Date();
    batch.pauseRequested = true;
    batch.currentJobId = null;
    await batch.save();

    await abortBatchExecution(batchId, 'discard');
    await SearchJob.updateMany(
        { batchId, status: { $in: ['pending', 'running', 'paused', 'failed', 'cancelled'] } },
        { $set: { status: 'discarded', completedAt: new Date(), errorMessage: 'صف توسط کاربر کنار گذاشته شد.' } }
    );
    publishLog('warn', 'صف جست‌وجو کنار گذاشته شد؛ اطلاعات کسب‌وکارهای ذخیره‌شده حذف نشدند.', { batchId: String(batchId) });
    return SearchBatch.findById(batchId).lean();
}


export async function resumeSearchBatch(batchId) {
    if (!mongoose.isValidObjectId(batchId)) {
        throw new Error('شناسه دسته جست‌وجو نامعتبر است.');
    }

    let batch = await SearchBatch.findById(batchId);


    // اگر صف در حال اجراست، کلیک روی ادامه نباید عملیات جاری را قطع کند.
    if (
        batch &&
        batch.status === 'running' &&
        !batch.pauseRequested
    ) {
        publishLog(
            'info',
            'صف در حال اجراست و نیازی به شروع مجدد ندارد.',
            { batchId: String(batchId) }
        );

        return batch.toObject();
    }


    if (!batch || batch.status === 'archived' || batch.archivedAt) {
        return null;
    }

    // مرحله اول: موقتاً صف را متوقف می‌کنیم
    // تا عملیات جدیدی از این دسته شروع نشود.
    batch.pauseRequested = true;
    batch.status = 'paused';
    await batch.save();

    // اگر عملیاتی در حال اجراست، آن را متوقف می‌کنیم
    // و منتظر ذخیره وضعیت نهایی آن می‌مانیم.
    await abortBatchExecution(batchId, 'pause');

    // وضعیت دسته را دوباره بررسی می‌کنیم.
    batch = await SearchBatch.findById(batchId);

    if (!batch || batch.status === 'archived' || batch.archivedAt) {
        return null;
    }

    // تمام عملیات‌های ناتمام برای اجرای کاملاً تازه آماده می‌شوند.
    // عملیات‌های completed به هیچ عنوان تغییر نمی‌کنند.
    await SearchJob.updateMany(
        {
            batchId,
            status: {
                $in: ['pending', 'paused', 'failed', 'running']
            }
        },
        {
            $set: {
                status: 'pending',
                errorMessage: RESTART_FROM_BEGINNING_MARKER,
                completedAt: null
            }
        }
    );

    // آماده‌سازی مجدد دسته
    batch.pauseRequested = false;
    batch.status = 'pending';
    batch.errorMessage = '';
    batch.completedAt = undefined;
    batch.currentJobId = null;

    await batch.save();

    // به‌روزرسانی آمار دسته
    await refreshBatchCounters(batchId);

    publishLog(
        'success',
        'ادامه صف: تمام عملیات‌های ناتمام از ابتدا و با جست‌وجوی تازه اجرا خواهند شد.',
        { batchId: String(batchId) }
    );

    // فقط همین دسته اجرا شود.
    wakeSearchQueue(batchId);

    return SearchBatch.findById(batchId).lean();
}



export async function pauseSearchQueueForSchedule() {
    const executions = [...activeExecutions.values()];

    // ابتدا همه عملیات جاری را با علت توقف زمان‌بندی لغو می‌کنیم.
    for (const execution of executions) {
        execution.controller.abort('schedule');
    }

    // سپس مرورگر را کاملاً می‌بندیم.
    await closeReviewBrowser().catch(error => {
        publishLog('error', `بستن Chrome در پایان ساعت کاری ناموفق بود: ${error?.message || error}`);
    });

    // صبر می‌کنیم تا وضعیت Jobها در دیتابیس ذخیره شود.
    await Promise.all(executions.map(execution => execution.done));

    publishLog('success', 'Chrome بسته شد؛ صف برای شروع بازه مجاز بعدی آماده است.');
}