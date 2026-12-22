# Lidl Product Scraper API Discovery

Last verified live: 2026-12-22 (Lidl US, impit chrome profile, local runs from this repo).

## Target

- Site: `https://www.lidl.com` (US assortment, `en_US`).
- Surfaces: search results, product listings, product detail pages, and legacy Lidl API URLs.

## Selected API (primary)

- Search endpoint: `GET https://www.lidl.com/q/api/search`
- Legacy `mobileapi.lidl.com/v1/...` requests return HTTP 503 and are not called. Legacy input URLs that map to a search or product are translated to the current search endpoint.
- Legacy `https://www.lidl.com/v1/products/<id>` returns HTTP 404 and is not called.

## Request contract

Query parameters:

| Param          | Value                                                                    |
| -------------- | ------------------------------------------------------------------------ |
| `q`            | Search term or product ID for detail lookup. Omit for a product listing. |
| `locale`       | `en_US`                                                                  |
| `assortment`   | `US`                                                                     |
| `version`      | `2.1.0`                                                                  |
| `offset`       | Zero-based result offset                                                 |
| `fetchsize`    | Page size, capped at `48`                                                |
| `idsOnly`      | `false`                                                                  |
| `productsOnly` | `false`                                                                  |

Do not send `category`; the current endpoint returns an empty response when it is present.

Headers required for the browser flow:

- `accept: application/mindshift.search+json;version=2`
- `accept-language: en-US,en;q=0.9`
- `origin: https://www.lidl.com`
- `referer: https://www.lidl.com/q/search?q=<keyword>` or the input product URL

Client:

- One `Impit({ browser: 'chrome' })` instance for the run, reused across pages.
- TLS certificate validation stays enabled.

## Profile matrix (tested 2026-12-22, search `q=milk`, `fetchsize=1`)

| #   | Profile   | Headers                                    | Result                                    |
| --- | --------- | ------------------------------------------ | ----------------------------------------- |
| 1   | `chrome`  | impit defaults only                        | HTTP 200, 1 item                          |
| 2   | `chrome`  | impit + required headers above             | HTTP 200, 1 item (current implementation) |
| 3   | `firefox` | impit + required headers above             | HTTP 200, 1 item                          |
| 4   | app-style | not tested; desktop endpoint is sufficient | N/A                                       |

## Response shape

Search response fields: `type`, `numFound`, `offset`, `fetchsize`, `items`.

- `type: "search"`: `items` is an array of products.
- `type: "empty"`: no matching products; `items` is absent. Treated as a valid empty result.
- `type: "redirect"`: exact product ID lookup; carries `redirectURL` such as `/p/milbona-milbona-whole-milk/p11675058` and no `items`.

Product data is under `items[].gridbox.data`:

- `productId`, `erpNumber`, `itemId`
- `fullTitle`, `title`
- `keyfacts.description`, `keyfacts.title`
- `canonicalUrl`
- `imageList`, `imageList_V1[].image`
- `price.price`, `price.oldPrice`, `price.currencyCode`, `price.basePrice.text`, `price.packaging.text`
- `category`, `brand.name`
- `stockAvailability.badgeInfo.badges[].type`, `online`

The current search response does not publish ingredients, allergens, GTINs, or in-store aisle/module data. Those dataset fields are left absent rather than fabricated.

## Request flow

1. Resolve input to a source (`search`, `products`, `detail`) and build the search API path.
2. Search/listing: request pages with `offset`, push each mapped page batch, continue while `offset + items.length < numFound`, `results_wanted`, and `max_pages` allow.
3. Detail: query `q=<slug>` for `/p/<slug>/p<id>`, or `q=<id>` for `/products/<id>` and legacy `/v1/products/<id>`. If Lidl returns a redirect, parse the slug from `redirectURL`, query the slug, and match the requested product ID. A missing product fails the run.
4. Map each product defensively; malformed products are skipped, malformed page responses fail when nothing has been saved.

