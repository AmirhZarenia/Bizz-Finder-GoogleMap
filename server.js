import 'dotenv/config';
import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { connectDatabase } from './config/database.js';
import businessRoutes from './routes/business.routes.js';
import searchRoutes from './routes/search.routes.js';

import {
    recoverSearchQueue,
    resumeLatestIncompleteBatch,
    wakeSearchQueue,
    pauseSearchQueueForSchedule
} from './services/search-queue.service.js';

import {
    startSearchScheduler
} from './services/search-scheduler.service.js';

import {
    getRecentLogs,
    publishLog,
    subscribeLogs
} from './utils/live-logs.js';

const app = express();
const PORT = Number(process.env.PORT) || 3000;

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

app.disable('x-powered-by');

app.use(helmet({
    contentSecurityPolicy: {
        directives: {
            scriptSrc: ["'self'", "'unsafe-inline'"],
            styleSrc: [
                "'self'",
                "'unsafe-inline'",
                'https://fonts.googleapis.com'
            ],
            fontSrc: [
                "'self'",
                'https://fonts.gstatic.com',
                'data:'
            ],
            imgSrc: ["'self'", 'data:', 'https:'],
            connectSrc: ["'self'"]
        }
    }
}));

app.use(cors());
app.use(express.json({ limit: '100kb' }));
app.use(express.static(path.join(__dirname, 'public')));

app.get('/api/health', (req, res) => {
    res.json({
        success: true,
        service: 'Shiraz-Business-Finder',
        status: 'running',
        timestamp: new Date().toISOString()
    });
});

app.get('/api/logs/stream', (req, res) => {
    res.status(200);
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');

    res.flushHeaders?.();
    res.write('retry: 3000\n\n');

    for (const entry of getRecentLogs()) {
        res.write(
            `id: ${entry.id}\nevent: log\ndata: ${JSON.stringify(entry)}\n\n`
        );
    }

    const unsubscribe = subscribeLogs(entry => {
        if (!res.writableEnded) {
            res.write(
                `id: ${entry.id}\nevent: log\ndata: ${JSON.stringify(entry)}\n\n`
            );
        }
    });

    const heartbeat = setInterval(() => {
        if (!res.writableEnded) {
            res.write(': heartbeat\n\n');
        }
    }, 20000);

    req.on('close', () => {
        clearInterval(heartbeat);
        unsubscribe();

        if (!res.writableEnded) {
            res.end();
        }
    });
});

app.use('/api/businesses', businessRoutes);
app.use('/api/search-jobs', searchRoutes);

app.use((req, res) => {
    res.status(404).json({
        success: false,
        message: 'مسیر موردنظر پیدا نشد.'
    });
});

app.use((error, req, res, next) => {
    publishLog(
        'error',
        `خطای API: ${error?.message || error}`
    );

    if (res.headersSent) return next(error);

    res.status(500).json({
        success: false,
        message: error?.message || 'خطای داخلی سرور رخ داد.'
    });
});

async function startServer() {
    try {
        await connectDatabase();

        publishLog('success', 'اتصال به MongoDB برقرار شد.');

        // ابتدا وضعیت صف از دیتابیس بازیابی می‌شود.
        await recoverSearchQueue();

        // سپس آخرین دسته ناتمام به‌صورت خودکار اجرا می‌شود.
        await resumeLatestIncompleteBatch();

        // زمان‌بندی بعد از بازیابی صف راه‌اندازی می‌شود.
        startSearchScheduler(
            wakeSearchQueue,
            pauseSearchQueueForSchedule
        );

        app.listen(PORT, '127.0.0.1', () => {
            publishLog(
                'success',
                `Shiraz-Business-Finder اجرا شد: http://localhost:${PORT}`
            );
        });
    } catch (error) {
        publishLog(
            'error',
            `راه‌اندازی سرور ناموفق بود: ${error?.message || error}`
        );

        process.exitCode = 1;
    }
}

startServer();