import { readFile } from 'node:fs/promises';
import path from 'node:path';

import { Actor, log } from 'apify';
import { load as cheerioLoad } from 'cheerio';
import { Dataset } from 'crawlee';
import { Impit } from 'impit';

const LIDL_WEB_ORIGIN = 'https://www.lidl.com';
const LIDL_API_ORIGIN = LIDL_WEB_ORIGIN;
const LIDL_SEARCH_API_PATH = '/q/api/search';
const LIDL_SEARCH_API_VERSION = '2.1.0';
const LIDL_LOCALE = 'en_US';
const LIDL_ASSORTMENT = 'US';
const DEFAULT_RESULTS_WANTED = 20;
const DEFAULT_MAX_PAGES = 5;
const DEFAULT_STORE_ID = 'US01053';
const MAX_PAGE_SIZE = 48;
const MAX_REQUEST_ATTEMPTS = 3;
const REQUEST_TIMEOUT_MS = 30000;
const MAX_BACKOFF_MS = 15000;

await Actor.init();

const input = await getRuntimeInput();
const {
    url,
    keyword,
    results_wanted: resultsWantedRaw = DEFAULT_RESULTS_WANTED,
    max_pages: maxPagesRaw = DEFAULT_MAX_PAGES,
    storeId: inputStoreId,
} = input;

const normalizedUrl = normalizeOptionalString(url);
const normalizedKeyword = normalizeOptionalString(keyword);
const resultsWanted = normalizePositiveInteger(resultsWantedRaw, DEFAULT_RESULTS_WANTED);
const maxPages = normalizePositiveInteger(maxPagesRaw, DEFAULT_MAX_PAGES);
const storeId = normalizeOptionalString(inputStoreId) || DEFAULT_STORE_ID;

if (!normalizedUrl && !normalizedKeyword) {
    throw new Error('Provide either "url" or "keyword".');
}

const client = new Impit({
    browser: 'chrome',
    ignoreTlsErrors: true,
});

const source = resolveSource({ url: normalizedUrl, keyword: normalizedKeyword, storeId });
log.info(`Resolved source mode: ${source.mode}`);

let savedCount = 0;
let pageCount = 0;
let nextPath = source.initialPath;
let currentOffset = source.initialOffset;
let detailRecord;

while (savedCount < resultsWanted && pageCount < maxPages && (nextPath || source.mode === 'detail')) {
    if (source.mode === 'detail') {
        try {
            detailRecord = await fetchJson(buildApiUrl(nextPath), source);
            const detailResults = getResponseResults(detailRecord);
            const detailProduct = Array.isArray(detailResults)
                ? detailResults.find((product) => getProductIdentifier(product) === String(source.productId))
                : undefined;
            const cleanedItem = mapProduct(normalizeSearchProduct(detailProduct || detailRecord), {
                rank: 1,
                source,
                storeId,
                totalResults: 1,
            });

            if (cleanedItem) {
                savedCount = await pushDatasetBatch([cleanedItem], 'detail');
                pageCount = 1;
            } else {
                log.warning('Skipping detail response because it did not contain a usable product.');
            }
        } catch (error) {
            log.warning(`Skipping detail request: ${getErrorMessage(error)}`);
        }
        break;
    }

    pageCount++;
    const pageSize = Math.min(MAX_PAGE_SIZE, resultsWanted - savedCount);
    let apiUrl;
    try {
        apiUrl = buildPageUrl({
            pathOrUrl: nextPath,
            source,
            pageSize,
            offset: currentOffset,
            storeId,
        });
    } catch (error) {
        log.warning(`Stopping pagination because the next API URL was invalid: ${getErrorMessage(error)}`);
        break;
    }

    log.info(`Fetching page ${pageCount}`);
    const response = await fetchJson(apiUrl, source);
    const rawResults = getResponseResults(response);

    if (!rawResults) {
        log.warning('Skipping malformed API response; no product results array was found.');
        break;
    }

    if (!rawResults.length) {
        log.info('No results returned; stopping.');
        break;
    }

    const pageResults = rawResults.slice(0, resultsWanted - savedCount);
    const baseRank = savedCount;
    const mappedResults = [];
    for (const [index, product] of pageResults.entries()) {
        try {
            const mappedProduct = mapProduct(normalizeSearchProduct(product), {
                rank: baseRank + index + 1,
                source,
                storeId,
                totalResults: getResponseField(response, 'numFound') ?? getResponseField(response, 'totalResults'),
            });

            if (mappedProduct) {
                mappedResults.push(mappedProduct);
            } else {
                log.warning(`Skipping malformed product at position ${index + 1} on page ${pageCount}.`);
            }
        } catch (error) {
            log.warning(`Skipping product at position ${index + 1} on page ${pageCount}: ${getErrorMessage(error)}`);
        }
    }

    if (mappedResults.length) {
        const batchSavedCount = await pushDatasetBatch(mappedResults, `page ${pageCount}`);
        savedCount += batchSavedCount;
    }

    const nextUrl = getResponseField(response, 'next');
    if (pageResults.length < rawResults.length) {
        break;
    }

    if (typeof nextUrl === 'string' && nextUrl.trim()) {
        nextPath = nextUrl.trim();
        currentOffset = extractOffset(nextPath, currentOffset + pageResults.length);
        continue;
    }

    const totalResults = normalizePositiveInteger(
        getResponseField(response, 'numFound') ?? getResponseField(response, 'totalResults'),
        0,
    );
    const nextOffset = currentOffset + pageResults.length;
    if (totalResults > nextOffset && pageResults.length > 0) {
        nextPath = apiUrl;
        currentOffset = nextOffset;
        continue;
    }

    break;
}

