// Trephemera — eBay API Proxy
// Shows two eBay accounts as one collection: evintagewatches4u (ebay.com, USD) and
// trephemera (ebay.be, EUR), whose listings are being moved to the first one.
// Env: EBAY_APP_ID, EBAY_CERT_ID, EBAY_DEV_ID (optional)
// Env (new account): EBAY_NEW_USER_REFRESH_TOKEN, EBAY_NEW_SELLER (optional)
// Env (old account): EBAY_USER_REFRESH_TOKEN, EBAY_SELLER (optional)
// Env (persistent sold-item store): UPSTASH_REDIS_REST_URL, UPSTASH_REDIS_REST_TOKEN
//   — provisioned via Vercel Dashboard → Storage → Marketplace → Upstash for Redis.
//   Vercel KV is deprecated; Upstash is its direct successor and uses the same
//   REST-token model, so no other code here needs to change if you migrate later.
// Env (permanent image copies): BLOB_STORE_ID (+ auto-rotated VERCEL_OIDC_TOKEN)
//   — provisioned via Vercel Dashboard → Storage → Blob. The first time a sold
//   item is seen, its images are downloaded from eBay's CDN and re-uploaded here,
//   so the site no longer depends on eBay continuing to host those files.

const { Redis } = require('@upstash/redis');
const { put } = require('@vercel/blob');
const { waitUntil } = require('@vercel/functions');
const zlib = require('node:zlib');

let cachedAppToken = null;
let appTokenExpiry = 0;
const userTokens = new Map(); // refresh-token env name -> { token, expiry }

const TRADING_URL = 'https://api.ebay.com/ws/api.dll';

// Categories searched per account. Anything listed elsewhere is still found through
// the account's own active list, once its refresh token is set.
const ACCOUNTS = [
    {
        seller: process.env.EBAY_NEW_SELLER || 'evintagewatches4u',
        marketplace: 'EBAY_US',
        siteId: '0',
        tokenEnv: 'EBAY_NEW_USER_REFRESH_TOKEN',
        categories: ['281', '1', '371', '267', '11450', '20081'],
        // Own index: nothing that reads the original one shows these sold items.
        soldIndexKey: 'sold:index:new'
    },
    {
        seller: process.env.EBAY_SELLER || 'trephemera',
        marketplace: 'EBAY_BE',
        siteId: '23',
        tokenEnv: 'EBAY_USER_REFRESH_TOKEN',
        categories: ['281', '1', '371'],
        soldIndexKey: 'sold:index'
    }
];
const [NEW_ACCOUNT, OLD_ACCOUNT] = ACCOUNTS;

// Per refresh of the list, so that a big account can't use up eBay's daily call
// limit or the function's time. What is left over is done on the next refreshes.
const MAX_ITEM_LOOKUPS = 20;
const MAX_IMAGE_COPIES = 15;
// Vercel's free plan allows 2,000 photo uploads a month. Going over it blocks every
// stored photo for 30 days, so uploads stop long before that. Sold items whose
// photos are not copied keep showing eBay's.
const MAX_UPLOADS_PER_MONTH = 200;
const MAX_SOLD_IMAGES = 4;
const MAX_COPY_TRIES = 2;
process.env.VERCEL_BLOB_RETRIES ||= '1';
// Reading everything from eBay takes many seconds, so visitors get the last finished
// list from Redis and it is rebuilt behind the scenes once it is this old.
const SNAPSHOT_FRESH_MS = 15 * 60 * 1000;
// Older than this, a visitor waits for a new list instead.
const SNAPSHOT_MAX_MS = 7 * 24 * 3600 * 1000;
// Previews share the live site's Redis, so each keeps a list of its own.
const SNAPSHOT_KEY = `list:v1:${process.env.VERCEL_ENV || 'development'}`;
// Vercel refuses responses over 4.5 MB.
const MAX_LIST_BYTES = 4000000;
const OAUTH_SCOPE = process.env.EBAY_OAUTH_SCOPES || 'https://api.ebay.com/oauth/api_scope';

// ── Persistent sold-item store ──────────────────────────────────────────
// Redis holds every sold item we've ever seen, keyed by itemId, plus a set
// ("sold:index") listing every itemId we've stored so we can enumerate them.
// This is what lets sold items keep showing on the site after eBay's
// GetMyeBaySelling SoldList window (60 days) rolls past them.
const soldItemKey = (id) => `sold:item:${id}`;

let redis = null;
function getRedis() {
    if (redis) return redis;
    // Vercel's Upstash-for-Redis integration injects KV_REST_API_URL / KV_REST_API_TOKEN
    // (legacy naming kept for backward compatibility with the old Vercel KV product),
    // not the UPSTASH_REDIS_REST_* names Redis.fromEnv() looks for by default — so we
    // point the client at them explicitly. Falls back to the Upstash-native names too,
    // in case the store was provisioned directly through Upstash instead of the
    // Vercel Marketplace.
    const url = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
    const token = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;
    if (!url || !token) {
        return null; // not configured — caching is skipped, everything still works live-only
    }
    redis = new Redis({ url, token });
    return redis;
}

