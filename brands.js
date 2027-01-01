'use strict';
// Brand detection and photo loading, shared by index.html and collections.html.
// A title is matched on whole words, and the brand named first in it wins.
const BRANDS = [
    ['Rolex'], ['Patek Philippe', 'patek'], ['Audemars Piguet', 'audemars', 'ap royal oak'],
    ['Vacheron Constantin', 'vacheron'], ['Richard Mille'],
    ['A. Lange & Söhne', 'lange & söhne', 'lange & sohne', 'a. lange', 'a lange'],
    ['IWC Schaffhausen', 'iwc'], ['Jaeger-LeCoultre', 'jaeger lecoultre', 'lecoultre', 'jaeger'],
    ['Breguet'], ['Omega'], ['Baume & Mercier', 'baume et mercier', 'baume mercier', 'baume'],
    ['Cartier'], ['Christophe Claret'], ['De Bethune'], ['Greubel Forsey', 'greubel'],
    ['Tag Heuer', 'tag-heuer', 'heuer'],
    ['Universal Genève', 'universal geneve', 'uni compax', 'uni-compax', 'polerouter'],
    ['Van Cleef & Arpels', 'van cleef', 'vancleef'], ['Girard-Perregaux', 'girard perregaux'],
    ['Ulysse Nardin'], ['Breitling'], ['Longines'], ['Zenith'], ['Tissot'], ['Tudor'],
    ['Bvlgari', 'bulgari'], ['Blancpain'], ['Chopard'], ['Piaget'], ['Ebel'], ['Eberhard'],
    ['Eterna', 'eterna-matic'], ['Movado'], ['Zodiac'], ['Rado'], ['Certina'], ['Corum'],
    ['Concord'], ['Fortis'], ['Hamilton'], ['Hublot'], ['Panerai'], ['Franck Muller'], ['Gucci'],
    ['Hermès', 'hermes'], ['Chanel'], ['Dior'], ['Boucheron'], ['Chaumet'], ['Mauboussin'], ['Poiray'],
    ['Bell & Ross'], ['Maurice Lacroix'], ['Maurice Guerdat'], ['Raymond Weil'], ['Nivrel'],
    ['Van Der Bauwede'], ['Louis Rossel'], ['Junghans'], ['Sinn'], ['Glashütte', 'glashutte'],
    ['Seiko'], ['Citizen'], ['Orient'], ['Casio'], ['Pulsar'], ['Bulova'], ['Elgin', 'lord-elgin'],
    ['Waltham'], ['Gruen'], ['Doxa'], ['Enicar'], ['Mido'], ['Milus'], ['Oris'], ['Yema'], ['Lip'],
    ['Nivada'], ['Favre-Leuba', 'favre leuba'], ['Solvil & Titus', 'solvil'], ['Sarcar'],
    ['Salatko'], ['Dorgay'], ['Technos'], ['Roamer'], ['Swatch'], ['Ball'], ['Bergeon'], ['ESA'], ['ETA']
].map(([label, ...extra]) => ({
    key: slugify(label.normalize('NFD').replace(/[\u0300-\u036f]/g, '')),
    label,
    terms: [label.toLowerCase(), ...extra]
}));
const OTHER_BRAND = { key: 'other', label: 'Other' };
// Movement makers name the part, not the watch: only used if nothing else matches.
const MOVEMENT_MAKERS = new Set(['esa', 'eta']);

function slugify(s) { return s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'other'; }
function toTitleCase(s) {
    return (s || '').toLowerCase().replace(/(^|[\s\-&.])([a-zà-ÿ])/g, (m, p, c) => p + c.toUpperCase());
}
function termPosition(text, term) {
    const safe = term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const m = new RegExp(`(^|[^a-z0-9à-ÿ])${safe}(?![a-z0-9à-ÿ])`, 'i').exec(text);
    return m ? m.index + m[1].length : -1;
}
function detectBrand(title) {
    let best = null, bestPos = Infinity, fallback = null;
    for (const b of BRANDS) {
        for (const term of b.terms) {
            const pos = termPosition(title || '', term);
            if (pos < 0) continue;
            if (MOVEMENT_MAKERS.has(b.key)) { fallback = fallback || b; continue; }
            if (pos < bestPos) { best = b; bestPos = pos; }
        }
    }
    const found = best || fallback || OTHER_BRAND;
    return { key: found.key, label: found.label };
}
// A brand that came from eBay itself is trusted over the title, but goes through
// the list above so that "ROLEX" and "Rolex" end up in one group.
function matchKnownBrand(apiBrand) {
    const raw = apiBrand.trim();
    if (/^(unbranded|does not apply|n\/?a|sans marque|merkloos|other)$/i.test(raw)) return { ...OTHER_BRAND };
    const known = detectBrand(raw);
    if (known.key !== 'other') return known;
    const label = toTitleCase(raw);
    return { key: slugify(label), label };
}
function stripBrandFromTitle(title, brandLabel) {
    if (!title || !brandLabel) return title;
    const pattern = brandLabel
        .replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
        .replace(/[éè]/gi, '[eéè]')
        .replace(/-/g, '[ -]?')
        .replace(/&/g, '(?:&|and)');
    return title.replace(new RegExp('^' + pattern + '(?![a-z0-9-])\\s*', 'i'), '') || title;
}
// Listing text is put into the page's HTML, so quotes and brackets must be escaped.
function esc(s) {
    return String(s ?? '').replace(/[&<>"']/g, c => ({ '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;' }[c]));
}
// eBay photos are shown through this site (api/photo.js), because eBay's own server
// is very slow in some browsers. Other addresses are left as they are.
function ebayImg(url, size) {
    const m = /^https:\/\/i\.ebayimg\.com\/(?:thumbs\/)?images\/g\/([\w~-]+)\/s-l\d+\./.exec(url || '');
    return m ? `/photo/${m[1]}/${size}.webp` : url;
}
// Sold items show our own copy of a photo. This keeps eBay's address of each copy.
const ebayCopies = new Map();
function rememberEbayCopies(item) {
    for (const i of [item.image, ...(item.additionalImages || [])]) {
        if (i?.ebayUrl) ebayCopies.set(i.imageUrl, i.ebayUrl);
    }
}
// If a photo fails to load, it is loaded from eBay directly.
function photoAttrs(url) {
    const original = ebayCopies.get(url) || (ebayImg(url, 500) === url ? '' : url);
    return original
        ? `onerror="this.onerror=null;this.removeAttribute('srcset');this.src='${esc(original).replace(/s-l\d+(?=\.)/, 's-l960')}'"`
        : '';
}