if (!savedCount) {
    log.warning('The actor finished without saving any products.');
}

log.info(`Finished. Saved ${savedCount} product(s) across ${pageCount} page(s).`);
await Actor.exit();

async function pushDatasetBatch(items, batchLabel) {
    if (!Array.isArray(items) || !items.length) return 0;

    await Dataset.pushData(items);
    log.info(`Saved ${items.length} product(s) from ${batchLabel}.`);
    return items.length;
}

function resolveSource({ url: inputUrl, keyword: inputKeyword, storeId: resolvedStoreId }) {
    const normalizedInputUrl = normalizeLidlUrl(inputUrl);
    const normalizedInputKeyword = normalizeOptionalString(inputKeyword);

    if (!normalizedInputUrl) {
        const query = normalizedInputKeyword;
        if (!query) {
            throw new Error('Provide either a valid "url" or a non-empty "keyword".');
        }

        return {
            mode: 'search',
            label: 'keyword',
            query,
            webUrl: `${LIDL_WEB_ORIGIN}/q/search?q=${encodeURIComponent(query)}`,
            initialPath: buildSearchApiPath({ query }),
            initialOffset: 0,
        };
    }

    let parsedUrl;
    try {
        parsedUrl = new URL(normalizedInputUrl);
    } catch (error) {
        if (normalizedInputKeyword) {
            log.warning(`Invalid Lidl URL; falling back to keyword search: ${getErrorMessage(error)}`);
            return resolveSource({ keyword: normalizedInputKeyword, storeId: resolvedStoreId });
        }

        throw new Error('Invalid Lidl URL.');
    }

    const hostname = parsedUrl.hostname.toLowerCase();

    if (hostname !== 'lidl.com' && !hostname.endsWith('.lidl.com')) {
        if (normalizedInputKeyword) {
            log.warning(`Unsupported URL host ${parsedUrl.hostname}; falling back to keyword search.`);
            return resolveSource({ keyword: normalizedInputKeyword, storeId: resolvedStoreId });
        }

        throw new Error(`Unsupported URL host: ${parsedUrl.hostname}`);
    }

    if (hostname === 'mobileapi.lidl.com') {
        try {
            return resolveApiSourceFromUrl(parsedUrl);
        } catch (error) {
            if (normalizedInputKeyword) {
                log.warning(`Unsupported API URL; falling back to keyword search: ${getErrorMessage(error)}`);
                return resolveSource({ keyword: normalizedInputKeyword, storeId: resolvedStoreId });
            }

            throw error;
        }
    }

    const pathname = parsedUrl.pathname.replace(/\/+$/, '') || '/';
    const segments = pathname.split('/').filter(Boolean);

    const firstSegment = segments[0]?.toLowerCase();
    const secondSegment = segments[1]?.toLowerCase();

    if (firstSegment === 'p' && segments[1] && /^p\d+$/i.test(segments[2] || '')) {
        const productId = safeDecodeURIComponent(segments[2]).slice(1);
        const query = safeDecodeURIComponent(segments[1]).replace(/-/g, ' ');
        return {
            mode: 'detail',
            label: 'productUrl',
            productId,
            query,
            webUrl: parsedUrl.href,
            initialPath: buildSearchApiPath({ query, pageSize: MAX_PAGE_SIZE }),
            initialOffset: 0,
        };
    }

    if (firstSegment === 'q' && secondSegment === 'api' && segments[2]?.toLowerCase() === 'search') {
        return resolveApiSourceFromUrl(parsedUrl);
    }

    if (firstSegment === 'q' && secondSegment === 'search') {
        const query = getSearchParam(parsedUrl.searchParams, 'q');
        if (!query) {
            if (normalizedInputKeyword) return resolveSource({ keyword: normalizedInputKeyword, storeId: resolvedStoreId });
            throw new Error('Lidl search URL is missing the "q" parameter.');
        }

        return {
            mode: 'search',
            label: 'searchUrl',
            query,
            webUrl: `${LIDL_WEB_ORIGIN}/q/search?q=${encodeURIComponent(query)}`,
            initialPath: buildSearchApiPath({ query }),
            initialOffset: 0,
        };
    }

    if (firstSegment === 'search' && secondSegment === 'products' && segments[2]) {
        const query = safeDecodeURIComponent(segments.slice(2).join('/'));
        return {
            mode: 'search',
            label: 'searchUrl',
            query,
            webUrl: `${LIDL_WEB_ORIGIN}/q/search?q=${encodeURIComponent(query)}`,
            initialPath: buildSearchApiPath({ query }),
            initialOffset: 0,
        };
    }

    if (firstSegment === 'products' && segments[1]) {
        const productId = safeDecodeURIComponent(segments[1]);
        return {
            mode: 'detail',
            label: 'productUrl',
            productId,
            webUrl: parsedUrl.href,
            initialPath: `/v1/products/${encodeURIComponent(productId)}?storeId=${encodeURIComponent(resolvedStoreId)}`,
            initialOffset: 0,
        };
    }

    if (firstSegment === 'products') {
        const params = new URLSearchParams(parsedUrl.searchParams);
        if (!hasSearchParam(params, 'category')) setSearchParam(params, 'category', 'all');
        if (!hasSearchParam(params, 'storeId')) setSearchParam(params, 'storeId', resolvedStoreId);

        return {
            mode: 'products',
            label: 'productsUrl',
            webUrl: parsedUrl.href,
            initialPath: buildSearchApiPath({
                offset: extractOffset(params, 0),
                pageSize: getSearchParam(params, 'fetchsize') || getSearchParam(params, 'numResults'),
            }),
            initialOffset: extractOffset(params, 0),
        };
    }

    if (normalizedInputKeyword) {
        log.warning(`Unsupported Lidl URL path ${parsedUrl.pathname}; falling back to keyword search.`);
        return resolveSource({ keyword: normalizedInputKeyword, storeId: resolvedStoreId });
    }

    throw new Error(`Unsupported Lidl URL path: ${parsedUrl.pathname}`);
}

