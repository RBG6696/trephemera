// One-time OAuth helper — connect your eBay seller account and get a refresh token.
// Env: EBAY_APP_ID, EBAY_CERT_ID, EBAY_RUNAME (RuName from eBay Developer Portal)
// Set RuName Auth Accepted URL to: https://trephemera.com/api/ebay-auth

// The token page names the variable to use, so the two accounts can't be mixed up.
const NEW_SELLER = process.env.EBAY_NEW_SELLER || 'evintagewatches4u';
const OLD_SELLER = process.env.EBAY_SELLER || 'trephemera';

const escapeHtml = (s) => String(s).replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);

async function getUserName(accessToken) {
    const r = await fetch('https://api.ebay.com/ws/api.dll', {
        method: 'POST',
        headers: {
            'X-EBAY-API-CALL-NAME': 'GetUser',
            'X-EBAY-API-COMPATIBILITY-LEVEL': '967',
            'X-EBAY-API-SITEID': '0',
            'X-EBAY-API-IAF-TOKEN': accessToken,
            'Content-Type': 'text/xml'
        },
        body: '<?xml version="1.0" encoding="utf-8"?><GetUserRequest xmlns="urn:ebay:apis:eBLBaseComponents"></GetUserRequest>'
    });
    return (await r.text()).match(/<UserID>([^<]+)<\/UserID>/)?.[1] || '';
}

const OAUTH_SCOPE = process.env.EBAY_OAUTH_SCOPES || 'https://api.ebay.com/oauth/api_scope';

module.exports = async (req, res) => {
    const APP_ID = process.env.EBAY_APP_ID;
    const CERT_ID = process.env.EBAY_CERT_ID;
    const RUNAME = process.env.EBAY_RUNAME;

    res.setHeader('Content-Type', 'text/html; charset=utf-8');

    if (!APP_ID || !CERT_ID || !RUNAME) {
        res.statusCode = 500;
        res.end('<h1>Missing config</h1><p>Set EBAY_APP_ID, EBAY_CERT_ID, and EBAY_RUNAME in Vercel.</p>');
        return;
    }

    const url = new URL(req.url, 'http://localhost');
    const code = url.searchParams.get('code');

    if (!code) {
        const authUrl = `https://auth.ebay.com/oauth2/authorize?client_id=${encodeURIComponent(APP_ID)}&response_type=code&redirect_uri=${encodeURIComponent(RUNAME)}&scope=${encodeURIComponent(OAUTH_SCOPE)}&prompt=login`;
        res.end(`<!DOCTYPE html><html><head><meta charset="utf-8"><title>Connect eBay</title>
<style>body{font-family:Georgia,serif;max-width:560px;margin:60px auto;padding:0 24px;color:#0a1520}
a{color:#9c744b}code{background:#f0e6d8;padding:2px 6px}</style></head><body>
<h1>Connect your eBay seller account</h1>
<p>This one-time step lets the site load an account's exact list of active and sold items. Sign in with the account you want to connect.</p>
<p><a href="${authUrl}">Sign in with eBay</a></p>
<p>After signing in, you will be redirected back here with a refresh token to add to Vercel.</p>
</body></html>`);
        return;
    }

    try {
        const creds = Buffer.from(`${APP_ID}:${CERT_ID}`).toString('base64');
        const r = await fetch('https://api.ebay.com/identity/v1/oauth2/token', {
            method: 'POST',
            headers: { 'Authorization': `Basic ${creds}`, 'Content-Type': 'application/x-www-form-urlencoded' },
            body: `grant_type=authorization_code&code=${encodeURIComponent(code)}&redirect_uri=${encodeURIComponent(RUNAME)}`
        });
        const d = await r.json();

        if (!d.refresh_token) {
            res.statusCode = 500;
            res.end(`<h1>Authorization failed</h1><pre>${JSON.stringify(d, null, 2)}</pre>`);
            return;
        }

        const user = await getUserName(d.access_token).catch(() => '');
        const variable = {
            [NEW_SELLER.toLowerCase()]: 'EBAY_NEW_USER_REFRESH_TOKEN',
            [OLD_SELLER.toLowerCase()]: 'EBAY_USER_REFRESH_TOKEN'
        }[user.toLowerCase()];
        if (!variable) {
            res.statusCode = 400;
            res.end(`<h1>Other account</h1><p>You signed in as <strong>${escapeHtml(user || 'unknown')}</strong>. The site uses ${escapeHtml(NEW_SELLER)} and ${escapeHtml(OLD_SELLER)}. <a href="/api/ebay-auth">Try again</a></p>`);
            return;
        }

        res.end(`<!DOCTYPE html><html><head><meta charset="utf-8"><title>eBay connected</title>
<style>body{font-family:Georgia,serif;max-width:640px;margin:60px auto;padding:0 24px;color:#0a1520}
pre{background:#f0e6d8;padding:16px;overflow:auto;word-break:break-all}ol{line-height:1.8}</style></head><body>
<h1>${escapeHtml(user)} connected</h1>
<p>Add this value in Vercel → Settings → Environment Variables:</p>
<p><strong>Name:</strong> <code>${variable}</code></p>
<pre>${d.refresh_token}</pre>
<ol>
<li>Copy the token above</li>
<li>Paste it into Vercel as <code>${variable}</code></li>
<li>Redeploy the site</li>
<li>This account's items then appear in the collection</li>
</ol>
</body></html>`);
    } catch (err) {
        res.statusCode = 500;
        res.end(`<h1>Error</h1><p>${err.message}</p>`);
    }
};