async function loadCachedSoldItems(account) {
    const client = getRedis();
    if (!client) return [];
    try {
        const ids = await client.smembers(account.soldIndexKey);
        const items = [];
        for (let i = 0; i < (ids || []).length; i += 100) {
            items.push(...await client.mget(...ids.slice(i, i + 100).map(soldItemKey)));
        }
        return items.filter(Boolean);
    } catch (err) {
        console.error('Redis read failed:', err.message);
        return [];
    }
}

async function persistSoldItems(account, items) {
    const client = getRedis();
    if (!client || !items.length) return false;
    try {
        const pipeline = client.pipeline();
        for (const item of items) {
            pipeline.set(soldItemKey(item.itemId), item);
            pipeline.sadd(account.soldIndexKey, item.itemId);
        }
        await pipeline.exec();
        return true;
    } catch (err) {
        console.error('Redis write failed:', err.message);
        return false;
    }
}

// ── Permanent image copies (Vercel Blob) ────────────────────────────────
// eBay's own image URLs (i.ebayimg.com/...) tend to stay up for a long time
// after a listing ends, but that's not guaranteed — so once an item is sold,
// we make our own permanent copy instead of depending on eBay to keep hosting it.
function safeKey(id) {
    return String(id).replace(/[^a-zA-Z0-9_-]/g, '_');
}

function isBlobUrl(url) {
    return typeof url === 'string' && url.includes('.public.blob.vercel-storage.com');
}

async function uploadImageToBlob(sourceUrl, itemId, index) {
    if (!sourceUrl) return null;
    try {
        const r = await fetch(sourceUrl);
        if (!r.ok) return null;
        const contentType = r.headers.get('content-type') || 'image/jpeg';
        const ext = (contentType.split('/')[1] || 'jpg').split(';')[0];
        const buffer = Buffer.from(await r.arrayBuffer());
        const pathname = `sold-images/${safeKey(itemId)}/${index}.${ext}`;
        const blob = await put(pathname, buffer, {
            access: 'public',
            contentType,
            addRandomSuffix: false,
            allowOverwrite: true
        });
        return blob.url;
    } catch (err) {
        console.error('Blob upload failed:', err.message);
        return null;
    }
}

// Vercel Blob can be authenticated two ways: the older static BLOB_READ_WRITE_TOKEN,
// or the newer OIDC-based setup (BLOB_STORE_ID + an auto-rotated VERCEL_OIDC_TOKEN
// that Vercel injects and refreshes on every deployment). The @vercel/blob SDK
// picks whichever is present automatically — we just need to know if *either*
// is configured before attempting an upload.
function blobConfigured() {
    return Boolean(process.env.BLOB_READ_WRITE_TOKEN || process.env.BLOB_STORE_ID);
}

const soldPhotos = (item) => [item.image, ...(item.additionalImages || [])].filter(i => i?.imageUrl);
const photosToCopy = (item) => soldPhotos(item).slice(0, MAX_SOLD_IMAGES).filter(i => !isBlobUrl(i.imageUrl));

// Counts the uploads before they are made. False once the month's share is used up,
// or if they can't be counted.
async function reserveUploads(count) {
    const client = getRedis();
    if (!client) return false;
    const key = `blob:uploads:${new Date().toISOString().slice(0, 7)}`;
    try {
        if (await client.incrby(key, count) <= MAX_UPLOADS_PER_MONTH) return true;
        await client.decrby(key, count);
    } catch (err) {
        console.error('Upload count failed:', err.message);
    }
    return false;
}

// Uploads only what is missing. Each try is recorded before it starts, so that a
// photo that keeps failing can't be uploaded again on every refresh.
async function copyImagesToBlob(account, item) {
    if (!await reserveUploads(photosToCopy(item).length)) return;
    const tried = { ...item, photoTries: (item.photoTries || 0) + 1 };
    if (!await persistSoldItems(account, [tried])) return;
    const [image, ...additionalImages] = await Promise.all(soldPhotos(item).slice(0, MAX_SOLD_IMAGES).map(async (img, i) => {
        if (isBlobUrl(img.imageUrl)) return img;
        const uploaded = await uploadImageToBlob(img.imageUrl, item.itemId, i);
        return uploaded ? { ...img, imageUrl: uploaded, ebayUrl: img.imageUrl } : img;
    }));
    // Older records can hold more than four copies; those stay.
    additionalImages.push(...soldPhotos(item).slice(MAX_SOLD_IMAGES).filter(i => isBlobUrl(i.imageUrl)));
    await persistSoldItems(account, [{ ...tried, image, additionalImages }]);
}