function resolveApiSourceFromUrl(parsedUrl) {
    const pathname = parsedUrl.pathname.replace(/\/+$/, '') || '/';
    const params = new URLSearchParams(parsedUrl.searchParams);
    const normalizedPathname = pathname.toLowerCase();

    if (normalizedPathname === LIDL_SEARCH_API_PATH || normalizedPathname === '/v1/search/products') {
        const query = getSearchParam(params, 'q');
        const offset = extractOffset(params, 0);
        const pageSize = getSearchParam(params, 'fetchsize') || getSearchParam(params, 'numResults');
        if (!query && normalizedPathname === '/v1/search/products') throw new Error('API search URL is missing the "q" parameter.');
        return {
            mode: 'search',
            label: 'searchApiUrl',
            query,
            webUrl: query
                ? `${LIDL_WEB_ORIGIN}/q/search?q=${encodeURIComponent(query)}`
                : `${LIDL_WEB_ORIGIN}/products`,
            initialPath: buildSearchApiPath({ query, offset, pageSize }),
            initialOffset: offset,
        };
    }

    if (normalizedPathname === '/v1/products') {
        return {
            mode: 'products',
            label: 'productsApiUrl',
            webUrl: `${LIDL_WEB_ORIGIN}/products`,
            initialPath: buildSearchApiPath({
                offset: extractOffset(params, 0),
                pageSize: getSearchParam(params, 'fetchsize') || getSearchParam(params, 'numResults'),
            }),
            initialOffset: extractOffset(params, 0),
        };
    }

    const categoryMatch = pathname.match(/^\/v1\/categories\/([^/]+)\/products$/i);
    if (categoryMatch) {
        return {
            mode: 'category',
            label: 'categoryApiUrl',
            categoryId: safeDecodeURIComponent(categoryMatch[1]),
            webUrl: `${LIDL_WEB_ORIGIN}/products?category=${encodeURIComponent(categoryMatch[1])}`,
            initialPath: buildSearchApiPath({
                offset: extractOffset(params, 0),
                pageSize: getSearchParam(params, 'fetchsize') || getSearchParam(params, 'numResults'),
            }),
            initialOffset: extractOffset(params, 0),
        };
    }

    const itemMatch = pathname.match(/^\/v1\/items\/([^/]+)\/products$/i);
    if (itemMatch) {
        return {
            mode: 'item',
            label: 'itemApiUrl',
            itemId: safeDecodeURIComponent(itemMatch[1]),
            webUrl: `${LIDL_WEB_ORIGIN}/products/${encodeURIComponent(itemMatch[1])}`,
            initialPath: buildSearchApiPath({
                query: safeDecodeURIComponent(itemMatch[1]),
                offset: extractOffset(params, 0),
                pageSize: getSearchParam(params, 'fetchsize') || getSearchParam(params, 'numResults'),
            }),
            initialOffset: extractOffset(params, 0),
        };
    }

    const productMatch = pathname.match(/^\/v1\/products\/([^/]+)$/i);
    if (productMatch) {
        return {
            mode: 'detail',
            label: 'productApiUrl',
            productId: safeDecodeURIComponent(productMatch[1]),
            webUrl: `${LIDL_WEB_ORIGIN}/products/${encodeURIComponent(productMatch[1])}`,
            initialPath: buildSearchApiPath({
                query: safeDecodeURIComponent(productMatch[1]),
                offset: 0,
                pageSize: 1,
            }),
            initialOffset: 0,
        };
    }

    throw new Error(`Unsupported Lidl API path: ${parsedUrl.pathname}`);
}

