// Runs the listing API against a simulated eBay: node --test test/*.test.js
const test = require('node:test');
const assert = require('node:assert');
const Module = require('node:module');

const store = new Map(), sets = new Map();
let copies = 0, background = [];
class Redis {
    async smembers(k) { return [...(sets.get(k) || [])]; }
    async mget(...k) { return k.map(x => store.get(x) ?? null); }
    async get(k) { return store.get(k) ?? null; }
    async set(k, v, o) { if (o?.nx && store.has(k)) return null; store.set(k, v); return 'OK'; }
    async incrby(k, n) { store.set(k, (store.get(k) || 0) + n); return store.get(k); }
    async decrby(k, n) { return this.incrby(k, -n); }
    pipeline() {
        return {
            set: (k, v) => store.set(k, v),
            sadd: (k, v) => sets.set(k, (sets.get(k) || new Set()).add(v)),
            exec: async () => {}
        };
    }
}
const load = Module._load;
Module._load = function (name, ...rest) {
    if (name === '@upstash/redis') return { Redis };
    if (name === '@vercel/blob') return { put: async (p) => { copies++; if (world.blobFails?.test(p)) throw new Error('no'); return { url: `https://x.public.blob.vercel-storage.com/${p}` }; } };
    if (name === '@vercel/functions') return { waitUntil: (p) => background.push(p) };
    return load.call(this, name, ...rest);
};
Object.assign(process.env, {
    EBAY_APP_ID: 'a', EBAY_CERT_ID: 'c', KV_REST_API_URL: 'u', KV_REST_API_TOKEN: 't', BLOB_STORE_ID: 'b',
    VERCEL_ENV: 'production', EBAY_USER_REFRESH_TOKEN: 'old', EBAY_NEW_USER_REFRESH_TOKEN: 'new'
});

let world;
const resp = (body, status = 200) => ({
    ok: status < 400, status, json: async () => body, text: async () => String(body),
    headers: { get: () => 'image/jpeg' }, arrayBuffer: async () => new ArrayBuffer(4)
});
const summary = (i) => ({
    itemId: `v1|${i.id}|${i.variation || 0}`, title: i.title, price: { value: i.price, currency: i.cur },
    image: { imageUrl: `https://i.ebayimg.com/images/g/${i.id}/s-l225.jpg` },
    additionalImages: Array.from({ length: i.photos || 8 }, (_, n) => ({ imageUrl: `https://i.ebayimg.com/images/g/${i.id}-${n}-abcdefgh/s-l225.jpg` })),
    itemWebUrl: `https://www.ebay.com/itm/${i.id}?hash=item5cb70b5a4e:g:Q58AAeSwo4NqYlNO`, condition: 'Used',
    itemLocation: { country: i.country }, itemOriginDate: i.date || '2026-06-01T00:00:00.000Z'
});
const xmlItem = (i) => `<Item><ItemID>${i.id}</ItemID><Title>${i.title.replace(/&/g, '&amp;').replace(/"/g, '&quot;')}</Title>`
    + `<SellingStatus><CurrentPrice currencyID="${i.cur}">${i.price}</CurrentPrice></SellingStatus></Item>`;
