import SearchSchedule from '../models/SearchSchedule.js';
import { publishLog } from '../utils/live-logs.js';


const TIMEZONE = 'Asia/Tehran';
const CHECK_INTERVAL = 15000;

let schedulerTimer = null;
let schedulerCallback = null;
let lastAllowedState = null;
let checking = false;
let schedulerStopCallback = null;

const DEFAULT_SETTINGS = {
    enabled: false,
    daysOfWeek: [0, 1, 2, 3, 4, 5, 6],
    startTime: '09:00',
    endTime: '18:00',
    timezone: TIMEZONE
};

function normalizeSettings(settings) {
    return {
        enabled: Boolean(settings?.enabled),
        daysOfWeek: Array.isArray(settings?.daysOfWeek)
            ? settings.daysOfWeek
            : DEFAULT_SETTINGS.daysOfWeek,
        startTime: settings?.startTime || DEFAULT_SETTINGS.startTime,
        endTime: settings?.endTime || DEFAULT_SETTINGS.endTime,
        timezone: TIMEZONE
    };
}

export async function getSearchSchedule() {
    let settings = await SearchSchedule.findOne({ key: 'global' }).lean();

    if (!settings) {
        const created = await SearchSchedule.create({
            key: 'global',
            ...DEFAULT_SETTINGS
        });

        settings = created.toObject();
    }

    return normalizeSettings(settings);
}

function getTehranTimeParts(date = new Date()) {
    const parts = new Intl.DateTimeFormat('en-US', {
        timeZone: TIMEZONE,
        weekday: 'short',
        hour: '2-digit',
        minute: '2-digit',
        hourCycle: 'h23'
    }).formatToParts(date);

    const values = Object.fromEntries(
        parts.map(part => [part.type, part.value])
    );

    const weekdayMap = {
        Sun: 0,
        Mon: 1,
        Tue: 2,
        Wed: 3,
        Thu: 4,
        Fri: 5,
        Sat: 6
    };

    return {
        day: weekdayMap[values.weekday],
        time: `${values.hour}:${values.minute}`
    };
}

export async function isSearchScheduleAllowed() {
    const settings = await getSearchSchedule();

    // زمان‌بندی خاموش باشد، محدودیتی برای Worker وجود ندارد.
    if (!settings.enabled) return true;

    if (!settings.daysOfWeek.length) return false;

    const { day, time } = getTehranTimeParts();

    if (!settings.daysOfWeek.includes(day)) return false;

    // بازه شبانه مانند 22:00 تا 06:00 پشتیبانی نمی‌شود.
    // برای جلوگیری از رفتار مبهم، ساعت شروع باید کمتر از ساعت پایان باشد.
    return time >= settings.startTime && time < settings.endTime;
}

export async function saveSearchSchedule(input) {
    const enabled = input?.enabled === true;
    const startTime = String(input?.startTime || '');
    const endTime = String(input?.endTime || '');
    const daysOfWeek = input?.daysOfWeek;

    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(startTime)) {
        throw new Error('ساعت شروع معتبر نیست.');
    }

    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(endTime)) {
        throw new Error('ساعت پایان معتبر نیست.');
    }

    if (startTime >= endTime) {
        throw new Error('ساعت پایان باید بعد از ساعت شروع باشد.');
    }

    if (
        !Array.isArray(daysOfWeek) ||
        daysOfWeek.length === 0 ||
        daysOfWeek.some(day =>
            !Number.isInteger(day) || day < 0 || day > 6
        ) ||
        new Set(daysOfWeek).size !== daysOfWeek.length
    ) {
        throw new Error('حداقل یک روز معتبر از هفته را انتخاب کن.');
    }

    const settings = await SearchSchedule.findOneAndUpdate(
        { key: 'global' },
        {
            $set: {
                enabled,
                startTime,
                endTime,
                daysOfWeek,
                timezone: TIMEZONE
            },
            $setOnInsert: {
                key: 'global'
            }
        },
        {
            new: true,
            upsert: true,
            runValidators: true,
            setDefaultsOnInsert: true
        }
    ).lean();

    publishLog(
        'success',
        enabled
            ? `زمان‌بندی فعال شد: ${startTime} تا ${endTime}`
            : 'محدودیت زمان‌بندی غیرفعال شد.'
    );

    await checkScheduleAndWake();

    return normalizeSettings(settings);
}

async function checkScheduleAndWake() {
    if (checking) return;

    checking = true;

    try {
        const allowed = await isSearchScheduleAllowed();

        // اولین بررسی فقط وضعیت فعلی را ثبت می‌کند.
        // بنابراین با روشن شدن سرور، صف‌های در انتظار خودکار شروع نمی‌شوند.
        if (lastAllowedState === null) {
            lastAllowedState = allowed;
            return;
        }

        // شروع بازه مجاز
        if (allowed && lastAllowedState === false) {
            publishLog(
                'success',
                'بازه مجاز اجرای جست‌وجو آغاز شد؛ صف آماده ادامه کار است.'
            );

            schedulerCallback?.();
        }

        // پایان بازه مجاز
        else if (!allowed && lastAllowedState === true) {
            publishLog(
                'warn',
                'بازه مجاز اجرای جست‌وجو پایان یافت؛ عملیات جاری متوقف می‌شود.'
            );

            await schedulerStopCallback?.();
        }

        lastAllowedState = allowed;

    } catch (error) {
        publishLog(
            'error',
            `بررسی زمان‌بندی ناموفق بود: ${error?.message || error}`
        );
    } finally {
        checking = false;
    }
}

export function startSearchScheduler(onAllowed, onDisallowed) {
    schedulerCallback = onAllowed;
    schedulerStopCallback = onDisallowed;

    if (schedulerTimer) {
        clearInterval(schedulerTimer);
    }

    lastAllowedState = null;

    checkScheduleAndWake();

    schedulerTimer = setInterval(() => {
        checkScheduleAndWake();
    }, CHECK_INTERVAL);

    publishLog('info', 'سرویس زمان‌بندی جست‌وجو راه‌اندازی شد.');
}