// One record per listing. eBay's two APIs write the same item number differently
// ("v1|123|0" and "123"), so the plain number is what counts. A record whose
// photos are already copied wins, so nothing is copied twice.
function dedupeSoldById(items) {
    const map = new Map();
    for (const it of items) {
        if (!it.itemId) continue;
        const id = legacyIdFromBrowseId(String(it.itemId));
        const seen = map.get(id);
        if (!seen || (!isBlobUrl(seen.image?.imageUrl) && isBlobUrl(it.image?.imageUrl))) map.set(id, it);
    }
    return [...map.values()];
}

// Like Promise.all(items.map(fn)), with at most `size` running at a time.
async function mapLimit(items, size, fn) {
    const out = new Array(items.length);
    let next = 0;
    await Promise.all(Array.from({ length: Math.min(size, items.length) }, async () => {
        while (next < items.length) {
            const i = next++;
            out[i] = await fn(items[i], i);
        }
    }));
    return out;
}

function decodeEntities(s) {
    const named = { lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', amp: '&' };
    return (s || '').replace(/&(?:#(\d+)|#x([0-9a-f]+)|(lt|gt|quot|apos|nbsp|amp));/gi, (m, dec, hex, name) => {
        if (name) return named[name.toLowerCase()];
        const code = dec ? parseInt(dec, 10) : parseInt(hex, 16);
        return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : m;
    });
}

function stripHtml(html) {
    // The Trading API escapes the whole description once more ("&lt;p&gt;").
    const source = /<\w/.test(html || '') ? html : decodeEntities(html);
    return decodeEntities((source || '')
        .replace(/<style[^>]*>[\s\S]*?<\/style>/gi, '')
        .replace(/<[^>]+>/g, ' '))
        .replace(/\s+/g, ' ')
        .trim();
}

function extractTag(xml, tag) {
    const re = new RegExp(`<${tag}[^>]*>(?:<!\\[CDATA\\[)?([\\s\\S]*?)(?:\\]\\]>)?<\\/${tag}>`, 'i');
    const m = (xml || '').match(re);
    return m ? m[1].trim() : '';
}

function extractAllTags(xml, tag) {
    const re = new RegExp(`<${tag}[^>]*>(?:<!\\[CDATA\\[)?([\\s\\S]*?)(?:\\]\\]>)?<\\/${tag}>`, 'gi');
    const out = [];
    let m;
    while ((m = re.exec(xml || '')) !== null) out.push(m[1].trim());
    return out;
}

function extractItemBlocks(xml) {
    const items = [];
    const re = /<Item>([\s\S]*?)<\/Item>/gi;
    let m;
    while ((m = re.exec(xml || '')) !== null) items.push(m[1]);
    return items;
}

// Pulls a named value out of an Item's <ItemSpecifics><NameValueList> block,
// e.g. extractItemSpecific(block, ['Brand','Manufacturer']) -> "Rolex". This is
// the seller-entered item specific straight from eBay, not a guess from the title.
// Some eBay categories (especially paper ephemera / collectibles, as opposed to
// the watches themselves) don't expose a "Brand" aspect at all and use
// "Manufacturer" or nothing instead, so we check a short priority list.
function extractItemSpecific(block, names) {
    const wanted = (Array.isArray(names) ? names : [names]).map(n => n.toLowerCase());
    const found = {};
    const re = /<NameValueList>([\s\S]*?)<\/NameValueList>/gi;
    let m;
    while ((m = re.exec(block || '')) !== null) {
        const n = extractTag(m[1], 'Name');
        if (n) found[n.toLowerCase()] = extractTag(m[1], 'Value');
    }
    for (const name of wanted) if (found[name]) return found[name];
    return '';
}

function legacyIdFromBrowseId(id) {
    const parts = (id || '').split('|');
    return parts.length >= 2 ? parts[1] : id;
}

const BRAND_ASPECT_NAMES = ['Brand', 'Manufacturer', 'Maker'];

// Pulls the "Brand" aspect out of a full Browse API item resource's localizedAspects
// (only present on item/get, not on item_summary/search results). Same fallback
// chain as the Trading API path above.
function extractBrowseBrand(item) {
    const aspects = item.localizedAspects || item.aspects;
    if (Array.isArray(aspects)) {
        for (const name of BRAND_ASPECT_NAMES) {
            const found = aspects.find(a => (a.name || a.localizedName || '').toLowerCase() === name.toLowerCase());
            if (found) {
                const v = found.value || (Array.isArray(found.values) ? found.values[0] : '') || '';
                if (v) return v;
            }
        }
    }
    return '';
}

function normalizeBrowseItem(item, sold = false) {
    const desc = stripHtml(item.description) || item.shortDescription || '';
    return {
        itemId: item.itemId,
        title: item.title,
        price: item.price,
        condition: item.condition,
        image: item.image,
        additionalImages: item.additionalImages || [],
        itemWebUrl: item.itemWebUrl,
        shortDescription: desc,
        brand: extractBrowseBrand(item),
        country: item.itemLocation?.country,
        listedAt: item.itemOriginDate || item.itemCreationDate,
        sold
    };
}

function normalizeTradingSoldItem(block) {
    const itemId = extractTag(block, 'ItemID');
    const pictureUrls = extractAllTags(block, 'PictureURL');
    const galleryUrl = extractTag(block, 'GalleryURL');
    const mainImage = galleryUrl || pictureUrls[0] || '';
    const priceVal = extractTag(block, 'CurrentPrice') || extractTag(block, 'ConvertedCurrentPrice');
    const priceMatch = block.match(/<(?:CurrentPrice|ConvertedCurrentPrice)[^>]*currencyID="([^"]+)"/i);
    const currency = priceMatch ? priceMatch[1] : 'EUR';

    return {
        itemId,
        title: decodeEntities(extractTag(block, 'Title')),
        price: priceVal ? { value: priceVal, currency } : null,
        condition: extractTag(block, 'ConditionDisplayName'),
        image: mainImage ? { imageUrl: mainImage } : undefined,
        additionalImages: pictureUrls.filter(u => u !== mainImage).map(url => ({ imageUrl: url })),
        itemWebUrl: decodeEntities(extractTag(block, 'ViewItemURL')),
        shortDescription: stripHtml(extractTag(block, 'Description')) || '',
        brand: decodeEntities(extractItemSpecific(block, BRAND_ASPECT_NAMES)),
        country: extractTag(block, 'Country') || undefined,
        listedAt: extractTag(block, 'StartTime') || undefined,
        sold: true
    };
}