global.fetch = async (url, opts = {}) => {
    world.calls.push(opts.headers?.['X-EBAY-API-CALL-NAME'] || String(url));
    if (url.includes('oauth2/token')) return resp({ access_token: opts.body.includes('refresh_token=') ? /refresh_token=(\w+)/.exec(opts.body)[1] : 'app', expires_in: 7200 });
    if (url.includes('item_summary/search')) {
        const u = new URL(url), seller = /\{(.+)\}/.exec(u.searchParams.get('filter'))[1];
        assert.equal(opts.headers['X-EBAY-C-MARKETPLACE-ID'], seller === 'trephemera' ? 'EBAY_BE' : 'EBAY_US');
        if (world.searchFails === seller) return resp({ errors: [{ message: 'down' }] }, 500);
        const all = u.searchParams.get('category_ids') === '281' ? world.search[seller] : [];
        const at = +u.searchParams.get('offset');
        return resp({ total: all.length, itemSummaries: all.slice(at, at + 200).map(summary) });
    }
    if (url.includes('/ws/api.dll')) {
        const who = opts.headers['X-EBAY-API-IAF-TOKEN'] === 'old' ? 'trephemera' : 'evintagewatches4u';
        if (world.tradingFails === who) return resp('<Ack>Failure</Ack>');
        const list = /<(ActiveList|SoldList)>/.exec(opts.body)?.[1];
        if (!list) return resp('<Ack>Failure</Ack>');
        const page = +/<PageNumber>(\d+)/.exec(opts.body)[1];
        const all = (list === 'ActiveList' ? world.active : world.sold)[who];
        // What eBay did on 1 January 2027: no SoldList, but an ended listing elsewhere.
        const ended = `<UnsoldList><ItemArray>${(world.ended || []).map(xmlItem).join('')}</ItemArray></UnsoldList>`;
        if (!all.length) return resp(`<Ack>Success</Ack>${ended}`);
        const body = all.slice((page - 1) * 200, page * 200).map(i => list === 'SoldList'
            ? `<OrderTransaction><Transaction>${xmlItem(i)}<TransactionID>1</TransactionID></Transaction></OrderTransaction>` : xmlItem(i)).join('');
        return resp(`<Ack>Success</Ack><${list}>${body}<PaginationResult><TotalNumberOfPages>${Math.ceil(all.length / 200)}</TotalNumberOfPages></PaginationResult></${list}>${ended}`);
    }
    if (url.includes('/buy/browse/v1/item/')) {
        const id = /(?:legacy_item_id|item_group_id)=(\d+)/.exec(url)?.[1];
        const item = world.details?.[id];
        if (!item) return resp({ errors: [{}] }, 404);
        if (item.variation && !url.includes('item_group_id')) return resp({ errors: [{ errorId: 11006 }] }, 400);
        return resp(item.variation ? { items: [summary(item)], commonDescriptions: [{ description: '<p>Six &amp; more</p>' }] } : summary(item));
    }
    return resp('img');
};
const handler = require('../api/ebay-listings.js');
// Makes the stored list old enough to be rebuilt by the next visit.
function age(ms = 16 * 60000) {
    store.get('list:v1:production').at -= ms;
    store.delete('list:v1:production:lock');
}
async function get(query = '') {
    const headers = {};
    let body;
    const res = { setHeader: (k, v) => { headers[k] = v; }, end: (b) => { body = b; } };
    await handler({ url: '/api/ebay-listings' + query, method: 'GET' }, res);
    const callsBefore = world.calls.length;
    await Promise.all(background.splice(0));
    return { status: res.statusCode, headers, body, json: JSON.parse(body), callsBefore };
}

const many = (n, from, over) => Array.from({ length: n }, (_, i) => ({ id: String(from + i), title: `Watch part ${from + i}`, price: '99.99', photos: 20, ...over }));
const oldItems = many(218, 1000, { cur: 'EUR', country: 'BE' });
const newItems = many(895, 5000, { cur: 'USD', country: 'LB' });
const movedOld = { id: '1900', title: 'Omega "Moments" Brochure', price: '49.99', cur: 'EUR', country: 'BE' };
const movedNew = { ...movedOld, id: '9900', price: '54.99', cur: 'USD', date: '2027-01-01T10:00:00.000Z' };
const options = { id: '9901', title: 'ESA Movements Choose 1-6', price: '274.99', cur: 'USD', country: 'BE', variation: 77 };
function reset(over) {
    store.clear(); sets.clear(); copies = 0;
    const s = { evintagewatches4u: [...newItems, movedNew], trephemera: [...oldItems, movedOld] };
    world = {
        calls: [], search: s, ended: [movedOld], details: { 9901: options },
        active: { evintagewatches4u: [...newItems, movedNew, options], trephemera: oldItems },
        sold: { evintagewatches4u: [], trephemera: [] }, ...over
    };
}