function buildSearchApiPath({ query, offset = 0, pageSize }) {
    const params = new URLSearchParams({
        locale: LIDL_LOCALE,
        assortment: LIDL_ASSORTMENT,
        version: LIDL_SEARCH_API_VERSION,
        offset: String(normalizePositiveInteger(offset, 0)),
        fetchsize: String(normalizePositiveInteger(pageSize, MAX_PAGE_SIZE)),
        idsOnly: 'false',
        productsOnly: 'false',
    });

    if (normalizeOptionalString(query)) params.set('q', normalizeOptionalString(query));
    return `${LIDL_SEARCH_API_PATH}?${params.toString()}`;
}

function buildPageUrl({ pathOrUrl, source: sourceInfo, pageSize, offset }) {
    const apiUrlObject = new URL(buildApiUrl(pathOrUrl));
    const isCurrentSearchApi = apiUrlObject.pathname.toLowerCase() === LIDL_SEARCH_API_PATH;

    setSearchParam(apiUrlObject.searchParams, 'offset', String(offset));

    if (isCurrentSearchApi) {
        setSearchParam(apiUrlObject.searchParams, 'locale', LIDL_LOCALE);
        setSearchParam(apiUrlObject.searchParams, 'assortment', LIDL_ASSORTMENT);
        setSearchParam(apiUrlObject.searchParams, 'version', LIDL_SEARCH_API_VERSION);
        setSearchParam(apiUrlObject.searchParams, 'fetchsize', String(pageSize));
        setSearchParam(apiUrlObject.searchParams, 'idsOnly', 'false');
        setSearchParam(apiUrlObject.searchParams, 'productsOnly', 'false');
    } else if (!hasSearchParam(apiUrlObject.searchParams, 'numResults')) {
        setSearchParam(apiUrlObject.searchParams, 'numResults', String(pageSize));
    } else {
        setSearchParam(apiUrlObject.searchParams, 'numResults', String(Math.min(pageSize, normalizePositiveInteger(
            getSearchParam(apiUrlObject.searchParams, 'numResults'),
            pageSize,
        ))));
    }

    if (sourceInfo.mode === 'search' && !hasSearchParam(apiUrlObject.searchParams, 'q') && sourceInfo.query) {
        setSearchParam(apiUrlObject.searchParams, 'q', sourceInfo.query);
    }

    if (sourceInfo.mode === 'products' && !hasSearchParam(apiUrlObject.searchParams, 'category')) {
        setSearchParam(apiUrlObject.searchParams, 'category', 'all');
    }

    return apiUrlObject.href;
}