async function getAppToken(appId, certId) {
    if (cachedAppToken && Date.now() < appTokenExpiry) return cachedAppToken;
    const creds = Buffer.from(`${appId}:${certId}`).toString('base64');
    const r = await fetch('https://api.ebay.com/identity/v1/oauth2/token', {
        method: 'POST',
        headers: { 'Authorization': `Basic ${creds}`, 'Content-Type': 'application/x-www-form-urlencoded' },
        body: 'grant_type=client_credentials&scope=https://api.ebay.com/oauth/api_scope'
    });
    const d = await r.json();
    if (!d.access_token) throw new Error('Could not get eBay access token');
    cachedAppToken = d.access_token;
    appTokenExpiry = Date.now() + ((d.expires_in || 7200) - 60) * 1000;
    return cachedAppToken;
}

async function getUserToken(account, appId, certId) {
    const refresh = process.env[account.tokenEnv];
    if (!refresh) return null;

    const cached = userTokens.get(account.tokenEnv);
    if (cached && Date.now() < cached.expiry) return cached.token;

    const creds = Buffer.from(`${appId}:${certId}`).toString('base64');
    const r = await fetch('https://api.ebay.com/identity/v1/oauth2/token', {
        method: 'POST',
        headers: { 'Authorization': `Basic ${creds}`, 'Content-Type': 'application/x-www-form-urlencoded' },
        body: `grant_type=refresh_token&refresh_token=${encodeURIComponent(refresh)}&scope=${encodeURIComponent(OAUTH_SCOPE)}`
    });
    const d = await r.json();
    if (!d.access_token) {
        console.error(`eBay refused ${account.tokenEnv}:`, d.error_description || d.error);
        return null;
    }

    userTokens.set(account.tokenEnv, {
        token: d.access_token,
        expiry: Date.now() + ((d.expires_in || 7200) - 60) * 1000
    });
    return d.access_token;
}

async function tradingCall(account, callName, xml, userToken, { appId, devId, certId }) {
    const headers = {
        'X-EBAY-API-CALL-NAME': callName,
        'X-EBAY-API-COMPATIBILITY-LEVEL': '967',
        'X-EBAY-API-SITEID': account.siteId,
        'X-EBAY-API-IAF-TOKEN': userToken,
        'Content-Type': 'text/xml'
    };
    if (devId) headers['X-EBAY-API-DEV-NAME'] = devId;
    if (appId) headers['X-EBAY-API-APP-NAME'] = appId;
    if (certId) headers['X-EBAY-API-CERT-NAME'] = certId;

    const r = await fetch(TRADING_URL, { method: 'POST', headers, body: xml });
    return r.text();
}

