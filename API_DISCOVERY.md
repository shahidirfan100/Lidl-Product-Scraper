# Lidl Product Scraper API Discovery

## Current request-flow audit

- The previous `https://mobileapi.lidl.com/v1/...` endpoints are no longer reliable. Direct requests, including residential-proxied requests, return HTTP 503.
- The current Lidl US browser flow uses the web origin and the search route `https://www.lidl.com/q/search?q=milk`.
- The browser search request is:
  - `GET https://www.lidl.com/q/api/search`
  - `Accept: application/mindshift.search+json;version=2`
  - `Accept-Language: en-US,en;q=0.9`
  - `Origin: https://www.lidl.com`
  - `Referer: https://www.lidl.com/q/search?q=milk`
  - Query parameters: `q`, `locale=en_US`, `assortment=US`, `version=2.1.0`, `offset`, `fetchsize`, `idsOnly=false`, and `productsOnly=false`

## Current API response

The endpoint returns JSON with an `items` array and pagination metadata including `numFound`, `offset`, and `fetchsize`.

Product data is under `items[].gridbox.data`, including:

- `productId` / `erpNumber`
- `itemId`
- `fullTitle`
- `keyfacts.description`
- `canonicalUrl`
- `imageList` / `imageList_V1`
- `price.price`
- `price.currencyCode`
- `price.basePrice.text`
- `category`
- `online`

Some fields from the retired mobile API, such as ingredients and allergens, are not present in the current search response. The actor keeps those output fields optional rather than inventing values.

## Compatible input URLs

- Current search URL: `https://www.lidl.com/q/search?q=milk`
- Legacy search URL: `https://www.lidl.com/search/products/milk` (translated to the current API flow)
- Current product URL: `https://www.lidl.com/p/whole-milk/p11675058` (resolved through the current search API)
- Current product listing URL: `https://www.lidl.com/products?...`
- Legacy supported API URLs are translated where the keyword or listing can be represented by the current search API.

## Request and pagination rules

- Use one bounded HTTP request at a time, matching the browser flow.
- Use `fetchsize` for the current API; `numResults` belongs to the retired mobile API and is not the current pagination parameter.
- Continue while `offset + items.length < numFound`, up to the user-provided `results_wanted` and `max_pages` limits.
- Keep the user-selected `storeId` in output context. The current browser API does not require it as a search query parameter.

## Recovery

- Retry 429, 408, 425, 5xx, timeouts, and temporary network errors with bounded backoff.
- Treat malformed JSON, empty responses, and malformed products as recoverable skips.
- Do not retry the retired mobile endpoint as a fallback for the current endpoint.
