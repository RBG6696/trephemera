// Serves eBay's photos from this site: /photo/<photo id>/<size>.webp
// Some browsers receive eBay's photo server at a crawl. From here each photo is
// fetched from eBay once and then kept in Vercel's cache, close to the visitor.
// Only eBay photos, in the sizes the pages use, can be requested.
const SIZES = new Set(['400', '500', '600', '900', '960', '1600']);

module.exports = async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    // The address arrives either as the visitor typed it or as vercel.json rewrote it.
    const path = /^\/photo\/([^/]+)\/(\d+)\.webp$/.exec(url.pathname);
    const id = path ? decodeURIComponent(path[1]) : url.searchParams.get('id') || '';
    const size = path ? path[2] : url.searchParams.get('size') || '';

    const fail = (status) => {
        res.statusCode = status;
        res.setHeader('Cache-Control', 'no-store');
        res.end();
    };
    if (!/^[\w~-]{8,40}$/.test(id) || !SIZES.has(size)) return fail(404);

    try {
        for (const ext of ['webp', 'jpg']) {
            const r = await fetch(`https://i.ebayimg.com/images/g/${id}/s-l${size}.${ext}`, {
                signal: AbortSignal.timeout(10000)
            });
            const type = r.headers.get('content-type') || '';
            if (!r.ok || !type.startsWith('image/')) continue;
            const body = Buffer.from(await r.arrayBuffer());
            res.statusCode = 200;
            res.setHeader('Content-Type', type);
            // An eBay photo id always means the same picture.
            res.setHeader('Cache-Control', 'public, max-age=2592000, s-maxage=31536000, immutable');
            res.end(body);
            return;
        }
        fail(404);
    } catch (err) {
        console.error('Photo failed:', id, err.message);
        fail(502);
    }
};