// Reads every page of one GetMyeBaySelling list. Returns null if any page fails, so
// that half a list is never mistaken for the whole one.
async function fetchSellingList(account, list, options, userToken, creds) {
    const getPage = async (page) => {
        const xml = `<?xml version="1.0" encoding="utf-8"?>
<GetMyeBaySellingRequest xmlns="urn:ebay:apis:eBLBaseComponents">
  <DetailLevel>ReturnAll</DetailLevel>
  <${list}>
    <Include>true</Include>${options}
    <Pagination>
      <EntriesPerPage>200</EntriesPerPage>
      <PageNumber>${page}</PageNumber>
    </Pagination>
  </${list}>
</GetMyeBaySellingRequest>`;
        const response = await tradingCall(account, 'GetMyeBaySelling', xml, userToken, creds);
        const ack = extractTag(response, 'Ack');
        if (ack !== 'Success' && ack !== 'Warning') {
            throw new Error(extractTag(response, 'LongMessage') || 'no answer');
        }
        // Without this element the list is empty. The response then still holds other
        // lists, such as unsold items, which must not be read as this one.
        return response.match(new RegExp(`<${list}>([\\s\\S]*?)</${list}>`))?.[1] || '';
    };

    try {
        const first = await getPage(1);
        const pages = parseInt(extractTag(first, 'TotalNumberOfPages'), 10) || 1;
        const rest = await mapLimit(Array.from({ length: pages - 1 }, (_, i) => i + 2), 4, getPage);
        return [first, ...rest];
    } catch (err) {
        console.error(`${account.seller} ${list} failed:`, err.message);
        return null;
    }
}

async function fetchSoldViaTrading(account, userToken, creds) {
    const pages = await fetchSellingList(account, 'SoldList', '\n    <DurationInDays>60</DurationInDays>', userToken, creds);
    // Only items inside a real transaction count as sold. A listing that merely
    // ended, like one moved to the other account, has none.
    return (pages || [])
        .flatMap(xml => [...xml.matchAll(/<Transaction>([\s\S]*?)<\/Transaction>/g)].map(m => m[1]))
        .filter(t => extractTag(t, 'TransactionID'))
        .flatMap(extractItemBlocks)
        .map(normalizeTradingSoldItem)
        .filter(i => i.itemId);
}

async function fetchActiveViaTrading(account, userToken, creds) {
    const pages = await fetchSellingList(account, 'ActiveList', '', userToken, creds);
    return pages && pages.flatMap(extractItemBlocks)
        .map(b => ({ ...normalizeTradingSoldItem(b), sold: false }))
        .filter(i => i.itemId);
}

async function fetchBrowseItem(ebayHeaders, id) {
    const trimmed = (id || '').trim();
    if (!trimmed) return null;

    let r;
    if (trimmed.includes('|')) {
        r = await fetch(
            `https://api.ebay.com/buy/browse/v1/item/${encodeURIComponent(trimmed)}`,
            { headers: ebayHeaders }
        );
    } else {
        r = await fetch(
            `https://api.ebay.com/buy/browse/v1/item/get_item_by_legacy_id?legacy_item_id=${encodeURIComponent(trimmed)}`,
            { headers: ebayHeaders }
        );
    }

    let item = await r.json();
    if (item.errors && !trimmed.includes('|')) {
        // A listing with options has no single item: take its first option.
        r = await fetch(
            `https://api.ebay.com/buy/browse/v1/item/get_items_by_item_group?item_group_id=${encodeURIComponent(trimmed)}`,
            { headers: ebayHeaders }
        );
        const group = await r.json();
        item = group.items?.[0];
        if (item && !item.description) item.description = group.commonDescriptions?.[0]?.description;
    }
    if (!item || item.errors) return null;
    return item;
}

async function enrichSoldItem(account, tradingItem, ebayHeaders, userToken, creds) {
    const browseItem = await fetchBrowseItem(ebayHeaders, tradingItem.itemId);
    if (browseItem) {
        const normalized = normalizeBrowseItem(browseItem, true);
        if (!normalized.brand) normalized.brand = tradingItem.brand || '';
        return normalized;
    }
    return (await fetchTradingItem(account, tradingItem.itemId, userToken, creds)) || tradingItem;
}

async function fetchTradingItem(account, legacyId, userToken, creds) {
    const getItemXml = `<?xml version="1.0" encoding="utf-8"?>
<GetItemRequest xmlns="urn:ebay:apis:eBLBaseComponents">
  <ItemID>${legacyId}</ItemID>
  <DetailLevel>ReturnAll</DetailLevel>
</GetItemRequest>`;
    const response = await tradingCall(account, 'GetItem', getItemXml, userToken, creds);
    if (extractTag(response, 'Ack') !== 'Success') return null;
    const block = response.match(/<Item>([\s\S]*?)<\/Item>/i)?.[1];
    return block ? normalizeTradingSoldItem(block) : null;
}