test('shows both accounts in full, each item once, in its own currency', async () => {
    reset();
    const { status, json, body, headers } = await get();
    assert.equal(status, 200);
    assert.equal(json.length, 218 + 895 + 2);
    assert.equal(new Set(json.map(i => i.itemId)).size, json.length);
    assert.equal(json.filter(i => i.price.currency === 'USD').length, 897);
    assert.ok(Buffer.byteLength(body) < 4500000, `${body.length} bytes`);
    assert.match(headers['Cache-Control'], /s-maxage=300/);
});
test('a moved listing shows once, newest first, and never as sold', async () => {
    reset();
    // The live site stored the moved brochure as sold.
    store.set('sold:item:1900', { ...summary(movedOld), itemId: '1900', sold: true });
    sets.set('sold:index', new Set(['1900']));
    const { json } = await get();
    const hits = json.filter(i => i.title === movedOld.title);
    assert.deepEqual(hits.map(i => [i.itemId, i.sold, i.price.value]), [['v1|9900|0', false, '54.99']]);
    assert.equal(json[0].title, movedOld.title);
    assert.equal(json.filter(i => i.sold).length, 0);
});
test('an ended listing leaves even while eBay search still has it', async () => {
    reset({ search: { evintagewatches4u: newItems, trephemera: [...oldItems, { ...movedOld, title: 'Gone' }] } });
    assert.ok(!(await get()).json.some(i => i.title === 'Gone'));
});
test('a listing with options is found and has a clean description', async () => {
    reset();
    const { json } = await get();
    assert.equal(json.find(i => i.title === options.title).itemId, 'v1|9901|77');
    assert.equal((await get('?itemId=9901')).json.desc, 'Six & more');
});
test('works from the public search alone, before the new token is set', async () => {
    reset();
    delete process.env.EBAY_NEW_USER_REFRESH_TOKEN;
    const { json, headers } = await get();
    process.env.EBAY_NEW_USER_REFRESH_TOKEN = 'new';
    assert.equal(json.length, 218 + 895 + 1);
    assert.match(headers['Cache-Control'], /s-maxage=300/);
});
test('if eBay half fails, shows what there is and retries soon', async () => {
    reset({ tradingFails: 'evintagewatches4u' });
    const { json, headers } = await get();
    assert.equal(json.length, 218 + 896);
    assert.match(headers['Cache-Control'], /s-maxage=30,/);
});
test('real sales are kept, photos copied once, and the live site is not touched', async () => {
    const sale = (id, cur) => ({ id, title: `Sold ${id}`, price: '10.00', cur, country: 'LB' });
    const sales = many(30, 7000, { cur: 'USD', country: 'LB' });
    reset({ sold: { evintagewatches4u: sales, trephemera: [sale('8000', 'EUR')] } });
    world.details = Object.fromEntries([options, ...sales, sale('8000', 'EUR')].map(i => [i.id, i]));
    for (let i = 0; i < 6; i++) { assert.equal((await get()).json.filter(x => x.sold).length, 31); age(); }
    const before = copies;
    world.calls = [];
    await get();
    assert.equal(copies, before);
    assert.equal(world.calls.filter(c => c.includes('legacy_item_id')).length, 0);
    assert.deepEqual([...sets.get('sold:index')], ['v1|8000|0']);
    // Sold items stay after eBay forgets them.
    world.sold = { evintagewatches4u: [], trephemera: [] };
    age(); await get();
    assert.equal((await get()).json.filter(x => x.sold).length, 31);
});
test('every visit after the first is answered from the stored list', async () => {
    reset();
    await get();
    world.calls = [];
    const fresh = await get();
    assert.equal(fresh.json.length, 1115);
    assert.equal(world.calls.length, 0);
    // Old list: the visitor still doesn't wait, and the next one sees the change.
    world.active.evintagewatches4u = world.active.evintagewatches4u.slice(1);
    age();
    assert.equal((await get()).json.length, 1115);
    assert.equal((await get()).json.length, 1114);
    assert.ok(Buffer.byteLength(JSON.stringify(store.get('list:v1:production'))) < 1000000);
});
test('a failed refresh keeps the last complete list', async () => {
    reset();
    await get(); age();
    world.tradingFails = 'evintagewatches4u'; world.searchFails = 'evintagewatches4u';
    await get();
    assert.equal((await get()).json.length, 1115);
});
test('gives the location, and only the newest items to the home page', async () => {
    reset();
    const { json } = await get('?limit=6');
    assert.equal(json.length, 6);
    assert.equal(json[0].country, 'BE');
    const all = (await get()).json;
    assert.deepEqual([...new Set(all.map(i => i.country))].sort(), ['BE', 'LB']);
});
test('old false "sold" records stay hidden once their originals have moved', async () => {
    const moved = { ...movedNew, id: '9950', title: 'VAN CLEEF & ARPELS 1987 Catalogue' };
    reset();
    world.active.evintagewatches4u = [...world.active.evintagewatches4u, moved];
    world.search.evintagewatches4u = [...world.search.evintagewatches4u, moved];
    const record = (id, title) => store.set(`sold:item:${id}`, { itemId: id, title, price: { value: '1', currency: 'EUR' }, sold: true });
    record('1950', 'VAN CLEEF &amp; ARPELS 1987 Catalogue');
    record('398196646215', 'Bezel');
    record('1951', 'Really sold');
    sets.set('sold:index', new Set(['1950', '398196646215', '1951']));
    assert.deepEqual((await get()).json.filter(i => i.sold).map(i => i.title), ['Really sold']);
});
const sales = (n) => {
    const sold = many(n, 7000, { cur: 'USD', country: 'LB' });
    reset({ sold: { evintagewatches4u: sold, trephemera: [] } });
    world.details = Object.fromEntries([options, ...sold].map(i => [i.id, i]));
};
const visits = async (n) => { for (let i = 0; i < n; i++) { await get(); age(); } };
test('a photo that keeps failing is tried twice, and the others only once', async () => {
    sales(1);
    world.blobFails = /\/0\.jpeg$/;
    await visits(6);
    assert.equal(copies, 4 + 1);
    const item = (await get()).json.find(i => i.sold);
    assert.match(item.image.imageUrl, /ebayimg/);
    assert.match(item.additionalImages[0].imageUrl, /blob/);
    assert.match(item.additionalImages[0].ebayUrl, /ebayimg/);
});
test('uploads stop at the monthly share, and the items still show', async () => {
    sales(70);
    await visits(12);
    assert.equal(copies, 200);
    assert.equal((await get()).json.filter(i => i.sold && i.image.imageUrl).length, 70);
});
test('previews and hidden records upload nothing', async () => {
    sales(3);
    process.env.VERCEL_ENV = 'preview';
    await visits(2);
    process.env.VERCEL_ENV = 'production';
    assert.equal(copies, 0);
    reset();
    store.set('sold:item:1900', { ...summary(movedOld), itemId: '1900', sold: true });
    sets.set('sold:index', new Set(['1900']));
    await visits(2);
    assert.equal(copies, 0);
});
test('photos copied earlier get their eBay address back, without uploads', async () => {
    sales(0);
    const url = 'https://x.public.blob.vercel-storage.com/a/0.jpeg';
    for (const id of ['7700', '7701']) store.set(`sold:item:v1|${id}|0`, { itemId: `v1|${id}|0`, title: id, sold: true, image: { imageUrl: url } });
    sets.set('sold:index:new', new Set(['v1|7700|0', 'v1|7701|0']));
    world.details[7700] = { ...newItems[0], id: '7700' };
    await visits(4);
    const sold = (await get()).json.filter(i => i.sold);
    assert.deepEqual(sold.map(i => i.image.imageUrl), [url, url]);
    assert.match(sold[0].image.ebayUrl, /ebayimg.*7700/);
    assert.equal(sold[1].image.ebayUrl, undefined);
    assert.equal(copies, 0);
    // The one that eBay no longer has is looked up twice, not on every refresh.
    assert.equal(world.calls.filter(c => c.includes('legacy_item_id=7701')).length, 2);
});
