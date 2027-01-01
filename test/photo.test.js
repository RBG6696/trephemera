const test = require('node:test');
const assert = require('node:assert');
const handler = require('../api/photo.js');

const asked = [];
let webp = 200;
global.fetch = async (url) => {
    asked.push(url);
    const status = url.endsWith('.webp') ? webp : 200;
    return new Response(status === 200 ? 'picture' : 'no', { status, headers: { 'content-type': status === 200 ? 'image/webp' : 'text/html' } });
};
async function get(query, address = '/api/photo.js?' + query) {
    asked.length = 0;
    const headers = {};
    let body;
    const res = { setHeader: (k, v) => { headers[k] = v; }, end: (b) => { body = b; } };
    await handler({ url: address }, res);
    return { status: res.statusCode, headers, body: String(body || '') };
}
test('serves an eBay photo and lets it be cached', async () => {
    const r = await get('id=ywAAeSwd8Vq~Ldm&size=500');
    assert.deepEqual([r.status, r.body, asked], [200, 'picture', ['https://i.ebayimg.com/images/g/ywAAeSwd8Vq~Ldm/s-l500.webp']]);
    assert.match(r.headers['Cache-Control'], /immutable/);
    assert.equal((await get('', '/photo/ywAAeSwd8Vq~Ldm/500.webp')).status, 200);
});
test('falls back to the other format, and never caches a failure', async () => {
    webp = 404;
    assert.equal((await get('id=ywAAeSwd8Vq~Ldm&size=500')).status, 200);
    webp = 200;
    for (const q of ['', 'id=../../x&size=500', 'id=ywAAeSwd8Vq~Ldm&size=501', 'id=https://evil.example&size=500']) {
        const r = await get(q);
        assert.deepEqual([r.status, asked.length, r.headers['Cache-Control']], [404, 0, 'no-store']);
    }
});