// Everything ever sold on one account: our own permanent record, plus what eBay
// reports for the last 60 days. `save` completes the records: it is slow, so it runs
// after the visitor has the list, and its details show from the next refresh on.
async function loadSoldItems(account, ebayHeaders, userToken, creds) {
    const [cached, live] = await Promise.all([
        loadCachedSoldItems(account),
        userToken ? fetchSoldViaTrading(account, userToken, creds) : []
    ]);
    const known = new Set(cached.map(i => legacyIdFromBrowseId(String(i.itemId))));
    const fresh = dedupeSoldById(live).filter(i => !known.has(String(i.itemId)));
    const records = dedupeSoldById(cached);

    // `shown` holds the item numbers on the site: other records need no photos.
    const save = async (shown) => {
        const detailed = await mapLimit(fresh.slice(0, MAX_ITEM_LOOKUPS), 8,
            item => enrichSoldItem(account, item, ebayHeaders, userToken, creds));
        // Details are saved before the photos, in case the function is stopped.
        await persistSoldItems(account, detailed);
        // Previews share the live site's photo store and its limit.
        if (!blobConfigured() || process.env.VERCEL_ENV !== 'production') return;
        const waiting = [...records, ...detailed]
            .filter(i => shown.has(legacyIdFromBrowseId(String(i.itemId))))
            .filter(i => photosToCopy(i).length && (i.photoTries || 0) < MAX_COPY_TRIES)
            .slice(0, MAX_IMAGE_COPIES);
        await mapLimit(waiting, 4, item => copyImagesToBlob(account, item));

        // Photos copied by earlier versions of this site: find eBay's address of the
        // main one again, in case the copy can't be shown. This uploads nothing.
        const unlinked = records.filter(i => !waiting.includes(i))
            .filter(i => shown.has(legacyIdFromBrowseId(String(i.itemId))))
            .filter(i => isBlobUrl(i.image?.imageUrl) && !i.image.ebayUrl && (i.linkTries || 0) < MAX_COPY_TRIES)
            .slice(0, MAX_ITEM_LOOKUPS);
        const linked = await mapLimit(unlinked, 8, async (item) => {
            const plain = { itemId: legacyIdFromBrowseId(String(item.itemId)) };
            const found = await enrichSoldItem(account, plain, ebayHeaders, userToken, creds).catch(() => plain);
            const ebayUrl = found.image?.imageUrl;
            return { ...item, linkTries: (item.linkTries || 0) + 1, image: { ...item.image, ...(ebayUrl && { ebayUrl }) } };
        });
        await persistSoldItems(account, linked);
    };
    return { items: [...records, ...fresh], save };
}

// Public search, all pages of every category. `ok` is false if any request failed.
async function searchListings(account, ebayHeaders) {
    const getPage = async (category, offset) => {
        const url = `https://api.ebay.com/buy/browse/v1/item_summary/search?category_ids=${category}`
            + `&filter=sellers:%7B${encodeURIComponent(account.seller)}%7D&limit=200&offset=${offset}`;
        try {
            const r = await fetch(url, { headers: ebayHeaders });
            const data = await r.json();
            if (!r.ok || data.errors) throw new Error(data.errors?.[0]?.message || `HTTP ${r.status}`);
            return data;
        } catch (err) {
            console.error(`${account.seller} search in ${category} failed:`, err.message);
            return null;
        }
    };

    const firsts = await Promise.all(account.categories.map(c => getPage(c, 0)));
    const more = firsts.flatMap((data, i) => {
        const pages = Math.ceil(Math.min(data?.total || 0, 10000) / 200);
        return Array.from({ length: Math.max(0, pages - 1) }, (_, p) => [account.categories[i], (p + 1) * 200]);
    });
    const rest = await mapLimit(more, 4, ([category, offset]) => getPage(category, offset));

    const byId = new Map();
    for (const data of [...firsts, ...rest]) {
        for (const item of data?.itemSummaries || []) {
            const id = legacyIdFromBrowseId(item.itemId);
            if (!byId.has(id)) byId.set(id, normalizeBrowseItem(item, false));
        }
    }
    return { byId, ok: [...firsts, ...rest].every(Boolean) };
}

// eBay's public search runs behind: it misses new listings and keeps ended ones.
// The account's own active list is exact, so with a token it decides what is shown.
async function loadActiveItems(account, ebayHeaders, userToken, creds, previous) {
    const [search, own] = await Promise.all([
        searchListings(account, ebayHeaders),
        userToken ? fetchActiveViaTrading(account, userToken, creds) : null
    ]);
    if (!own) return { items: [...search.byId.values()], ok: search.ok && !process.env[account.tokenEnv] };

    let lookups = 0;
    const seen = new Set();
    const unique = own.filter(t => !seen.has(t.itemId) && seen.add(t.itemId));
    const items = await mapLimit(unique, 8, async (t) => {
        let item = search.byId.get(String(t.itemId));
        // Looked up on an earlier refresh: only the price can have changed.
        const before = previous.get(String(t.itemId));
        if (!item && before?.country) item = { ...before, price: t.price || before.price, title: t.title, sold: false };
        if (!item && lookups < MAX_ITEM_LOOKUPS) {
            lookups++;
            const browseItem = await fetchBrowseItem(ebayHeaders, t.itemId);
            if (browseItem) item = normalizeBrowseItem(browseItem, false);
        }
        return item ? { ...item, brand: item.brand || t.brand } : t;
    });
    return { items, ok: true };
}

