
import {
    openMapsSearch,
    restartGoogleMaps,
    isGoogleBlocked
} from './browser.service.js';

import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';

const MAX_RESULTS = 300;
const MAX_SCROLLS = 120;
const SCROLL_DELAY_MS = 1800;
const MAX_STAGNANT_ROUNDS = 8;
const MAX_BROWSER_RECOVERIES = 2;
const DETAIL_DELAY_MS = 1200;
const DETAIL_NAVIGATION_TIMEOUT_MS = 30000;

function throwIfAborted(signal) {
    if (signal?.aborted) {
        const error = new Error(
            signal.reason === 'discard'
                ? 'صف کنار گذاشته شد.'
                : 'صف متوقف شد.'
        );

        error.name = 'AbortError';
        error.reason = signal.reason;

        throw error;
    }
}

const sleep = (ms, signal) => new Promise((resolve, reject) => {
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

// وضعیت خزش روی دیسک نگه‌داری می‌شود.
const CHECKPOINT_DIR = path.resolve(
    process.env.GMAPS_CHECKPOINT_DIR || './crawl_checkpoints'
);

function checkpointPathFor(query) {
    const id = createHash('sha256')
        .update(query)
        .digest('hex')
        .slice(0, 24);

    return path.join(
        CHECKPOINT_DIR,
        `google-maps-${id}.json`
    );
}

async function readCheckpoint(filePath) {
    try {
        return JSON.parse(
            await fs.readFile(filePath, 'utf8')
        );

    } catch (error) {
        if (error?.code !== 'ENOENT') {
            console.warn(
                '[GoogleMaps] خواندن checkpoint ناموفق بود:',
                error?.message || error
            );
        }

        return null;
    }
}

async function writeCheckpoint(filePath, data) {
    await fs.mkdir(
        path.dirname(filePath),
        { recursive: true }
    );

    const temporaryPath = `${filePath}.tmp`;

    await fs.writeFile(
        temporaryPath,
        JSON.stringify(data, null, 2),
        'utf8'
    );

    await fs.rename(temporaryPath, filePath);
}

async function removeCheckpoint(filePath) {
    await fs.rm(filePath, { force: true }).catch(() => { });
}

function normalizeUrl(value) {
    try {
        const url = new URL(value);

        url.search = '';
        url.hash = '';

        return url.toString().replace(/\/$/, '');

    } catch {
        return String(value || '').trim();
    }
}

function cleanText(value) {
    return String(value || '').replace(/\s+/g, ' ').trim();
}

function isBrowserFailure(error) {
    return /browser has disconnected|target closed|session closed|connection closed|protocol error.*target|target crashed|most likely the page has been closed|browser disconnected/i
        .test(error?.message || String(error));
}

async function readDetails(page) {
    return page.evaluate(() => {
        const text = element => (
            element?.innerText ||
            element?.textContent ||
            ''
        ).replace(/\s+/g, ' ').trim();

        const label = element => (
            element?.getAttribute('aria-label') || ''
        ).replace(/\s+/g, ' ').trim();

        const firstMatch = selectors => {
            for (const selector of selectors) {
                const element = document.querySelector(selector);

                if (element) return element;
            }

            return null;
        };

        const name = text(document.querySelector('h1'));

        const addressElement = firstMatch([
            '[data-item-id="address"]',
            'button[aria-label^="آدرس:"]',
            'button[aria-label^="Address:"]',
            '[data-item-id*="address"]'
        ]);

        const phoneElement = firstMatch([
            '[data-item-id^="phone:tel:"]',
            'button[aria-label^="تلفن:"]',
            'button[aria-label^="شماره تلفن:"]',
            'button[aria-label^="Phone:"]'
        ]);

        const websiteElement = firstMatch([
            'a[data-item-id="authority"]',
            '[data-item-id="authority"] a',
            'a[aria-label^="وب‌سایت:"]',
            'a[aria-label^="وب سایت:"]',
            'a[aria-label^="Website:"]'
        ]);

        let address = addressElement
            ? (label(addressElement) || text(addressElement))
            : '';

        let phone = phoneElement
            ? (label(phoneElement) || text(phoneElement))
            : '';

        const website = websiteElement
            ? (
                websiteElement.href ||
                label(websiteElement) ||
                text(websiteElement)
            )
            : '';

        if (!address) {
            const element = [
                ...document.querySelectorAll('[aria-label]')
            ].find(el =>
                /^(آدرس|نشانی|address)\s*:/i.test(label(el))
            );

            if (element) address = label(element);
        }

        if (!phone) {
            const element = [
                ...document.querySelectorAll('[aria-label]')
            ].find(el =>
                /^(تلفن|شماره تلفن|تماس|phone)\s*:/i.test(label(el))
            );

            if (element) phone = label(element);
        }

        const bodyText = (
            document.body?.innerText || ''
        ).slice(0, 1800);

        const blocked =
            /unusual traffic|captcha|verify you are human|our systems have detected|recaptcha/i
                .test(bodyText) ||
            /google\.[^/]+\/sorry\/index/i.test(location.href);

        return {
            name,
            address,
            phone,
            website,
            blocked,
            title: document.title
        };
    });
}

async function extractBusinessDetails(
    item,
    getPage,
    setPage,
    searchUrl,
    signal
) {
    let attempts = 0;

    while (attempts < 2) {
        throwIfAborted(signal);

        let page = getPage();

        try {
            if (!page || page.isClosed()) {
                throwIfAborted(signal);

                const recovered = await restartGoogleMaps();

                page = recovered.page;
                setPage(page);

                await page.goto(searchUrl, {
                    waitUntil: 'domcontentloaded',
                    timeout: 45000
                });
            }

            throwIfAborted(signal);

            await page.goto(item.sourceUrl, {
                waitUntil: 'domcontentloaded',
                timeout: DETAIL_NAVIGATION_TIMEOUT_MS
            });

            throwIfAborted(signal);

            await sleep(DETAIL_DELAY_MS, signal);

            throwIfAborted(signal);

            if (await isGoogleBlocked(page)) {
                return {
                    success: false,
                    blocked: true,
                    error: 'صفحه محدودیت یا کپچای گوگل نمایش داده شد.'
                };
            }

            const details = await readDetails(page);

            if (details.blocked) {
                return {
                    success: false,
                    blocked: true,
                    error: 'صفحه محدودیت یا کپچای گوگل نمایش داده شد.'
                };
            }

            const stripLabel = (value, pattern) =>
                cleanText(value).replace(pattern, '').trim();

            return {
                success: true,
                item: {
                    ...item,

                    name: cleanText(details.name) || item.name,

                    address: stripLabel(
                        details.address,
                        /^(آدرس|نشانی|address)\s*:\s*/i
                    ),

                    phone: stripLabel(
                        details.phone,
                        /^(تلفن|شماره تلفن|تماس|phone)\s*:\s*/i
                    ),

                    website: cleanText(details.website)
                }
            };

        } catch (error) {
            if (
                signal?.aborted ||
                error?.name === 'AbortError'
            ) {
                throw error;
            }

            if (
                !isBrowserFailure(error) ||
                attempts >= 1
            ) {
                return {
                    success: false,
                    blocked: false,
                    error: error?.message || String(error)
                };
            }

            attempts++;

            console.warn(
                '[GoogleMaps] قطع فنی مرورگر؛ راه‌اندازی مجدد و تلاش دوباره برای همین رکورد.'
            );

            try {
                const recovered = await restartGoogleMaps();

                page = recovered.page;
                setPage(page);

                await page.goto(searchUrl, {
                    waitUntil: 'domcontentloaded',
                    timeout: 45000
                });

                await sleep(2000);

                if (await isGoogleBlocked(page)) {
                    return {
                        success: false,
                        blocked: true,
                        error: 'پس از بازیابی مرورگر، کپچا یا محدودیت گوگل دیده شد.'
                    };
                }

            } catch (recoveryError) {
                return {
                    success: false,
                    blocked: false,
                    error:
                        'بازیابی مرورگر ناموفق بود: ' +
                        (recoveryError?.message || String(recoveryError))
                };
            }
        }
    }

    return {
        success: false,
        blocked: false,
        error: 'استخراج جزئیات پس از تلاش مجدد ناموفق بود.'
    };
}

/**
 * استخراج نتایج از صفحه Google Maps
 *
 * حالت ۱:
 * صفحه مستقیم یک مکان باز شده است.
 * فقط همان مکان ثبت می‌شود.
 *
 * حالت ۲:
 * فهرست نتایج وجود دارد.
 * تمام لینک‌های داخل فهرست جمع‌آوری می‌شوند.
 *
 * حالت ۳:
 * feed وجود ندارد اما لینک نتیجه وجود دارد.
 * لینک‌های بخش اصلی صفحه جمع‌آوری می‌شوند.
 */
async function readSearchResultsFromPage(page) {
    return page.evaluate(() => {
        const clean = value =>
            String(value || '').replace(/\s+/g, ' ').trim();

        const currentUrl = location.href;

        const heading = document.querySelector('h1');

        const headingText = clean(
            heading?.innerText ||
            heading?.textContent ||
            ''
        );

        const feed = document.querySelector('[role="feed"]');

        const isSinglePlace =
            /\/maps\/place\//i.test(currentUrl) &&
            headingText.length > 0;

        // حالت اول: گوگل مستقیماً صفحه یک مکان را باز کرده است.
        // در این حالت فقط URL خود مکان را برمی‌گردانیم.
        // لینک‌های پیشنهادی و مکان‌های مشابه نباید وارد نتایج شوند.
        if (!feed && isSinglePlace) {
            return {
                mode: 'single-place',
                items: [{
                    name: headingText.slice(0, 250),
                    sourceUrl: currentUrl,
                    source: 'google-maps'
                }],
                foundFeed: false,
                moved: false,
                atBottom: true,
                scrollHeight: 0
            };
        }

        // حالت دوم و سوم: جمع‌آوری لینک نتایج
        // اولویت با feed است تا لینک‌های بیرون فهرست وارد نشوند.
        const root = feed ||
            document.querySelector('[role="main"]') ||
            document;

        const links = [
            ...root.querySelectorAll('a[href*="/maps/place/"]')
        ];

        const items = [];
        const seen = new Set();

        for (const link of links) {
            const href = link.href;

            const name = clean(
                link.getAttribute('aria-label') ||
                link.innerText ||
                link.textContent ||
                ''
            );

            if (!href || !name) continue;

            if (!/\/maps\/place\//i.test(href)) continue;

            const normalizedUrl = (() => {
                try {
                    const parsed = new URL(href);
                    parsed.search = '';
                    parsed.hash = '';

                    return parsed.toString().replace(/\/$/, '');
                } catch {
                    return href;
                }
            })();

            if (seen.has(normalizedUrl)) continue;

            seen.add(normalizedUrl);

            items.push({
                name: name.slice(0, 250),
                sourceUrl: normalizedUrl,
                source: 'google-maps'
            });
        }

        // اگر feed وجود ندارد، اما لینک مکان‌ها وجود دارد،
        // همین لینک‌ها به‌عنوان نتایج جست‌وجو بررسی می‌شوند.
        if (!feed) {
            return {
                mode: items.length > 0
                    ? 'place-links'
                    : 'empty',

                items,

                foundFeed: false,
                moved: false,
                atBottom: true,
                scrollHeight: 0
            };
        }

        // حالت چندنتیجه‌ای: اسکرول خود فهرست نتایج
        const oldTop = feed.scrollTop;

        feed.scrollTop += Math.max(
            450,
            Math.floor(feed.clientHeight * 0.75)
        );

        return {
            mode: 'feed',
            items,
            foundFeed: true,
            moved: feed.scrollTop !== oldTop,

            atBottom:
                feed.scrollTop + feed.clientHeight >=
                feed.scrollHeight - 5,

            scrollHeight: feed.scrollHeight
        };
    });
}

export async function searchBusinesses({
    city,
    category,
    onBusiness,
    signal,
    resetCheckpoint = false
}) {
    throwIfAborted(signal);

    if (!city || !String(city).trim()) {
        throw new Error('محدوده جست‌وجو را مشخص کن.');
    }

    const search = await openMapsSearch({
        city: String(city).trim(),
        category: String(category || 'همه کسب‌وکارها').trim(),
        signal
    });

    throwIfAborted(signal);

    let page = search.page;

    const { query, url } = search;

    const checkpointPath = checkpointPathFor(query);

    if (resetCheckpoint) {
        await removeCheckpoint(checkpointPath);

        console.log(
            `[GoogleMaps] checkpoint جست‌وجوی ${query} پاک شد؛ جست‌وجو از ابتدا آغاز می‌شود.`
        );
    }

    const savedCheckpoint = await readCheckpoint(checkpointPath);

    const businesses = new Map(
        (
            Array.isArray(savedCheckpoint?.businesses)
                ? savedCheckpoint.businesses
                : []
        )
            .filter(item => item?.sourceUrl)
            .map(item => [
                normalizeUrl(item.sourceUrl),
                item
            ])
    );

    const completedDetails = new Set(
        Array.isArray(savedCheckpoint?.completedDetails)
            ? savedCheckpoint.completedDetails
            : []
    );

    let stagnantRounds = 0;
    let previousScrollHeight = -1;
    let scrollsCompleted = 0;
    let reachedEnd = false;
    let crawlBlocked = false;
    let browserRecoveries = 0;

    if (await isGoogleBlocked(page)) {
        await writeCheckpoint(checkpointPath, {
            query,
            url,
            businesses: [...businesses.values()],
            completedDetails: [...completedDetails],
            updatedAt: new Date().toISOString()
        });

        console.warn(
            '[GoogleMaps] کپچا شناسایی شد. پیشرفت ذخیره شد؛ پس از رفع محدودیت همان جست‌وجو را دوباره اجرا کن.'
        );

        return {
            query,
            url,
            pageTitle: await page.title().catch(() => ''),
            totalFound: businesses.size,
            detailSuccess: 0,
            detailFailed: 0,
            detailsBlocked: true,
            captchaDetected: true,
            checkpointSaved: true,
            businesses: [...businesses.values()]
        };
    }

    // جمع‌آوری نتایج
    for (let round = 0; round < MAX_SCROLLS; round++) {
        throwIfAborted(signal);

        if (await isGoogleBlocked(page)) {
            crawlBlocked = true;

            console.warn(
                '[GoogleMaps] کپچا/محدودیت هنگام اسکرول شناسایی شد؛ پیشرفت فعلی حفظ و خزش متوقف می‌شود.'
            );

            break;
        }

        let state;

        try {
            state = await readSearchResultsFromPage(page);

        } catch (error) {
            if (
                signal?.aborted ||
                error?.name === 'AbortError'
            ) {
                throw error;
            }

            if (
                !isBrowserFailure(error) ||
                browserRecoveries >= MAX_BROWSER_RECOVERIES
            ) {
                throw error;
            }

            browserRecoveries++;

            console.warn(
                `[GoogleMaps] بازیابی فنی مرورگر (${browserRecoveries}/${MAX_BROWSER_RECOVERIES}).`
            );

            const recovered = await restartGoogleMaps();

            page = recovered.page;

            await page.goto(url, {
                waitUntil: 'domcontentloaded',
                timeout: 45000
            });

            await sleep(3500, signal);

            if (await isGoogleBlocked(page)) {
                crawlBlocked = true;
                break;
            }

            continue;
        }

        throwIfAborted(signal);

        const oldCount = businesses.size;

        for (const item of state.items) {
            const key = normalizeUrl(item.sourceUrl);

            if (!key) continue;

            if (!businesses.has(key)) {
                const discoveredItem = {
                    ...item,
                    sourceUrl: key
                };

                businesses.set(key, discoveredItem);

                if (typeof onBusiness === 'function') {
                    try {
                        await onBusiness(discoveredItem);

                    } catch (error) {
                        console.warn(
                            '[GoogleMaps] گزارش رکورد ناموفق بود:',
                            error?.message || error
                        );
                    }
                }
            }

            if (businesses.size >= MAX_RESULTS) break;
        }

        const added = businesses.size - oldCount;

        scrollsCompleted = round + 1;

        console.log(
            `[GoogleMaps] نوع صفحه: ${state.mode} | مرحله ${scrollsCompleted} | تعداد یکتا: ${businesses.size} | مورد جدید: ${added}`
        );

        // اگر صفحه تک‌نتیجه‌ای باشد، فقط یک رکورد داریم
        // و نیازی به اسکرول یا جست‌وجوی لینک‌های دیگر نیست.
        if (state.mode === 'single-place') {
            console.log(
                `[GoogleMaps] نتیجه تک‌صفحه‌ای استخراج شد: ${state.items[0]?.name || 'بدون نام'}`
            );

            reachedEnd = true;
            break;
        }

        // اگر feed وجود نداشته باشد، لینک‌های موجود جمع شده‌اند.
        // عملیات همین جست‌وجو تمام می‌شود.
        if (!state.foundFeed) {
            if (state.items.length > 0) {
                console.log(
                    `[GoogleMaps] نتایج بدون feed استخراج شدند: ${state.items.length} مورد`
                );
            } else {
                console.log(
                    '[GoogleMaps] هیچ نتیجه‌ای در صفحه پیدا نشد.'
                );
            }

            reachedEnd = true;
            break;
        }

        if (businesses.size >= MAX_RESULTS) {
            reachedEnd = true;
            break;
        }

        const noHeightChange =
            state.scrollHeight === previousScrollHeight;

        if (
            added === 0 &&
            !state.moved &&
            noHeightChange &&
            state.atBottom
        ) {
            stagnantRounds++;
        } else {
            stagnantRounds = 0;
        }

        if (stagnantRounds >= MAX_STAGNANT_ROUNDS) {
            reachedEnd = true;

            console.log(
                '[GoogleMaps] فهرست به نظر تمام‌شده می‌رسد؛ نتیجه جدیدی بارگذاری نشد.'
            );

            break;
        }

        previousScrollHeight = state.scrollHeight;

        await sleep(SCROLL_DELAY_MS, signal);
    }

    const results = [...businesses.values()]
        .slice(0, MAX_RESULTS);

    await writeCheckpoint(checkpointPath, {
        query,
        url,
        businesses: results,
        completedDetails: [...completedDetails],
        updatedAt: new Date().toISOString()
    });

    if (results.length === 0 && !crawlBlocked) {
        throw new Error(
            'نتیجه‌ای استخراج نشد. صفحه Google Maps و فهرست نتایج را بررسی کن.'
        );
    }

    console.log(
        `[GoogleMaps] پایان اسکرول | یافت‌شده: ${results.length} | مراحل: ${scrollsCompleted} | پایان فهرست: ${reachedEnd ? 'بله' : 'خیر'}`
    );

    let detailSuccess = 0;
    let detailFailed = 0;
    let detailsBlocked = crawlBlocked;

    // استخراج جزئیات همه نتایج پیدا شده
    for (
        let index = 0;
        index < results.length && !detailsBlocked;
        index++
    ) {
        throwIfAborted(signal);

        const item = results[index];

        const itemKey = normalizeUrl(item.sourceUrl);

        if (completedDetails.has(itemKey)) {
            continue;
        }

        console.log(
            `[GoogleMaps] جزئیات ${index + 1}/${results.length}: ${item.name}`
        );

        const outcome = await extractBusinessDetails(
            item,
            () => page,
            newPage => {
                page = newPage;
            },
            url,
            signal
        );

        throwIfAborted(signal);

        if (outcome.success) {
            results[index] = outcome.item;

            detailSuccess++;

            if (typeof onBusiness === 'function') {
                try {
                    await onBusiness(outcome.item);

                } catch (error) {
                    console.warn(
                        '[GoogleMaps] گزارش جزئیات ناموفق بود:',
                        error?.message || error
                    );
                }
            }

            console.log(
                `[GoogleMaps] اطلاعات | ${results[index].name} | آدرس: ${results[index].address ? 'دارد' : 'ندارد'} | تلفن: ${results[index].phone ? 'دارد' : 'ندارد'} | وب‌سایت: ${results[index].website ? 'دارد' : 'ندارد'}`
            );

            completedDetails.add(itemKey);

            await writeCheckpoint(checkpointPath, {
                query,
                url,
                businesses: results,
                completedDetails: [...completedDetails],
                updatedAt: new Date().toISOString()
            });

        } else {
            detailFailed++;

            if (outcome.blocked) {
                detailsBlocked = true;

                console.warn(
                    '[GoogleMaps] کپچا یا محدودیت گوگل شناسایی شد؛ استخراج جزئیات متوقف شد.'
                );

            } else {
                console.warn(
                    `[GoogleMaps] جزئیات این رکورد ناموفق بود: ${outcome.error}`
                );
            }
        }
    }

    console.log(
        `[GoogleMaps] پایان جزئیات | موفق: ${detailSuccess} | ناموفق: ${detailFailed} | توقف به‌علت محدودیت: ${detailsBlocked ? 'بله' : 'خیر'}`
    );

    if (detailsBlocked || detailFailed > 0) {
        await writeCheckpoint(checkpointPath, {
            query,
            url,
            businesses: results,
            completedDetails: [...completedDetails],
            updatedAt: new Date().toISOString()
        });

    } else {
        await removeCheckpoint(checkpointPath);
    }

    return {
        query,
        url,
        pageTitle: await page.title().catch(() => ''),
        totalFound: results.length,
        detailSuccess,
        detailFailed,
        detailsBlocked,
        captchaDetected: detailsBlocked,
        browserRecoveries,
        reachedEnd,
        checkpointSaved: detailsBlocked || detailFailed > 0,
        businesses: results
    };
}
