# Lidl Product Scraper API Discovery

## Existing actor audit
- Existing actor target: `remote.co`
- Existing extraction method: HTML parsing with `CheerioCrawler`
- Existing fields: `title`, `company`, `category`, `location`, `date_posted`, `description_html`, `description_text`, `url`
- Missing product-oriented fields for Lidl: product IDs, GTINs, images, prices, category IDs, stock status, merchandising aisle/module, package metadata, origin, allergens, ingredients

## Discovery process
- HTML source for `https://www.lidl.com/search/products/milk` did not expose `__NEXT_DATA__`, JSON-LD, or a public inline hydration payload.
- The front-end bundle at `https://www.lidl.com/static/index-BbX8tatD.js` exposes a mobile API base:
  - `https://mobileapi.lidl.com`
- The bundle also references these product endpoints:
  - `/v1/search/products`
  - `/v1/products`
  - `/v1/categories/{id}/products`
  - `/v1/items/{id}/products`
  - `/v1/products/{id}`

## Candidate endpoints

### Candidate 1
- Endpoint: `https://mobileapi.lidl.com/v1/search/products?q=milk`
- Method: `GET`
- Auth: none
- Pagination: `offset`, `numResults`, `next`
- Result: accepted

### Candidate 2
- Endpoint: `https://mobileapi.lidl.com/v1/products?category=all&sort=productAtoZ`
- Method: `GET`
- Auth: none
- Pagination: `offset`, `numResults`, `next`
- Result: accepted as secondary list-mode endpoint

### Candidate 3
- Endpoint: `https://mobileapi.lidl.com/v1/categories/{categoryId}/products`
- Method: `GET`
- Auth: none
- Pagination: `offset`, `numResults`, `next`
- Result: accepted as category-mode endpoint

### Candidate 4
- Endpoint: `https://mobileapi.lidl.com/v1/items/{itemId}/products`
- Method: `GET`
- Auth: none
- Pagination: single-result or short list
- Result: accepted as item lookup endpoint

### Candidate 5
- Endpoint: `https://mobileapi.lidl.com/v1/products/{productId}`
- Method: `GET`
- Auth: none
- Pagination: none
- Result: accepted for product-detail URLs

## Selected API
- Endpoint: `https://mobileapi.lidl.com/v1/search/products`
- Method: `GET`
- Auth: none
- Pagination: `offset`, `numResults`, response `next`
- Fields available:
  - `id`
  - `itemId`
  - `name`
  - `gtin`
  - `alternativeGtins`
  - `description`
  - `longDescription`
  - `images`
  - `categories`
  - `brands`
  - `productDimensions`
  - `productOrigin`
  - `allergens`
  - `ingredients`
  - `priceInformation`
  - `tags`
  - `containsAlcohol`
  - `bogoInfo`
  - `stockStatusCode`
  - `merchandizeLayout`
- Fields added versus old actor:
  - product IDs
  - item IDs
  - GTINs
  - image URLs
  - category IDs
  - package metadata
  - origin data
  - price and base-price data
  - stock status
  - aisle/module placement
- Estimated field count: 20+ meaningful fields after cleaning

## API scoring
- Returns JSON directly: +30
- Has more than 15 unique fields: +25
- No auth required: +20
- Has pagination support: +15
- Extends prior output significantly: +10
- Total score: `100`

## Rejected weaker sources
- Page HTML: no stable embedded product payload
- JSON-LD: not present on the search page
- Browser automation: unnecessary because direct HTTP requests already return the full product payload

## Implementation notes
- Direct `gotScraping` requests work with standard browser headers.
- `storeId` is required for stable pricing context; default observed store ID is `US01053`.
- The actor can remain fully HTTP based.