async function loadAccount(account, appToken, creds, previous) {
    const ebayHeaders = { 'Authorization': `Bearer ${appToken}`, 'X-EBAY-C-MARKETPLACE-ID': account.marketplace };
    const userToken = await getUserToken(account, creds.appId, creds.certId);
    const [active, sold] = await Promise.all([
        loadActiveItems(account, ebayHeaders, userToken, creds, previous),
        loadSoldItems(account, ebayHeaders, userToken, creds)
    ]);
    return { active: active.items, sold: sold.items, saveSold: sold.save, ok: active.ok };
}

// Same words, same item: some stored titles still have "&amp;" for "&".
const titleKey = (item) => decodeEntities(item.title).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

// Stored as sold by an earlier version of this site, but only moved to the new
// account under a slightly different title, so the title can't match them.
const NEVER_SOLD = new Set(['398196646215']);

// Joins the accounts. A listing that was moved exists on both for a while: the new
// copy has the same title and is located in Belgium, and only that one is shown.
function mergeAccounts(current, old) {
    const movedTitles = new Set(current.active.filter(i => i.country === 'BE').map(titleKey));
    const active = [...current.active, ...old.active.filter(i => !movedTitles.has(titleKey(i)))];
    // Newest first, so that the home page shows the latest arrivals.
    active.sort((a, b) => (Date.parse(b.listedAt) || 0) - (Date.parse(a.listedAt) || 0));

    const activeIds = new Set(active.map(i => legacyIdFromBrowseId(String(i.itemId))));
    const soldNow = new Set(current.sold.map(titleKey));
    const sold = [
        ...current.sold,
        // Everything on the old account is in Belgium; its older records don't say so.
        ...old.sold.filter(i => !movedTitles.has(titleKey(i)) && !soldNow.has(titleKey(i))
                && !NEVER_SOLD.has(legacyIdFromBrowseId(String(i.itemId))))
            .map(i => ({ ...i, country: i.country || 'BE' }))
    ].filter(i => !activeIds.has(legacyIdFromBrowseId(String(i.itemId))));
    return [...active, ...sold];
}

// Only what the pages use. Full descriptions and photos are loaded per item.
function toListJson(items) {
    const photo = (i) => ({ imageUrl: i.imageUrl, ebayUrl: i.ebayUrl });
    const slim = (item, maxImages) => ({
        itemId: item.itemId,
        title: item.title,
        price: item.price && { value: item.price.value, currency: item.price.currency },
        condition: item.condition,
        image: item.image?.imageUrl ? photo(item.image) : undefined,
        additionalImages: (item.additionalImages || []).slice(0, maxImages).map(photo),
        itemWebUrl: item.itemWebUrl,
        shortDescription: (item.shortDescription || '').slice(0, 300),
        brand: item.brand || '',
        country: item.country || '',
        listedAt: item.listedAt,
        sold: item.sold === true
    });
    const full = JSON.stringify(items.map(i => slim(i, 24)));
    return Buffer.byteLength(full) <= MAX_LIST_BYTES ? full : JSON.stringify(items.map(i => slim(i, 0)));
}

async function readSnapshot() {
    const client = getRedis();
    if (!client) return null;
    try {
        const saved = await client.get(SNAPSHOT_KEY);
        if (!saved?.data) return null;
        const list = zlib.gunzipSync(Buffer.from(saved.data, 'base64')).toString();
        return { age: Date.now() - saved.at, list };
    } catch (err) {
        console.error('Snapshot read failed:', err.message);
        return null;
    }
}

// Builds the list from eBay and stores it. `after` holds the work that can wait.
async function buildList(creds, snapshot) {
    const token = await getAppToken(creds.appId, creds.certId);
    const previous = new Map((snapshot ? JSON.parse(snapshot.list) : [])
        .filter(i => !i.sold)
        .map(i => [legacyIdFromBrowseId(String(i.itemId)), i]));
    const [current, old] = await Promise.all([
        loadAccount(NEW_ACCOUNT, token, creds, previous),
        loadAccount(OLD_ACCOUNT, token, creds, previous)
    ]);
    const items = mergeAccounts(current, old);
    if (!items.length) throw new Error('No items received from eBay');

    const list = toListJson(items);
    const ok = current.ok && old.ok;
    const after = async () => {
        const client = getRedis();
        // A list with gaps never replaces a complete one.
        if (client && (ok || !snapshot)) {
            const data = zlib.gzipSync(list).toString('base64');
            await client.set(SNAPSHOT_KEY, { at: Date.now() - (ok ? 0 : SNAPSHOT_FRESH_MS), data })
                .catch(err => console.error('Snapshot write failed:', err.message));
        }
        const shown = new Set(items.filter(i => i.sold).map(i => legacyIdFromBrowseId(String(i.itemId))));
        await current.saveSold(shown);
        await old.saveSold(shown);
    };
    return { list, ok, after };
}