function buildApiUrl(pathOrUrl) {
    const apiUrl = new URL(pathOrUrl, LIDL_API_ORIGIN);
    const allowedHosts = new Set([
        new URL(LIDL_API_ORIGIN).hostname,
        'mobileapi.lidl.com',
    ]);
    if (!allowedHosts.has(apiUrl.hostname.toLowerCase())) {
        throw new Error(`Unexpected API host: ${apiUrl.hostname}`);
    }

    return apiUrl.href;
}

async function fetchJson(urlToFetch, sourceInfo) {
    for (let attempt = 1; attempt <= MAX_REQUEST_ATTEMPTS; attempt++) {
        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

        try {
            const response = await client.fetch(urlToFetch, {
                headers: buildApiHeaders(sourceInfo),
                signal: controller.signal,
            });

            if (response.status === 429) {
                if (attempt === MAX_REQUEST_ATTEMPTS) {
                    log.warning('Rate limit persisted after bounded retries; skipping request.');
                    return undefined;
                }

                const waitMs = getRetryDelay(response, attempt);
                log.warning(`Rate limited, retrying in ${Math.round(waitMs / 1000)}s (attempt ${attempt})`);
                await sleep(waitMs);
                continue;
            }

            if (response.status === 408 || response.status === 425 || (response.status >= 500 && response.status <= 599)) {
                if (attempt === MAX_REQUEST_ATTEMPTS) {
                    log.warning(`HTTP ${response.status} persisted after bounded retries; skipping request.`);
                    return undefined;
                }

                const waitMs = getRetryDelay(response, attempt);
                log.warning(`HTTP ${response.status}, retrying in ${Math.round(waitMs / 1000)}s (attempt ${attempt})`);
                await sleep(waitMs);
                continue;
            }

            if (!response.ok) {
                log.warning(`Skipping request with non-retryable HTTP ${response.status}.`);
                return undefined;
            }

            let payload;
            try {
                payload = await response.json();
            } catch (error) {
                log.warning(`Skipping malformed JSON response: ${getErrorMessage(error)}`);
                return undefined;
            }

            if (!isRecord(payload) && !Array.isArray(payload)) {
                log.warning('Skipping API response with an invalid JSON shape.');
                return undefined;
            }

            return payload;
        } catch (error) {
            if (!isRetryableError(error)) {
                log.warning(`Skipping request after non-retryable error: ${getErrorMessage(error)}`);
                return undefined;
            }

            if (attempt === MAX_REQUEST_ATTEMPTS) {
                log.warning(`Request failed after bounded retries: ${getErrorMessage(error)}`);
                return undefined;
            }

            const delayMs = getRetryDelay(undefined, attempt);
            log.warning(`Request attempt ${attempt} failed: ${getErrorMessage(error)}. Retrying in ${delayMs}ms.`);
            await sleep(delayMs);
        } finally {
            clearTimeout(timeoutId);
        }
    }

    return undefined;
}

function buildApiHeaders(sourceInfo) {
    const refererUrl = sourceInfo?.webUrl || `${LIDL_WEB_ORIGIN}/products`;

    return cleanValue({
        accept: 'application/mindshift.search+json;version=2',
        'accept-language': 'en-US,en;q=0.9',
        origin: LIDL_WEB_ORIGIN,
        referer: refererUrl,
    });
}

