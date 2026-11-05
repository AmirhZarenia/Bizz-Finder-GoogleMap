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
let launchPromise;

function browserIsUsable(candidate = browser) {
    try {
        return Boolean(candidate && candidate.isConnected());
    } catch {
        return false;
    }
}

export async function openGoogleMaps() {
    if (browserIsUsable() && page && !page.isClosed()) {
        return { browser, page };
    }

    if (launchPromise) {
        await launchPromise;
        if (browserIsUsable() && page && !page.isClosed()) {
            return { browser, page };
        }
    }

    launchPromise = (async () => {
        await fs.mkdir(SESSION_DIR, { recursive: true });

        const options = {
            headless: false,
            userDataDir: SESSION_DIR,
            defaultViewport: { width: 1365, height: 900 },
            args: ['--no-sandbox']
        };

        const chromeExists = await fs.access(CHROME_PATH)
            .then(() => true)
            .catch(() => false);

        if (chromeExists) options.executablePath = CHROME_PATH;

        const newBrowser = await puppeteer.launch(options);

        try {
            const newPage = await newBrowser.newPage();
            newPage.setDefaultNavigationTimeout(45000);
            newPage.setDefaultTimeout(20000);

            newBrowser.on('disconnected', () => {
                if (browser === newBrowser) {
                    browser = undefined;
                    page = undefined;
                }
            });

            browser = newBrowser;
            page = newPage;

            await page.goto('https://www.google.com/maps', {
                waitUntil: 'domcontentloaded',
                timeout: 45000
            });

            return { browser, page };
        } catch (error) {
            if (newBrowser.isConnected()) {
                await newBrowser.close().catch(() => { });
            }
            if (browser === newBrowser) {
                browser = undefined;
                page = undefined;
            }
            throw error;
        }
    })();

    try {
        return await launchPromise;
    } finally {
        launchPromise = undefined;
    }
}

/** Detects a Google CAPTCHA / traffic-limit page. It does not attempt to bypass it. */
export async function isGoogleBlocked(targetPage = page) {
    if (!targetPage) return false;

    try {
        if (targetPage.isClosed()) return false;
        if (/google\.[^/]+\/sorry\/index/i.test(targetPage.url())) return true;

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

export async function restartGoogleMaps() {
    const oldBrowser = browser;
    browser = undefined;
    page = undefined;

    if (browserIsUsable(oldBrowser)) {
        await oldBrowser.close().catch(error => {
            console.warn('[GoogleMaps] بستن مرورگر قبلی ناموفق بود:', error.message);
        });
    }

    return openGoogleMaps();
}

function throwIfAborted(signal) {
    if (signal?.aborted) {
        const error = new Error('عملیات جست‌وجو متوقف شد.');
        error.name = 'AbortError';
        throw error;
    }
}

export async function openMapsSearch({ city, category, signal }) {
    throwIfAborted(signal);
    const { browser: activeBrowser, page: activePage } = await openGoogleMaps();
    throwIfAborted(signal);
    const query = [category, city].filter(Boolean).join(' ').trim();
    const url = 'https://www.google.com/maps/search/' + encodeURIComponent(query);

    await activePage.goto(url, {
        waitUntil: 'domcontentloaded',
        timeout: 45000
    });
    throwIfAborted(signal);
    await activePage.waitForSelector('body', { timeout: 15000 });
    await new Promise((resolve, reject) => {
        const onAbort = () => {
            clearTimeout(timer);
            const error = new Error('عملیات جست‌وجو متوقف شد.');
            error.name = 'AbortError';
            reject(error);
        };
        const timer = setTimeout(() => {
            signal?.removeEventListener('abort', onAbort);
            resolve();
        }, 3500);
        if (signal?.aborted) onAbort();
        else signal?.addEventListener('abort', onAbort, { once: true });
    });
    throwIfAborted(signal);

    return { browser: activeBrowser, page: activePage, query, url };
}

export async function closeReviewBrowser() {
    const oldBrowser = browser;
    browser = undefined;
    page = undefined;

    if (browserIsUsable(oldBrowser)) {
        await oldBrowser.close();
    }
}