Single points of failure: search endpoint contract or headers; product ID redirect format; 429/5xx availability (bounded retries, 3 attempts, 30 s timeout, 15 s max backoff).

## Pagination

- Start at the offset carried by the input URL, otherwise `0`.
- Page size is `min(48, results_wanted - savedCount)`.
- Advance by the number of raw results consumed so malformed items do not cause duplicate fetches.
- Stop on: `results_wanted` reached, `max_pages` reached, empty page, `next` URL consumed, or `offset + pageSize >= numFound`.

## Field mapping -> dataset fields

- `product_id` <- `productId` / `erpNumber`; `item_id` <- `itemId`
- `name` <- `fullTitle`; `description` / `long_description_*` <- `keyfacts.description`
- `product_url` <- `canonicalUrl`
- `primary_image_url`, `image_urls` <- `imageList_V1` / `imageList`
- `category_ids` <- `category`; `brand_names` <- `brand.name`
- `quantity` <- `price.packaging.text`
- `current_price` <- `price.price`
- `regular_price` <- `price.oldPrice` (when present)
- `promotion_price` <- `price.price` when `price.oldPrice` is present
- `currency` <- `price.currencyCode`; `base_price_text` <- `price.basePrice.text`
- `stock_status_code` <- `stockAvailability.badgeInfo.badges[0].type`, fallback `ONLINE` when `online === true`

## Compatible input URLs

- `https://www.lidl.com/q/search?q=milk`
- `https://www.lidl.com/search/products/milk` (legacy search URL, translated)
- `https://www.lidl.com/p/<slug>/p<id>` (product detail)
- `https://www.lidl.com/products/<id>` (legacy product detail, resolved through search redirect)
- `https://www.lidl.com/products?...` (listing; maps to search without `q`; category and sort filters are ignored and logged as a warning)
- `https://mobileapi.lidl.com/v1/...` (legacy API URLs translated to the current search endpoint)

## Failure log (append-only)

- 2026-12-22: `/products/<id>` returned HTTP 404 because it called `/v1/products/<id>`. Fix: resolve through search API, follow `redirectURL` slug, match product ID. Checked by local detail run and unit tests.
- 2026-12-22: `/products?category=all` returned `type: "empty"` because the code added `category=all` to the search API request. Fix: remove the category query param on the current search endpoint. Checked by local listing run (`Saved 10 product(s)`).
- 2026-12-22: detail lookup for a missing product mapped the search response envelope as a fake product. Fix: require the matching product in `items`; missing product now fails the run. Checked with `/products/999999999999` (exit 1) and unit tests.
- 2026-12-22: first-page request failures returned HTTP success with an empty dataset. Fix: `fetchJson` throws classified terminal errors; first-page and detail failures exit non-zero, later-page failures keep already saved batches. Checked by unit tests for 404, 429 recovery, timeout, and malformed JSON.
- 2026-12-22: input schema had four prefills and no keyword default, and runtime read root `INPUT.json` as a fallback. Fix: one prefill+default on `keyword`, local input moved to `storage/key_value_stores/default/INPUT.json`, runtime reads `Actor.getInput()` only. Checked by local run with omitted URL.
- 2026-12-22: dependencies were on apify 3 / crawlee 3. Bumped to apify 4.0.0, crawlee 4.0.2, impit 0.14.10, cheerio 1.2.0, vitest 5.1.2, prettier 3.10.3, eslint 9.39.5 (latest compatible with `@apify/eslint-config` 2.0.6). Checked by lint, 17 unit tests, and live local runs.
- 2026-12-22: audit fixes. Invalid or unsupported URLs no longer fall back to the default keyword. Listing filters are warned and ignored. `crawlee` dependency removed (apify 4 exports `Dataset`). Lockfile tracked and Docker uses `npm ci`. Dead mobile-API output mappings and dataset columns removed. Nested div description text fixed. Lint/Prettier conflict resolved.