function normalizeSearchProduct(value) {
    if (!isRecord(value)) return value;

    const gridbox = getProperty(value, 'gridbox');
    const data = getProperty(gridbox, 'data');
    if (!isRecord(data)) return value;

    const keyfacts = getProperty(data, 'keyfacts');
    const price = getProperty(data, 'price');
    const basePrice = getProperty(price, 'basePrice');
    const imageList = getProperty(data, 'imageList');
    const imageListV1 = getProperty(data, 'imageList_V1');
    let images;
    if (Array.isArray(imageListV1)) {
        images = imageListV1.map((image) => ({
            url: getProperty(image, 'image'),
        }));
    } else if (Array.isArray(imageList)) {
        images = imageList.map((image) => ({ url: image }));
    }
    const productId = getProperty(data, ['productId', 'erpNumber']) ?? getProperty(value, ['code', 'id']);
    const productName = getProperty(data, 'fullTitle')
        ?? getProperty(keyfacts, ['title', 'fullTitle'])
        ?? getProperty(value, 'label');
    const currentPriceValue = getProperty(price, 'price');
    const currentPriceCurrency = getProperty(price, 'currencyCode');
    const currentPriceBaseText = getProperty(basePrice, 'text');

    return cleanValue({
        id: productId,
        itemId: getProperty(data, 'itemId') ?? productId,
        name: productName,
        description: getProperty(keyfacts, 'description'),
        longDescription: getProperty(keyfacts, 'description'),
        images,
        categories: toNonEmptyArray([getProperty(data, 'category')]),
        brands: toNonEmptyArray([getProperty(getProperty(data, 'brand'), 'name')]),
        price: currentPriceValue,
        priceInformation: {
            currentPrice: {
                currentPrice: {
                    value: currentPriceValue,
                    currency: currentPriceCurrency,
                    basePriceText: currentPriceBaseText,
                },
            },
        },
        productDimensions: {
            quantity: getProperty(getProperty(price, 'packaging'), 'text'),
        },
        stockStatusCode: getProperty(data, 'online') === true ? 'ONLINE' : undefined,
        canonicalUrl: getProperty(data, 'canonicalUrl'),
    });
}

function getProductIdentifier(value) {
    if (!isRecord(value)) return undefined;
    const data = getProperty(getProperty(value, 'gridbox'), 'data');
    return String(getProperty(data, ['productId', 'erpNumber']) ?? getProperty(value, ['code', 'id']));
}

function buildProductUrl(canonicalUrl, productId) {
    if (canonicalUrl) return new URL(canonicalUrl, LIDL_WEB_ORIGIN).href;
    if (productId === undefined) return undefined;
    return `${LIDL_WEB_ORIGIN}/products/${encodeURIComponent(productId)}`;
}

