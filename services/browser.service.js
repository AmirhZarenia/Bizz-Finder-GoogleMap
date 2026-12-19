
import puppeteer from 'puppeteer';
import fs from 'node:fs/promises';
import path from 'node:path';
import 'dotenv/config';

const SESSION_DIR = path.resolve(
    process.env.GMAPS_SESSION_DIR || './google_maps_session'
);

const CHROME_PATH =
    process.env.CHROME_PATH ||
    'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe';

let browser;
let page;

// جلوگیری از تداخل عملیات باز، بسته و راه‌اندازی مجدد مرورگر
let browserLifecycle = Promise.resolve();

function withBrowserLock(operation) {
    const task = browserLifecycle.then(operation, operation);
    browserLifecycle = task.catch(() => { });
    return task;
}

function browserIsUsable(candidate = browser) {
    try {
        return Boolean(candidate && candidate.isConnected());
    } catch {
        return false;
    }
}

async function closeGoogleMapsInternal() {
    const oldBrowser = browser;

    browser = undefined;
    page = undefined;

    if (browserIsUsable(oldBrowser)) {
        await oldBrowser.close().catch(error => {
            console.warn(
                '[GoogleMaps] بستن مرورگر ناموفق بود:',
                error?.message || error
            );
        });
    }
}

async function openGoogleMapsInternal() {
    if (browserIsUsable()) {
        try {
            const pages = await browser.pages();

            if (!page || page.isClosed()) {
                page = pages.find(p => !p.isClosed());
            }

            if (!page) {
                page = await browser.newPage();
            }

            page.setDefaultNavigationTimeout(45000);
            page.setDefaultTimeout(20000);

            const allPages = await browser.pages();

            for (const extraPage of allPages) {
                if (extraPage !== page && !extraPage.isClosed()) {
                    await extraPage.close().catch(() => { });
                }
            }

            return { browser, page };

        } catch (error) {
            console.warn(
                '[GoogleMaps] مرورگر قبلی قابل استفاده نیست:',
                error?.message || error
            );

            await closeGoogleMapsInternal();
        }
    }

    await fs.mkdir(SESSION_DIR, { recursive: true });

    const options = {
        headless: false,
        userDataDir: SESSION_DIR,
        defaultViewport: {
            width: 1365,
            height: 900
        },
        args: [
            '--no-sandbox',
            '--disable-dev-shm-usage'
        ]
    };

    const chromeExists = await fs.access(CHROME_PATH)
        .then(() => true)
        .catch(() => false);

    if (chromeExists) {
        options.executablePath = CHROME_PATH;
    }

    console.log('[GoogleMaps] در حال راه‌اندازی مرورگر...');

    const newBrowser = await puppeteer.launch(options);

    try {
        const pages = await newBrowser.pages();

        const newPage = pages.find(p => !p.isClosed())
            || await newBrowser.newPage();

        newPage.setDefaultNavigationTimeout(45000);
        newPage.setDefaultTimeout(20000);

        browser = newBrowser;
        page = newPage;

        newBrowser.on('disconnected', () => {
            if (browser === newBrowser) {
                browser = undefined;
                page = undefined;

                console.warn(
                    '[GoogleMaps] اتصال مرورگر قطع شد.'
                );
            }
        });

        const allPages = await newBrowser.pages();

        for (const extraPage of allPages) {
            if (extraPage !== newPage && !extraPage.isClosed()) {
                await extraPage.close().catch(() => { });
            }
        }

        console.log('[GoogleMaps] مرورگر آماده است.');

        return {
            browser: newBrowser,
            page: newPage
        };

    } catch (error) {
        await newBrowser.close().catch(() => { });

        if (browser === newBrowser) {
            browser = undefined;
            page = undefined;
        }

        throw error;
    }
}

export function openGoogleMaps() {
    return withBrowserLock(openGoogleMapsInternal);
}

