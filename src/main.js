import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';

import { Actor, log } from 'apify';
import { load as cheerioLoad } from 'cheerio';
import { Dataset } from 'crawlee';
import { gotScraping } from 'got-scraping';

const LIDL_WEB_ORIGIN = 'https://www.lidl.com';
const LIDL_API_ORIGIN = 'https://mobileapi.lidl.com';
const DEFAULT_RESULTS_WANTED = 20;
const DEFAULT_MAX_PAGES = 5;
const DEFAULT_STORE_ID = 'US01053';
const MAX_PAGE_SIZE = 50;
const MAX_REQUEST_ATTEMPTS = 3;
const STEALTH_CLIENT = gotScraping.extend({
    http2: false,
    responseType: 'json',
    timeout: { request: 30000 },
    retry: { limit: 0 },
    useHeaderGenerator: true,
    headerGeneratorOptions: {
        browsers: [
            { name: 'firefox', minVersion: 136, maxVersion: 147 },
            { name: 'chrome', minVersion: 136, maxVersion: 137 },
        ],
        devices: ['desktop'],
        locales: ['en-US', 'en'],
        operatingSystems: ['windows', 'macos'],
    },
});

await Actor.init();

const input = await getRuntimeInput();
const {
    url,
    keyword,
    results_wanted: resultsWantedRaw = DEFAULT_RESULTS_WANTED,
    max_pages: maxPagesRaw = DEFAULT_MAX_PAGES,
    storeId: inputStoreId,
    proxyConfiguration: proxyConfigurationInput,
} = input;

const resultsWanted = normalizePositiveInteger(resultsWantedRaw, DEFAULT_RESULTS_WANTED);
const maxPages = normalizePositiveInteger(maxPagesRaw, DEFAULT_MAX_PAGES);
const storeId = typeof inputStoreId === 'string' && inputStoreId.trim() ? inputStoreId.trim() : DEFAULT_STORE_ID;

if (!url && !keyword) {
    throw new Error('Provide either "url" or "keyword".');
}

const proxyConfiguration = proxyConfigurationInput
    ? await Actor.createProxyConfiguration(proxyConfigurationInput)
    : undefined;

const source = resolveSource({ url, keyword, storeId });
log.info(`Resolved source mode: ${source.mode}`);

let savedCount = 0;
let pageCount = 0;
let nextPath = source.initialPath;
let currentOffset = source.initialOffset;
let detailRecord;
let headerSessionToken = createHeaderSessionToken();

while (savedCount < resultsWanted && pageCount < maxPages && (nextPath || source.mode === 'detail')) {
    if (source.mode === 'detail') {
        detailRecord = await fetchJson(buildApiUrl(nextPath), proxyConfiguration, source);
        const cleanedItem = mapProduct(detailRecord, {
            rank: 1,
            source,
            storeId,
            totalResults: 1,
        });

        await Dataset.pushData(cleanedItem);
        savedCount = 1;
        pageCount = 1;
        break;
    }

    pageCount++;
    const pageSize = Math.min(MAX_PAGE_SIZE, resultsWanted - savedCount);
    const apiUrl = buildPageUrl({
        pathOrUrl: nextPath,
        source,
        pageSize,
        offset: currentOffset,
        storeId,
    });

    log.info(`Fetching page ${pageCount}`);
    const response = await fetchJson(apiUrl, proxyConfiguration, source);
    const rawResults = Array.isArray(response?.results) ? response.results : [];

    if (!rawResults.length) {
        log.info('No results returned; stopping.');
        break;
    }

    const pageResults = rawResults.slice(0, resultsWanted - savedCount);
    const baseRank = savedCount;
    const mappedResults = pageResults.map((product, index) => mapProduct(product, {
        rank: baseRank + index + 1,
        source,
        storeId,
        totalResults: response.totalResults,
    }));

    await Dataset.pushData(mappedResults);
    savedCount += mappedResults.length;

    if (!response.next || pageResults.length < rawResults.length) {
        break;
    }

    nextPath = response.next;
    currentOffset = extractOffset(response.next, currentOffset + pageResults.length);
}

if (!savedCount) {
    throw new Error('The actor finished without saving any products.');
}

log.info(`Finished. Saved ${savedCount} product(s) across ${pageCount} page(s).`);
await Actor.exit();