function mapProduct(product, { rank, source: sourceInfo, storeId: resolvedStoreId, totalResults }) {
    if (!isRecord(product)) return undefined;

    const productId = getProperty(product, 'id');
    const itemId = getProperty(product, 'itemId');
    const productName = getProperty(product, 'name');
    if (productId === undefined && itemId === undefined && productName === undefined) return undefined;

    const priceInformation = getProperty(product, 'priceInformation');
    const currentPriceInfo = getProperty(priceInformation, 'currentPrice');
    const regularPriceInfo = getProperty(priceInformation, 'regularPrice');
    const promotionPriceInfo = getProperty(priceInformation, 'promotionPrice');
    const upcomingPriceInfo = getProperty(priceInformation, 'upcomingPrice');
    const myLidlPriceInfo = getProperty(priceInformation, 'myLidlPrice');
    const currentPrice = getProperty(currentPriceInfo, 'currentPrice');
    const regularPrice = getProperty(regularPriceInfo, 'currentPrice');
    const promotionPrice = getProperty(promotionPriceInfo, 'currentPrice');
    const upcomingPrice = getProperty(upcomingPriceInfo, 'currentPrice');
    const myLidlPrice = getProperty(myLidlPriceInfo, 'currentPrice');
    const images = getProperty(product, 'images');
    const firstImage = Array.isArray(images) ? getProperty(images[0], 'url') : undefined;
    const productDimensions = getProperty(product, 'productDimensions');
    const productOrigin = getProperty(product, 'productOrigin');
    const categories = getProperty(product, 'categories');
    const brands = getProperty(product, 'brands');
    const alternativeGtins = getProperty(product, 'alternativeGtins');
    const merchandizeLayout = getProperty(product, 'merchandizeLayout');
    const canonicalUrl = getProperty(product, 'canonicalUrl');

    return cleanValue({
        rank,
        source_type: sourceInfo.label,
        source_url: sourceInfo.webUrl,
        source_keyword: sourceInfo.query,
        source_total_results: totalResults,
        store_id: resolvedStoreId,
        product_id: productId,
        item_id: itemId,
        product_url: buildProductUrl(canonicalUrl, productId),
        name: productName,
        gtin: getProperty(product, 'gtin'),
        alternative_gtins: toNonEmptyArray(Array.isArray(alternativeGtins)
            ? alternativeGtins.map((entry) => getProperty(entry, 'gtin') ?? entry)
            : undefined),
        description: htmlToText(getProperty(product, 'description')),
        long_description_html: getProperty(product, 'longDescription'),
        long_description_text: htmlToText(getProperty(product, 'longDescription')),
        primary_image_url: firstImage,
        image_urls: toNonEmptyArray(Array.isArray(images) ? images.map((image) => getProperty(image, 'url')) : undefined),
        image_ids: toNonEmptyArray(Array.isArray(images) ? images.map((image) => getProperty(image, 'id')) : undefined),
        category_ids: toNonEmptyArray(categories),
        brand_names: toNonEmptyArray(Array.isArray(brands)
            ? brands.map((brand) => getProperty(brand, 'name') || brand)
            : undefined),
        quantity: getProperty(productDimensions, 'quantity'),
        package_type: getProperty(productDimensions, 'packageType'),
        weight: getProperty(productDimensions, 'weight'),
        height: getProperty(productDimensions, 'height'),
        length: getProperty(productDimensions, 'length'),
        volume: getProperty(productDimensions, 'volume'),
        origin_country: getProperty(productOrigin, 'country'),
        origin_region: getProperty(productOrigin, 'region'),
        allergens: toNonEmptyArray(getProperty(product, 'allergens')),
        ingredients: toNonEmptyArray(getProperty(product, 'ingredients')),
        current_price: getProperty(currentPrice, 'value') ?? getProperty(product, 'price'),
        regular_price: getProperty(regularPrice, 'value') ?? getProperty(product, 'regularPrice'),
        promotion_price: getProperty(promotionPrice, 'value') ?? getProperty(product, 'promotionPrice'),
        mylidl_price: getProperty(myLidlPrice, 'value'),
        upcoming_price: getProperty(upcomingPrice, 'value') ?? getProperty(product, 'upcomingPrice'),
        currency: getProperty(currentPrice, 'currency')
            || getProperty(regularPrice, 'currency')
            || getProperty(promotionPrice, 'currency')
            || getProperty(myLidlPrice, 'currency')
            || getProperty(upcomingPrice, 'currency'),
        base_price_text: getProperty(currentPrice, 'basePriceText')
            || getProperty(regularPrice, 'basePriceText')
            || getProperty(promotionPrice, 'basePriceText'),
        base_quantity_value: getProperty(getProperty(currentPriceInfo, 'baseQuantity'), 'value'),
        base_quantity_unit: getProperty(getProperty(currentPriceInfo, 'baseQuantity'), 'unit'),
        current_price_type: getProperty(currentPriceInfo, 'priceType'),
        current_price_start_date: getProperty(currentPriceInfo, 'startDate'),
        current_price_end_date: getProperty(currentPriceInfo, 'endDate'),
        stock_status_code: getProperty(product, 'stockStatusCode'),
        merchandising_module: getProperty(merchandizeLayout, 'moduleDescription'),
        aisle: getProperty(merchandizeLayout, 'aisle'),
        tags: toNonEmptyArray(getProperty(product, 'tags')),
        contains_alcohol: getProperty(product, 'containsAlcohol'),
        bogo_info: cleanValue(getProperty(product, 'bogoInfo')),
    });
}

function htmlToText(html) {
    if (typeof html !== 'string' || !html.trim()) return undefined;
    const $ = cheerioLoad(`<div>${html}</div>`);
    $('br, li, p').each((_, element) => {
        if (element.tagName === 'li') $(element).prepend('• ');
        $(element).append('\n');
    });

    const lines = $('div').text()
        .replace(/\r\n?/g, '\n')
        .split('\n')
        .map((line) => line.replace(/\s+/g, ' ').trim())
        .filter(Boolean);

    return lines.join('\n') || undefined;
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
    return Number.isSafeInteger(numeric) && numeric > 0 ? numeric : fallback;
}

function extractOffset(sourceValue, fallback) {
    if (sourceValue instanceof URLSearchParams) {
        return normalizePositiveInteger(getSearchParam(sourceValue, 'offset'), fallback);
    }

    try {
        const apiUrlObject = new URL(sourceValue, LIDL_API_ORIGIN);
        return normalizePositiveInteger(getSearchParam(apiUrlObject.searchParams, 'offset'), fallback);
    } catch {
        return fallback;
    }
}

function getResponseResults(response) {
    if (Array.isArray(response)) return response;
    if (!isRecord(response)) return undefined;

    const resultContainer = getProperty(response, ['results', 'products', 'items', 'data']);
    if (Array.isArray(resultContainer)) return resultContainer;

    if (isRecord(resultContainer)) {
        const nestedResults = getProperty(resultContainer, ['results', 'products', 'items']);
        if (Array.isArray(nestedResults)) return nestedResults;
    }

    return undefined;
}