export function restartGoogleMaps() {
    return withBrowserLock(async () => {
        console.warn('[GoogleMaps] راه‌اندازی مجدد مرورگر...');

        await closeGoogleMapsInternal();

        return openGoogleMapsInternal();
    });
}

export async function isGoogleBlocked(targetPage = page) {
    if (!targetPage) return false;

    try {
        if (targetPage.isClosed()) return false;

        if (/google\.[^/]+\/sorry\/index/i.test(targetPage.url())) {
            return true;
        }

        return await targetPage.evaluate(() => {
            const body = document.body?.innerText || '';
            const html = document.documentElement?.innerHTML || '';

            return /unusual traffic|captcha|verify you are human|our systems have detected|recaptcha/i.test(body) ||
                /g-recaptcha|recaptcha/i.test(html);
        });

    } catch {
        return false;
    }
}

function throwIfAborted(signal) {
    if (signal?.aborted) {
        const error = new Error('عملیات جست‌وجو متوقف شد.');
        error.name = 'AbortError';
        throw error;
    }
}

function isBodyWaitFailure(error) {
    return /waiting for selector [`'"]?body[`'"]? failed|waiting for selector.*body.*failed/i
        .test(error?.message || String(error));
}

function isNavigationTimeout(error) {
    const message = error?.message || String(error);

    return /navigation timeout|timeout.*navigation|navigation.*timed out/i
        .test(message);
}

function isRecoverableNavigationFailure(error) {
    const message = error?.message || String(error);

    return (
        isBodyWaitFailure(error) ||
        isNavigationTimeout(error) ||
        /مهلت انتظار برای بارگذاری نتایج Google Maps تمام شد/i.test(message)
    );
}

function waitBeforeRetry(ms, signal) {
    return new Promise((resolve, reject) => {
        throwIfAborted(signal);

        const timer = setTimeout(() => {
            signal?.removeEventListener('abort', onAbort);
            resolve();
        }, ms);

        const onAbort = () => {
            clearTimeout(timer);
            signal?.removeEventListener('abort', onAbort);

            const error = new Error('عملیات جست‌وجو متوقف شد.');
            error.name = 'AbortError';

            reject(error);
        };

        signal?.addEventListener('abort', onAbort, { once: true });
    });
}

/**
 * تشخیص نوع صفحه جست‌وجوی Google Maps:
 *
 * feed        = فهرست چندنتیجه‌ای
 * single-place = صفحه مستقیم یک مکان
 * place-links = لینک نتایج بدون feed
 * no-results  = بدون نتیجه
 * blocked     = کپچا یا محدودیت
 */
async function waitForMapsResults(targetPage, signal) {
    throwIfAborted(signal);

    try {
        const handle = await targetPage.waitForFunction(() => {
            const currentUrl = location.href;

            const feed = document.querySelector('[role="feed"]');

            const heading = document.querySelector('h1');

            const headingText = (
                heading?.innerText ||
                heading?.textContent ||
                ''
            ).replace(/\s+/g, ' ').trim();

            const isSinglePlace =
                /\/maps\/place\//i.test(currentUrl) &&
                headingText.length > 0;

            const bodyText = document.body?.innerText || '';

            const noResults =
                /no results|couldn't find|no places found|نتیجه‌ای یافت نشد|موردی پیدا نشد/i
                    .test(bodyText);

            const blocked =
                /unusual traffic|captcha|verify you are human|our systems have detected|recaptcha/i
                    .test(bodyText) ||
                /google\.[^/]+\/sorry\/index/i.test(currentUrl);

            if (blocked) return 'blocked';

            // وجود feed یعنی صفحه فهرست نتایج است.
            if (feed) return 'feed';

            // اگر گوگل مستقیماً یک مکان را باز کرده باشد.
            if (isSinglePlace) return 'single-place';

            // حالت جایگزین: لینک نتایج وجود دارد ولی feed ساخته نشده.
            const placeLinks = document.querySelectorAll(
                'a[href*="/maps/place/"]'
            );

            if (placeLinks.length > 0) return 'place-links';

            if (noResults) return 'no-results';

            return false;

        }, {
            timeout: 30000,
            polling: 500
        });

        const state = await handle.jsonValue();
        await handle.dispose();

        throwIfAborted(signal);

        return state;

    } catch (error) {
        throwIfAborted(signal);

        if (
            /browser has disconnected|target closed|session closed|connection closed|target crashed/i
                .test(error?.message || '')
        ) {
            throw error;
        }

        throw new Error(
            'مهلت انتظار برای بارگذاری نتایج Google Maps تمام شد.'
        );
    }
}

export async function openMapsSearch({ city, category, signal }) {
    throwIfAborted(signal);

    const query = [city, category]
        .filter(Boolean)
        .join(' ')
        .trim();

    if (!query) {
        throw new Error('عبارت جست‌وجو خالی است.');
    }

    const url =
        'https://www.google.com/maps/search/' +
        encodeURIComponent(query);

    const maxRecoveries = 2;
    let lastError;

    for (let attempt = 0; attempt <= maxRecoveries; attempt++) {
        throwIfAborted(signal);

        try {
            const {
                browser: activeBrowser,
                page: activePage
            } = await openGoogleMaps();

            throwIfAborted(signal);

            if (activePage.isClosed()) {
                throw new Error('صفحه Google Maps بسته شده است.');
            }

            // پاک کردن صفحه جست‌وجوی قبلی
            await activePage.goto('about:blank', {
                waitUntil: 'domcontentloaded',
                timeout: 15000
            });

            throwIfAborted(signal);

            // جست‌وجوی جدید
            await activePage.goto(url, {
                waitUntil: 'domcontentloaded',
                timeout: 45000
            });

            throwIfAborted(signal);

            await activePage.waitForSelector('body', {
                timeout: 15000
            });

            throwIfAborted(signal);

            const readiness = await waitForMapsResults(
                activePage,
                signal
            );

            throwIfAborted(signal);

            if (
                readiness === 'blocked' ||
                await isGoogleBlocked(activePage)
            ) {
                throw new Error(
                    'Google محدودیت یا کپچا نمایش داده است.'
                );
            }

            if (readiness === 'no-results') {
                console.warn(
                    `[GoogleMaps] نتیجه‌ای برای عبارت «${query}» پیدا نشد.`
                );
            }

            console.log(
                `[GoogleMaps] نوع صفحه نتایج: ${readiness}`
            );

            console.log(
                `[GoogleMaps] جست‌وجوی جدید باز شد: ${query}`
            );

            console.log(
                `[GoogleMaps] آدرس صفحه: ${activePage.url()}`
            );

            return {
                browser: activeBrowser,
                page: activePage,
                query,
                url,
                readiness
            };

        } catch (error) {
            if (
                signal?.aborted ||
                error?.name === 'AbortError'
            ) {
                throw error;
            }

            lastError = error;

            if (
                !isRecoverableNavigationFailure(error) ||
                attempt >= maxRecoveries
            ) {
                throw error;
            }

            console.warn(
                `[GoogleMaps] خطای بارگذاری؛ تلاش مجدد ${attempt + 1}/${maxRecoveries}`
            );

            console.warn(
                `[GoogleMaps] علت: ${error?.message || error}`
            );

            try {
                await restartGoogleMaps();

                console.log(
                    '[GoogleMaps] مرورگر مجدداً راه‌اندازی شد.'
                );

            } catch (recoveryError) {
                console.error(
                    '[GoogleMaps] بازیابی مرورگر ناموفق:',
                    recoveryError?.message || recoveryError
                );
            }

            await waitBeforeRetry(2500, signal);
        }
    }

    throw lastError || new Error(
        'بازکردن صفحه جست‌وجوی Google Maps ناموفق بود.'
    );
}

export function closeReviewBrowser() {
    return withBrowserLock(closeGoogleMapsInternal);
}