function resolveSource({ url: inputUrl, keyword: inputKeyword, storeId: resolvedStoreId }) {
    if (!inputUrl) {
        const query = String(inputKeyword).trim();
        return {
            mode: 'search',
            label: 'keyword',
            query,
            webUrl: `${LIDL_WEB_ORIGIN}/search/products/${encodeURIComponent(query)}`,
            initialPath: `/v1/search/products?q=${encodeURIComponent(query)}&storeId=${encodeURIComponent(resolvedStoreId)}`,
            initialOffset: 0,
        };
    }

    const parsedUrl = new URL(inputUrl);
    const hostname = parsedUrl.hostname.toLowerCase();

    if (!hostname.endsWith('lidl.com')) {
        throw new Error(`Unsupported URL host: ${parsedUrl.hostname}`);
    }

    if (hostname === 'mobileapi.lidl.com') {
        return resolveApiSourceFromUrl(parsedUrl, resolvedStoreId);
    }

    const pathname = parsedUrl.pathname.replace(/\/+$/, '') || '/';
    const segments = pathname.split('/').filter(Boolean);

    if (segments[0] === 'search' && segments[1] === 'products' && segments[2]) {
        const query = decodeURIComponent(segments.slice(2).join('/'));
        return {
            mode: 'search',
            label: 'searchUrl',
            query,
            webUrl: parsedUrl.href,
            initialPath: `/v1/search/products?q=${encodeURIComponent(query)}&storeId=${encodeURIComponent(resolvedStoreId)}`,
            initialOffset: 0,
        };
    }

    if (segments[0] === 'products' && segments[1]) {
        const productId = decodeURIComponent(segments[1]);
        return {
            mode: 'detail',
            label: 'productUrl',
            productId,
            webUrl: parsedUrl.href,
            initialPath: `/v1/products/${encodeURIComponent(productId)}?storeId=${encodeURIComponent(resolvedStoreId)}`,
            initialOffset: 0,
        };
    }

    if (segments[0] === 'products') {
        const params = new URLSearchParams(parsedUrl.searchParams);
        if (!params.has('category')) params.set('category', 'all');
        if (!params.has('storeId')) params.set('storeId', resolvedStoreId);

        return {
            mode: 'products',
            label: 'productsUrl',
            webUrl: parsedUrl.href,
            initialPath: `/v1/products?${params.toString()}`,
            initialOffset: extractOffset(params, 0),
        };
    }

    throw new Error(`Unsupported Lidl URL path: ${parsedUrl.pathname}`);
}

function resolveApiSourceFromUrl(parsedUrl, resolvedStoreId) {
    const pathname = parsedUrl.pathname.replace(/\/+$/, '') || '/';
    const params = new URLSearchParams(parsedUrl.searchParams);
    if (!params.has('storeId')) params.set('storeId', resolvedStoreId);

    if (pathname === '/v1/search/products') {
        const query = params.get('q');
        if (!query) throw new Error('API search URL is missing the "q" parameter.');
        return {
            mode: 'search',
            label: 'searchApiUrl',
            query,
            webUrl: `${LIDL_WEB_ORIGIN}/search/products/${encodeURIComponent(query)}`,
            initialPath: `/v1/search/products?${params.toString()}`,
            initialOffset: extractOffset(params, 0),
        };
    }

    if (pathname === '/v1/products') {
        if (!params.has('category')) params.set('category', 'all');
        return {
            mode: 'products',
            label: 'productsApiUrl',
            webUrl: `${LIDL_WEB_ORIGIN}/products`,
            initialPath: `/v1/products?${params.toString()}`,
            initialOffset: extractOffset(params, 0),
        };
    }

    const categoryMatch = pathname.match(/^\/v1\/categories\/([^/]+)\/products$/);
    if (categoryMatch) {
        return {
            mode: 'category',
            label: 'categoryApiUrl',
            categoryId: decodeURIComponent(categoryMatch[1]),
            webUrl: `${LIDL_WEB_ORIGIN}/products?category=${encodeURIComponent(categoryMatch[1])}`,
            initialPath: `${pathname}?${params.toString()}`,
            initialOffset: extractOffset(params, 0),
        };
    }

    const itemMatch = pathname.match(/^\/v1\/items\/([^/]+)\/products$/);
    if (itemMatch) {
        return {
            mode: 'item',
            label: 'itemApiUrl',
            itemId: decodeURIComponent(itemMatch[1]),
            webUrl: `${LIDL_WEB_ORIGIN}/products/${encodeURIComponent(itemMatch[1])}`,
            initialPath: `${pathname}?${params.toString()}`,
            initialOffset: extractOffset(params, 0),
        };
    }

    const productMatch = pathname.match(/^\/v1\/products\/([^/]+)$/);
    if (productMatch) {
        return {
            mode: 'detail',
            label: 'productApiUrl',
            productId: decodeURIComponent(productMatch[1]),
            webUrl: `${LIDL_WEB_ORIGIN}/products/${encodeURIComponent(productMatch[1])}`,
            initialPath: `${pathname}?${params.toString()}`,
            initialOffset: 0,
        };
    }

    throw new Error(`Unsupported Lidl API path: ${parsedUrl.pathname}`);
}

