import { describe, expect, it, vi } from 'vitest';

import {
    buildPageUrl,
    buildSearchApiPath,
    extractDetailSlug,
    fetchJson,
    getProductIdentifier,
    getResponseResults,
    getRetryDelay,
    mapProduct,
    normalizeSearchProduct,
    resolveSource,
} from '../src/main.js';

const fixtureItem = {
    gridbox: {
        data: {
            productId: 11675058,
            erpNumber: '11675058',
            itemId: 11675058,
            fullTitle: 'MILBONA Milbona whole milk',
            canonicalUrl: '/p/milbona-milbona-whole-milk/p11675058',
            category: 'Food',
            brand: { name: 'MILBONA' },
            keyfacts: { description: '<ul><li>pasteurized</li><li>gallon</li></ul>' },
            imageList_V1: [{ image: 'https://www.lidl.com/assets/a.png' }],
            price: {
                price: 2.45,
                oldPrice: 2.59,
                currencyCode: 'USD',
                basePrice: { text: '$ 0.04 per fl.oz.' },
                packaging: { text: '64 fl.oz.' },
            },
            stockAvailability: {
                badgeInfo: { badges: [{ type: 'IN_STORE' }] },
            },
        },
    },
};

describe('resolveSource', () => {
    it('builds a search source from keyword', () => {
        const source = resolveSource({ keyword: 'milk', storeId: 'US01053' });
        expect(source.mode).toBe('search');
        expect(source.query).toBe('milk');
        expect(source.initialPath).toContain('q=milk');
    });

    it('translates a legacy search URL', () => {
        const source = resolveSource({ url: 'https://www.lidl.com/search/products/milk', storeId: 'US01053' });
        expect(source.mode).toBe('search');
        expect(source.label).toBe('searchUrl');
        expect(source.query).toBe('milk');
    });

    it('resolves /p product URLs to a detail search by slug', () => {
        const source = resolveSource({
            url: 'https://www.lidl.com/p/milbona-milbona-whole-milk/p11675058',
            storeId: 'US01053',
        });
        expect(source.mode).toBe('detail');
        expect(source.productId).toBe('11675058');
        expect(source.initialPath).toContain('q=milbona+milbona+whole+milk');
    });

    it('resolves /products/<id> through the search API, not the dead v1 endpoint', () => {
        const source = resolveSource({ url: 'https://www.lidl.com/products/11675058', storeId: 'US01053' });
        expect(source.mode).toBe('detail');
        expect(source.productId).toBe('11675058');
        expect(source.initialPath).toContain('/q/api/search');
        expect(source.initialPath).toContain('q=11675058');
    });

    it('resolves legacy mobile API product paths through the search API', () => {
        const source = resolveSource({
            url: 'https://mobileapi.lidl.com/v1/products/11675058',
            storeId: 'US01053',
        });
        expect(source.mode).toBe('detail');
        expect(source.initialPath).toContain('q=11675058');
    });

    it('gives a supplied URL priority over a keyword', () => {
        const source = resolveSource({
            url: 'https://www.lidl.com/q/search?q=bread',
            keyword: 'milk',
            storeId: 'US01053',
        });
        expect(source.mode).toBe('search');
        expect(source.query).toBe('bread');
    });

    it('rejects an invalid or unsupported URL instead of falling back to keyword', () => {
        expect(() => resolveSource({ url: 'https://www.lidl.com/foo', keyword: 'milk', storeId: 'US01053' })).toThrow(
            'Unsupported Lidl URL path',
        );
        expect(() => resolveSource({ url: 'https://example.com/milk', keyword: 'milk', storeId: 'US01053' })).toThrow(
            'Unsupported URL host',
        );
        expect(() =>
            resolveSource({ url: 'https://www.lidl.com/q/search', keyword: 'milk', storeId: 'US01053' }),
        ).toThrow('missing the "q" parameter');
    });

    it('drops listing filters that the search API does not support', () => {
        const source = resolveSource({
            url: 'https://www.lidl.com/products?category=Food&sort=productAtoZ',
            storeId: 'US01053',
        });
        expect(source.mode).toBe('products');
        expect(source.initialPath).toContain('/q/api/search');
        expect(source.initialPath).not.toContain('category=');
        expect(source.initialPath).not.toContain('sort=');
    });
});

describe('URL building', () => {
    it('builds search API paths with required params', () => {
        const path = buildSearchApiPath({ query: 'milk', offset: 20, pageSize: 10 });
        const url = new URL(path, 'https://www.lidl.com');
        expect(url.searchParams.get('q')).toBe('milk');
        expect(url.searchParams.get('offset')).toBe('20');
        expect(url.searchParams.get('fetchsize')).toBe('10');
        expect(url.searchParams.get('locale')).toBe('en_US');
    });

    it('updates offset and page size on the next pagination URL', () => {
        const source = resolveSource({ keyword: 'milk', storeId: 'US01053' });
        const next = buildPageUrl({
            pathOrUrl: source.initialPath,
            source,
            pageSize: 20,
            offset: 20,
            storeId: 'US01053',
        });
        const url = new URL(next);
        expect(url.searchParams.get('q')).toBe('milk');
        expect(url.searchParams.get('offset')).toBe('20');
        expect(url.searchParams.get('fetchsize')).toBe('20');
    });

    it('extracts a searchable slug from a product redirect', () => {
        expect(extractDetailSlug('/p/milbona-milbona-whole-milk/p11675058')).toBe('milbona milbona whole milk');
        expect(extractDetailSlug('https://example.com/other')).toBeUndefined();
        expect(extractDetailSlug(undefined)).toBeUndefined();
    });
});

