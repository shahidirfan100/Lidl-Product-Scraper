## What does Lidl Product Scraper do?

Lidl Product Scraper collects product records from Lidl US search results, product listings, and product detail pages. Give it a search keyword or a Lidl URL and it returns structured product data with prices, stock status, images, descriptions, and product identifiers for price monitoring, assortment analysis, and catalog enrichment.

## Why use Lidl Product Scraper?

Running this Actor removes the manual work of copying product pages into a spreadsheet and keeps repeat runs consistent because each product keeps its Lidl product ID.

- Prices are split into current, regular, and promotional values, with accepted currency and per-unit price text.
- Stock status comes from Lidl's store availability badges instead of page text.
- Search keywords, search URLs, product listing URLs, product detail URLs, and legacy Lidl API URLs all resolve through the same product flow.
- Product records are pushed page by page, so a failure on a later page keeps the products already collected.
- `results_wanted` and `max_pages` cap the run without changing the search results returned by Lidl.
- Stable `product_id` and `item_id` values make it possible to compare prices across scheduled runs.

## How do you run Lidl Product Scraper?

1. Open the Actor on Apify Store or in Apify Console.
2. Enter a search keyword or a Lidl URL, and optionally adjust `results_wanted` and `max_pages`.
3. Start the run.
4. Open the dataset to review the products and download them in your preferred format.

Smallest valid input:

```json
{
    "keyword": "milk",
    "results_wanted": 10
}
```

## What data does it return?

Each dataset item is one Lidl product. Fields without a value are omitted from the record.

| Field                   | Type    | Description                                         |
| ----------------------- | ------- | --------------------------------------------------- |
| `rank`                  | Integer | Position in the collected output                    |
| `source_type`           | String  | Input mode used for this record                     |
| `source_url`            | String  | Lidl search page or product page used as the source |
| `source_keyword`        | String  | Search keyword when applicable                      |
| `source_total_results`  | Integer | Total results reported by Lidl for the source       |
| `store_id`              | String  | Store identifier saved in output context            |
| `product_id`            | Number  | Lidl product identifier                             |
| `item_id`               | Number  | Lidl item identifier                                |
| `product_url`           | String  | Lidl product detail page                            |
| `name`                  | String  | Product name                                        |
| `description`           | String  | Plain text product description                      |
| `long_description_html` | String  | Product description HTML from Lidl                  |
| `long_description_text` | String  | Plain text version of the product description       |
| `primary_image_url`     | String  | Main product image                                  |
| `image_urls`            | Array   | Product image URLs                                  |
| `category_ids`          | Array   | Lidl category names                                 |
| `brand_names`           | Array   | Product brand names                                 |
| `quantity`              | String  | Package size text, such as `64 fl.oz.`              |
| `current_price`         | Number  | Current selling price                               |
| `regular_price`         | Number  | Regular price when the product is discounted        |
| `promotion_price`       | Number  | Promotional price when the product is discounted    |
| `currency`              | String  | Currency code, such as `USD`                        |
| `base_price_text`       | String  | Per-unit price text, such as `$ 0.04 per fl.oz.`    |
| `stock_status_code`     | String  | Stock status, such as `IN_STORE` or `ONLINE`        |

## What inputs does it accept?

| Parameter        | Type    | Required | Default   | Description                                                                           |
| ---------------- | ------- | -------- | --------- | ------------------------------------------------------------------------------------- |
| `url`            | String  | No       | None      | Lidl search URL, product listing URL, product detail URL, or supported legacy API URL |
| `keyword`        | String  | No       | `milk`    | Search term used when `url` is not provided                                           |
| `results_wanted` | Integer | No       | `20`      | Maximum number of products to collect                                                 |
| `max_pages`      | Integer | No       | `5`       | Safety cap for paginated requests                                                     |
| `storeId`        | String  | No       | `US01053` | Store identifier recorded in output                                                   |

When both `url` and `keyword` are present, `url` takes priority. The Actor queries the US Lidl assortment (`en_US`). `storeId` is saved with each record as context and does not change the Lidl market queried.

## Example runs

### Search by keyword

Collect products for a search term:

```json
{
    "keyword": "organic milk",
    "results_wanted": 20,
    "max_pages": 3
}
```

### Start from a Lidl search URL

Use a search results page:

```json
{
    "url": "https://www.lidl.com/search/products/milk",
    "results_wanted": 30,
    "max_pages": 4
}
```

### Collect a product listing

Start from a listing page:

```json
{
    "url": "https://www.lidl.com/products",
    "results_wanted": 50,
    "max_pages": 2
}
```

### Single product detail

Get one product by its Lidl product page:

```json
{
    "url": "https://www.lidl.com/p/milbona-milbona-whole-milk/p11675058"
}
```

`https://www.lidl.com/products/<id>` and legacy `https://mobileapi.lidl.com/v1/...` URLs are also resolved when the product or search exists. Product IDs that Lidl no longer serves fail the run with a clear message instead of saving an empty or incomplete record.

## Sample output

Real record from a keyword search for `milk`:

```json
{
    "rank": 14,
    "source_type": "keyword",
    "source_url": "https://www.lidl.com/q/search?q=milk",
    "source_keyword": "milk",
    "source_total_results": 166,
    "store_id": "US01053",
    "product_id": 11239273,
    "item_id": 11239273,
    "product_url": "https://www.lidl.com/p/milbona-milbona-lactose-free-whole-milk/p11239273",
    "name": "MILBONA Milbona lactose free whole milk",
    "description": "• ultra pasteurized homogenized\n• vitamin D added\n• Grade A\n• from cows not treated with rBST*\n• refrigerated\n• 64 fl. oz.",
    "long_description_html": "<ul><li>ultra pasteurized homogenized</li><li>vitamin D added</li><li>Grade A</li><li>from cows not treated with rBST*</li><li>refrigerated</li><li>64 fl. oz.</li></ul>",
    "long_description_text": "• ultra pasteurized homogenized\n• vitamin D added\n• Grade A\n• from cows not treated with rBST*\n• refrigerated\n• 64 fl. oz.",
    "primary_image_url": "https://www.lidl.com/assets/gcpca1129c432704c1588703204c23f15c1.png",
    "image_urls": ["https://www.lidl.com/assets/gcpca1129c432704c1588703204c23f15c1.png"],
    "category_ids": ["Food"],
    "brand_names": ["MILBONA"],
    "quantity": "64 fl.oz.",
    "current_price": 2.45,
    "regular_price": 2.59,
    "promotion_price": 2.45,
    "currency": "USD",
    "base_price_text": "$ 0.04 per fl.oz.",
    "stock_status_code": "IN_STORE"
}
```

## What affects the results?

- Lidl's search response does not publish ingredients, allergens, GTINs, or detailed label attributes for every product, so those fields are not part of the current output.
- `regular_price` and `promotion_price` appear only when Lidl returns an old price alongside the current price.
- `stock_status_code` reflects the availability badge Lidl returns, such as `IN_STORE` or `IN_STORE_FROM_DATE_PAST`.
- `results_wanted` limits saved products, and `max_pages` limits paginated requests. A search with no matches finishes with an empty dataset and a log message rather than an error.
- Listing URLs are accepted, but Lidl category and sort query filters are ignored and noted in the run log.
- Repeated runs over the same keyword can return a different order or a different result set as Lidl's assortment changes.

## How do you export or connect the data?

Download the dataset as JSON, CSV, Excel, or XML from Apify. Connect runs to Google Sheets, Airtable, Make, Zapier, Webhooks, or the Apify API.

## Frequently asked questions

### Can I search by keyword instead of URL?

Yes. Supply `keyword` without `url`. If `url` is also present, the URL is used.

### Which Lidl page types are supported?

Search pages, product listing pages, product detail pages, and legacy Lidl API URLs that map to a search or product are supported.

### How many products can I collect?

There is no fixed total beyond `results_wanted`. `max_pages` caps how many paginated requests the run makes.

### Are empty fields included?

No. Missing or empty values are removed before each record is saved.

### Does this work with Lidl stores outside the US?

The Actor queries the US Lidl site with the `en_US` locale and US assortment.

### Is product availability included?

Yes. `stock_status_code` records the availability badge Lidl returns for the product.

### Can I run this on a schedule?

Yes. Apify schedules let you run the Actor daily or weekly to track price and stock changes over time.

### Is this Actor suitable for non-technical users?

Yes. It can be run from Apify Console with form inputs, and the dataset can be downloaded without writing code.

## Related Actors

- [Zepto Product Scraper](https://apify.com/shahidirfan/zepto-product-scraper) - Collect product data from Zepto's quick commerce platform.
- [Apify Store Scraper](https://apify.com/shahidirfan/apify-store-scraper) - Extract data from the Apify Store marketplace.

## Support

For issues, feature requests, or custom Actor work, use the Issues tab on the Actor page or contact the developer through Apify.

For local development, create `storage/key_value_stores/default/INPUT.json` with a JSON input such as `{"keyword":"milk","results_wanted":20}` before running `npm start`.

## Legal notice

This Actor is designed for legitimate data collection from publicly available sources. Users are responsible for using the data responsibly and complying with applicable laws and Lidl's terms of service.