function buildPageUrl({ pathOrUrl, source: sourceInfo, pageSize, offset, storeId: resolvedStoreId }) {
    const apiUrlObject = new URL(buildApiUrl(pathOrUrl));

    if (!apiUrlObject.searchParams.has('storeId')) apiUrlObject.searchParams.set('storeId', resolvedStoreId);
    apiUrlObject.searchParams.set('offset', String(offset));

    if (!apiUrlObject.searchParams.has('numResults')) {
        apiUrlObject.searchParams.set('numResults', String(pageSize));
    } else {
        apiUrlObject.searchParams.set('numResults', String(Math.min(pageSize, normalizePositiveInteger(
            apiUrlObject.searchParams.get('numResults'),
            pageSize,
        ))));
    }

    if (sourceInfo.mode === 'search' && !apiUrlObject.searchParams.has('q') && sourceInfo.query) {
        apiUrlObject.searchParams.set('q', sourceInfo.query);
    }

    if (sourceInfo.mode === 'products' && !apiUrlObject.searchParams.has('category')) {
        apiUrlObject.searchParams.set('category', 'all');
    }

    return apiUrlObject.href;
}

function buildApiUrl(pathOrUrl) {
    return new URL(pathOrUrl, LIDL_API_ORIGIN).href;
}

async function fetchJson(urlToFetch, proxyConfig, sourceInfo) {
    let lastError;

    for (let attempt = 1; attempt <= MAX_REQUEST_ATTEMPTS; attempt++) {
        try {
            const proxyUrl = proxyConfig ? await proxyConfig.newUrl() : undefined;
            const response = await STEALTH_CLIENT({
                url: urlToFetch,
                proxyUrl,
                sessionToken: headerSessionToken,
                headers: buildBrowserLikeHeaders(urlToFetch, sourceInfo),
            });

            return response.body;
        } catch (error) {
            lastError = error;
            headerSessionToken = createHeaderSessionToken();

            if (attempt === MAX_REQUEST_ATTEMPTS) {
                break;
            }

            const delayMs = attempt * 1000 + Math.floor(Math.random() * 750);
            log.warning(`Request attempt ${attempt} failed: ${error.message}. Retrying in ${delayMs}ms.`);
            await Actor.utils.sleep(delayMs);
        }
    }

    throw lastError;
}

function buildBrowserLikeHeaders(urlToFetch, sourceInfo) {
    const requestUrl = new URL(urlToFetch);
    const refererUrl = sourceInfo?.webUrl || `${LIDL_WEB_ORIGIN}/products`;

    return cleanValue({
        accept: 'application/json, text/plain, */*',
        origin: LIDL_WEB_ORIGIN,
        priority: 'u=1, i',
        referer: refererUrl,
        'sec-fetch-dest': 'empty',
        'sec-fetch-mode': 'cors',
        'sec-fetch-site': requestUrl.origin === LIDL_API_ORIGIN ? 'same-site' : 'same-origin',
        'x-requested-with': 'XMLHttpRequest',
    });
}

function createHeaderSessionToken() {
    return { id: randomUUID() };
}