function getResponseField(response, fieldName) {
    if (!isRecord(response)) return undefined;

    const directValue = getProperty(response, fieldName);
    if (directValue !== undefined) return directValue;

    const resultContainer = getProperty(response, ['results', 'products', 'items', 'data']);
    return isRecord(resultContainer) ? getProperty(resultContainer, fieldName) : undefined;
}

function getProperty(value, propertyNames) {
    if (!isRecord(value)) return undefined;

    const names = Array.isArray(propertyNames) ? propertyNames : [propertyNames];
    const entries = Object.entries(value);
    for (const name of names) {
        const normalizedName = String(name).toLowerCase();
        const entry = entries.find(([key]) => key.toLowerCase() === normalizedName);
        if (entry) return entry[1];
    }

    return undefined;
}

function isRecord(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function normalizeOptionalString(value) {
    if (typeof value !== 'string') return undefined;
    const normalized = value.trim();
    return normalized || undefined;
}

function normalizeLidlUrl(value) {
    const normalized = normalizeOptionalString(value);
    if (!normalized) return undefined;

    if (normalized.startsWith('//')) return `https:${normalized}`;
    if (/^https?:\/\//i.test(normalized)) return normalized;
    if (/^(www\.)?lidl\.com(?:\/|$)/i.test(normalized)
        || /^mobileapi\.lidl\.com(?:\/|$)/i.test(normalized)) {
        return `https://${normalized}`;
    }

    return normalized;
}

function safeDecodeURIComponent(value) {
    try {
        return decodeURIComponent(value);
    } catch {
        return value;
    }
}

function getSearchParam(params, expectedName) {
    for (const [name, value] of params.entries()) {
        if (name.toLowerCase() === expectedName.toLowerCase()) return value;
    }

    return undefined;
}

function hasSearchParam(params, expectedName) {
    return getSearchParam(params, expectedName) !== undefined;
}

function setSearchParam(params, expectedName, value) {
    const matchingNames = [...params.keys()].filter((name) => name.toLowerCase() === expectedName.toLowerCase());
    const primaryName = matchingNames[0] || expectedName;

    for (const duplicateName of matchingNames.slice(1)) {
        params.delete(duplicateName);
    }

    params.set(primaryName, value);
}

function getHeaderValue(headers, expectedName) {
    if (headers && typeof headers.get === 'function') return headers.get(expectedName);
    if (!isRecord(headers)) return undefined;

    return getProperty(headers, expectedName);
}

function getRetryDelay(response, attempt) {
    const retryAfter = getHeaderValue(response?.headers, 'retry-after');
    const retryAfterSeconds = Number(retryAfter);
    let delayMs;

    if (Number.isFinite(retryAfterSeconds) && retryAfterSeconds > 0) {
        delayMs = retryAfterSeconds * 1000;
    } else {
        const retryAfterDate = Date.parse(retryAfter || '');
        delayMs = Number.isFinite(retryAfterDate)
            ? Math.max(0, retryAfterDate - Date.now())
            : attempt * 2000 + Math.floor(Math.random() * 1000);
    }

    return Math.min(MAX_BACKOFF_MS, Math.max(0, delayMs));
}

function isRetryableError(error) {
    if (!error) return false;
    if (error.name === 'AbortError' || error.name === 'TimeoutError') return true;

    const code = String(error.code || '').toUpperCase();
    if (['ECONNRESET', 'ECONNREFUSED', 'ECONNABORTED', 'ETIMEDOUT', 'EAI_AGAIN', 'UND_ERR_CONNECT_TIMEOUT']
        .includes(code)) return true;

    return /timeout|timed out|network|socket|connection/i.test(getErrorMessage(error));
}

function getErrorMessage(error) {
    return error instanceof Error ? error.message : String(error);
}

function sleep(delayMs) {
    return new Promise((resolve) => {
        setTimeout(resolve, delayMs);
    });
}

async function getRuntimeInput() {
    const actorInput = await Actor.getInput();
    if (isRecord(actorInput) && Object.keys(actorInput).length > 0) {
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
            if (isRecord(parsedInput)) {
                return parsedInput;
            }
        } catch {
            // Try the next fallback location.
        }
    }

    return {};
}