async function refreshInBackground(creds, snapshot) {
    try {
        // One refresh at a time, however many visitors there are.
        if (!await getRedis().set(`${SNAPSHOT_KEY}:lock`, 1, { nx: true, ex: 300 })) return;
        const { after } = await buildList(creds, snapshot);
        await after();
    } catch (err) {
        console.error('List refresh failed:', err.message);
    }
}

module.exports = async (req, res) => {
    const APP_ID  = process.env.EBAY_APP_ID;
    const CERT_ID = process.env.EBAY_CERT_ID;
    const DEV_ID  = process.env.EBAY_DEV_ID || '';
    const creds = { appId: APP_ID, devId: DEV_ID, certId: CERT_ID };

    const ITEM_CACHE = 'public, max-age=300, s-maxage=604800, stale-while-revalidate=86400';
    const LIST_CACHE = 'public, max-age=60, s-maxage=300, stale-while-revalidate=86400, stale-if-error=86400';
    // For an old or incomplete list: a newer one is on its way.
    const SHORT_CACHE = 'public, max-age=0, s-maxage=30, stale-while-revalidate=86400, stale-if-error=86400';

    function send(status, cacheControl, payload) {
        res.statusCode = status;
        res.setHeader('Access-Control-Allow-Origin', '*');
        res.setHeader('Content-Type', 'application/json');
        res.setHeader('Cache-Control', cacheControl);
        res.end(typeof payload === 'string' ? payload : JSON.stringify(payload));
    }

    if (req.method === 'OPTIONS') {
        res.statusCode = 200;
        res.setHeader('Access-Control-Allow-Origin', '*');
        res.end();
        return;
    }

    try {
        const url = new URL(req.url, 'http://localhost');
        const itemId = url.searchParams.get('itemId');

        if (itemId) {
            const token = await getAppToken(APP_ID, CERT_ID);
            const ebayHeaders = { 'Authorization': `Bearer ${token}`, 'X-EBAY-C-MARKETPLACE-ID': 'EBAY_BE' };

            const browseItem = await fetchBrowseItem(ebayHeaders, itemId);
            if (browseItem) {
                const images = [
                    browseItem.image?.imageUrl,
                    ...(browseItem.additionalImages || []).map(x => x.imageUrl)
                ].filter(Boolean);
                send(200, ITEM_CACHE, { desc: stripHtml(browseItem.description), images });
                return;
            }

            const legacyId = legacyIdFromBrowseId(itemId);
            for (const account of /^\d+$/.test(legacyId) ? ACCOUNTS : []) {
                const userToken = await getUserToken(account, APP_ID, CERT_ID);
                const item = userToken && await fetchTradingItem(account, legacyId, userToken, creds);
                if (item) {
                    const images = [
                        item.image?.imageUrl,
                        ...item.additionalImages.map(x => x.imageUrl)
                    ].filter(Boolean);
                    send(200, ITEM_CACHE, { desc: item.shortDescription, images });
                    return;
                }
            }

            // Not on eBay anymore (item too old / removed) — fall back to our own
            // permanent record for this item, if we stored it while it was sold.
            const client = getRedis();
            if (client) {
                try {
                    const cached = await client.get(soldItemKey(legacyIdFromBrowseId(itemId)))
                        || await client.get(soldItemKey(itemId));
                    if (cached) {
                        const images = [
                            cached.image?.imageUrl,
                            ...(cached.additionalImages || []).map(x => x.imageUrl)
                        ].filter(Boolean);
                        send(200, ITEM_CACHE, { desc: stripHtml(cached.shortDescription), images });
                        return;
                    }
                } catch (err) {
                    console.error('Redis fallback read failed:', err.message);
                }
            }

            throw new Error('Item not found');
        }

        // ?limit=6 is the home page: the newest items only, so that it loads at once.
        const limit = parseInt(url.searchParams.get('limit'), 10);
        const cut = (list) => limit > 0 ? JSON.stringify(JSON.parse(list).slice(0, limit)) : list;

        const snapshot = await readSnapshot();
        if (snapshot && snapshot.age < SNAPSHOT_MAX_MS) {
            const fresh = snapshot.age < SNAPSHOT_FRESH_MS;
            if (!fresh) waitUntil(refreshInBackground(creds, snapshot));
            send(200, fresh ? LIST_CACHE : SHORT_CACHE, cut(snapshot.list));
            return;
        }

        const { list, ok, after } = await buildList(creds, null);
        waitUntil(after().catch(err => console.error('Saving failed:', err.message)));
        send(200, ok ? LIST_CACHE : SHORT_CACHE, cut(list));

    } catch (err) {
        send(500, 'no-store', { error: err.message });
    }
};