function mapProduct(product, { rank, source: sourceInfo, storeId: resolvedStoreId, totalResults }) {
    const currentPrice = product.priceInformation?.currentPrice?.currentPrice;
    const regularPrice = product.priceInformation?.regularPrice?.currentPrice;
    const promotionPrice = product.priceInformation?.promotionPrice?.currentPrice;
    const upcomingPrice = product.priceInformation?.upcomingPrice?.currentPrice;
    const myLidlPrice = product.priceInformation?.myLidlPrice?.currentPrice;
    const firstImage = product.images?.[0]?.url;

    return cleanValue({
        rank,
        source_type: sourceInfo.label,
        source_url: sourceInfo.webUrl,
        source_keyword: sourceInfo.query,
        source_total_results: totalResults,
        store_id: resolvedStoreId,
        product_id: product.id,
        item_id: product.itemId,
        product_url: `${LIDL_WEB_ORIGIN}/products/${encodeURIComponent(product.id)}`,
        name: product.name,
        gtin: product.gtin,
        alternative_gtins: toNonEmptyArray(product.alternativeGtins?.map((entry) => entry.gtin)),
        description: product.description,
        long_description_html: product.longDescription,
        long_description_text: htmlToText(product.longDescription),
        primary_image_url: firstImage,
        image_urls: toNonEmptyArray(product.images?.map((image) => image.url)),
        image_ids: toNonEmptyArray(product.images?.map((image) => image.id)),
        category_ids: toNonEmptyArray(product.categories),
        brand_names: toNonEmptyArray(product.brands?.map((brand) => brand.name || brand)),
        quantity: product.productDimensions?.quantity,
        package_type: product.productDimensions?.packageType,
        weight: product.productDimensions?.weight,
        height: product.productDimensions?.height,
        length: product.productDimensions?.length,
        volume: product.productDimensions?.volume,
        origin_country: product.productOrigin?.country,
        origin_region: product.productOrigin?.region,
        allergens: toNonEmptyArray(product.allergens),
        ingredients: toNonEmptyArray(product.ingredients),
        current_price: currentPrice?.value ?? product.price,
        regular_price: regularPrice?.value ?? product.regularPrice,
        promotion_price: promotionPrice?.value ?? product.promotionPrice,
        mylidl_price: myLidlPrice?.value,
        upcoming_price: upcomingPrice?.value ?? product.upcomingPrice,
        currency: currentPrice?.currency
            || regularPrice?.currency
            || promotionPrice?.currency
            || myLidlPrice?.currency
            || upcomingPrice?.currency,
        base_price_text: currentPrice?.basePriceText
            || regularPrice?.basePriceText
            || promotionPrice?.basePriceText,
        base_quantity_value: product.priceInformation?.currentPrice?.baseQuantity?.value,
        base_quantity_unit: product.priceInformation?.currentPrice?.baseQuantity?.unit,
        current_price_type: product.priceInformation?.currentPrice?.priceType,
        current_price_start_date: product.priceInformation?.currentPrice?.startDate,
        current_price_end_date: product.priceInformation?.currentPrice?.endDate,
        stock_status_code: product.stockStatusCode,
        merchandising_module: product.merchandizeLayout?.moduleDescription,
        aisle: product.merchandizeLayout?.aisle,
        tags: toNonEmptyArray(product.tags),
        contains_alcohol: product.containsAlcohol,
        bogo_info: cleanValue(product.bogoInfo),
    });
}

function htmlToText(html) {
    if (!html) return undefined;
    const $ = cheerioLoad(`<div>${html}</div>`);
    return $('div').text().replace(/\s+/g, ' ').trim() || undefined;
}

function toNonEmptyArray(value) {
    if (!Array.isArray(value)) return undefined;
    const cleaned = value
        .map((entry) => (typeof entry === 'string' ? entry.trim() : entry))
        .filter((entry) => entry !== null && entry !== undefined && entry !== '');

    return cleaned.length ? cleaned : undefined;
}

function cleanValue(value) {
    if (Array.isArray(value)) {
        const cleanedArray = value
            .map((entry) => cleanValue(entry))
            .filter((entry) => entry !== undefined);
        return cleanedArray.length ? cleanedArray : undefined;
    }

    if (value && typeof value === 'object') {
        const cleanedEntries = Object.entries(value)
            .map(([key, entry]) => [key, cleanValue(entry)])
            .filter(([, entry]) => entry !== undefined);

        return cleanedEntries.length ? Object.fromEntries(cleanedEntries) : undefined;
    }

    if (value === null || value === undefined) return undefined;
    if (typeof value === 'string') {
        const trimmed = value.trim();
        return trimmed || undefined;
    }

    return value;
}

function normalizePositiveInteger(value, fallback) {
    const numeric = Number(value);
    return Number.isInteger(numeric) && numeric > 0 ? numeric : fallback;
}

function extractOffset(sourceValue, fallback) {
    if (sourceValue instanceof URLSearchParams) {
        return normalizePositiveInteger(sourceValue.get('offset'), fallback);
    }

    const apiUrlObject = new URL(sourceValue, LIDL_API_ORIGIN);
    return normalizePositiveInteger(apiUrlObject.searchParams.get('offset'), fallback);
}

async function getRuntimeInput() {
    const actorInput = (await Actor.getInput()) || {};
    if (Object.keys(actorInput).length > 0) {
        return actorInput;
    }

    const fallbackPaths = [
        new URL('../INPUT.json', import.meta.url),
        path.join(process.cwd(), 'INPUT.json'),
    ];

    for (const fallbackPath of fallbackPaths) {
        try {
            const inputFile = await readFile(fallbackPath, 'utf8');
            const parsedInput = JSON.parse(inputFile);
            if (parsedInput && typeof parsedInput === 'object') {
                return parsedInput;
            }
        } catch {
            // Try the next fallback location.
        }
    }

    return {};
}