describe('product mapping', () => {
    it('maps current, regular, promotional price and stock status', () => {
        const source = resolveSource({ keyword: 'milk', storeId: 'US01053' });
        const mapped = mapProduct(normalizeSearchProduct(fixtureItem), {
            rank: 1,
            source,
            storeId: 'US01053',
            totalResults: 166,
        });

        expect(mapped.product_id).toBe(11675058);
        expect(mapped.name).toBe('MILBONA Milbona whole milk');
        expect(mapped.current_price).toBe(2.45);
        expect(mapped.regular_price).toBe(2.59);
        expect(mapped.promotion_price).toBe(2.45);
        expect(mapped.stock_status_code).toBe('IN_STORE');
        expect(mapped.currency).toBe('USD');
        expect(mapped.product_url).toBe('https://www.lidl.com/p/milbona-milbona-whole-milk/p11675058');
        expect(mapped.description).toContain('pasteurized');
        expect(mapped.primary_image_url).toBe('https://www.lidl.com/assets/a.png');
    });

    it('returns undefined for a malformed product', () => {
        expect(mapProduct({}, { rank: 1, source: {}, storeId: 'US01053' })).toBeUndefined();
        expect(getProductIdentifier({})).toBeUndefined();
    });

    it('does not duplicate text from nested div descriptions', () => {
        const source = resolveSource({ keyword: 'milk' });
        const mapped = mapProduct(
            normalizeSearchProduct({
                gridbox: { data: { productId: 1, fullTitle: 'Test', keyfacts: { description: '<div>hello</div>' } } },
            }),
            { rank: 1, source, storeId: 'US01053', totalResults: 1 },
        );
        expect(mapped.description).toBe('hello');
        expect(mapped.long_description_text).toBe('hello');
    });

    it('extracts items from the search response and rejects malformed shapes', () => {
        expect(getResponseResults({ items: [fixtureItem], numFound: 1 })).toEqual([fixtureItem]);
        expect(getResponseResults({ type: 'empty' })).toEqual([]);
        expect(getResponseResults({ type: 'redirect' })).toBeUndefined();
        expect(getResponseResults(null)).toBeUndefined();
    });
});

describe('request recovery', () => {
    it('retries 429 with Retry-After and then returns the payload', async () => {
        const fetchMock = vi
            .fn()
            .mockResolvedValueOnce({
                status: 429,
                ok: false,
                headers: { get: () => '0.001' },
            })
            .mockResolvedValueOnce({
                status: 200,
                ok: true,
                headers: { get: () => null },
                json: async () => ({ items: [fixtureItem] }),
            });

        const result = await fetchJson(
            'https://www.lidl.com/q/api/search?q=milk',
            { webUrl: 'https://www.lidl.com/q/search?q=milk' },
            { fetch: fetchMock },
        );

        expect(fetchMock).toHaveBeenCalledTimes(2);
        expect(result.items).toHaveLength(1);
    });

    it('does not retry a permanent 404', async () => {
        const fetchMock = vi.fn().mockResolvedValue({
            status: 404,
            ok: false,
            headers: { get: () => null },
        });

        await expect(fetchJson('https://www.lidl.com/q/api/search?q=milk', {}, { fetch: fetchMock })).rejects.toThrow(
            'HTTP 404',
        );
        expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('fails cleanly on malformed JSON without producing items', async () => {
        const fetchMock = vi.fn().mockResolvedValue({
            status: 200,
            ok: true,
            headers: { get: () => null },
            json: async () => {
                throw new Error('Unexpected token <');
            },
        });

        await expect(fetchJson('https://www.lidl.com/q/api/search?q=milk', {}, { fetch: fetchMock })).rejects.toThrow(
            'Malformed JSON',
        );
        expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('caps Retry-After delays', () => {
        const response = { headers: { get: () => '600' } };
        expect(getRetryDelay(response, 1)).toBe(15000);
    });

    it('aborts timed-out requests and stops after bounded retries', async () => {
        vi.useFakeTimers();
        const fetchMock = vi.fn(
            (_url, options) =>
                new Promise((resolve, reject) => {
                    options.signal.addEventListener('abort', () => {
                        const error = new Error('This operation was aborted');
                        error.name = 'AbortError';
                        reject(error);
                    });
                }),
        );

        const assertion = expect(
            fetchJson('https://www.lidl.com/q/api/search?q=milk', {}, { fetch: fetchMock }),
        ).rejects.toThrow('bounded retries');

        for (let attempt = 0; attempt < 3; attempt++) {
            await vi.advanceTimersByTimeAsync(31000);
            await vi.advanceTimersByTimeAsync(6000);
        }

        await assertion;
        expect(fetchMock).toHaveBeenCalledTimes(3);
        vi.useRealTimers();
    });
});
