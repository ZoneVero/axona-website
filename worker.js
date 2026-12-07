/* AXONA — Worker for Cloudflare Workers Static Assets.
 *
 * The Worker exists for ONE reason: to delete a bad header on media files.
 *
 * `_headers` applies `Cross-Origin-Resource-Policy: same-site` to `/*`.
 * For subresources that is harmless, but for top-level navigations Chrome
 * refuses to render the response and the user sees:
 *   net::ERR_BLOCKED_BY_RESPONSE
 * So any audio/video/image opened directly (link to /pulse/audio/x.m4a,
 * shared video URL, right-click "open media in new tab") is blockable.
 *
 * Everything under /pulse/ and every media extension below is routed here
 * via `assets.run_worker_first`, the header is stripped, the asset is served
 * unchanged, and a `media-src 'self'`-compatible policy is re-attached.
 * Anything not matched by run_worker_first never reaches this script and is
 * served straight from the asset store, exactly as before.
 */

const MEDIA_EXT = /\.(m4a|mp3|aac|wav|ogg|oga|mp4|m4v|webm|mov|jpg|jpeg|png|webp|avif|gif|svg|ico)$/i;

function isMediaPath(pathname) {
  return pathname.startsWith('/pulse/') || MEDIA_EXT.test(pathname);
}

const ASSET_BINDING = 'ASSETS';

/**
 * Workers Static Assets exposes the store to the Worker as an `ASSETS` Fetcher
 * binding. Resolve it defensively (see resolution order below) so a wrangler
 * build that does not inject the binding does not take the whole site down.
 * Order: env.ASSETS → any Fetcher binding on env → passthrough fetch.
 */
function resolveAssets(env) {
  if (!env) return null;
  if (env[ASSET_BINDING] && typeof env[ASSET_BINDING].fetch === 'function') return env[ASSET_BINDING];
  for (const key of Object.keys(env)) {
    const v = env[key];
    if (v && typeof v.fetch === 'function' && v !== env) return v;
  }
  return null;
}

/** Strip the headers that make Chrome refuse a top-level media navigation. */
function unblockMedia(res) {
  const headers = new Headers(res.headers);
  headers.delete('Cross-Origin-Resource-Policy');
  headers.delete('Cross-Origin-Embedder-Policy');
  headers.set('Cross-Origin-Resource-Policy', 'cross-origin');
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const isMedia = isMediaPath(url.pathname);

    // --- play counter proxy -------------------------------------------------
    // The counter service lives on the VPS behind the existing tunnel hostname.
    // Proxying through this Worker keeps the page same-origin (no CORS, no new
    // DNS record, no CSP expansion) and gives us CF-Connecting-IP for hashing.
    if (url.pathname === '/api/play' || url.pathname === '/api/play/stats') {
      if (!env.PLAYS_ORIGIN) {
        return new Response(JSON.stringify({ ok: false, error: 'counter not configured' }), {
          status: 503, headers: { 'Content-Type': 'application/json' },
        });
      }
      if (request.method === 'OPTIONS') {
        return new Response(null, { status: 204 });
      }
      const target = env.PLAYS_ORIGIN.replace(/\/$/, '') + url.pathname;
      const init = {
        method: request.method,
        headers: {
          'Content-Type': request.headers.get('Content-Type') || 'application/json',
          'User-Agent': request.headers.get('User-Agent') || '',
          'Referer': request.headers.get('Referer') || '',
          'CF-Connecting-IP': request.headers.get('CF-Connecting-IP') || '',
        },
      };
      if (request.method === 'POST') init.body = await request.text();
      try {
        const r = await fetch(target, init);
        return new Response(r.body, {
          status: r.status,
          headers: {
            'Content-Type': r.headers.get('Content-Type') || 'application/json',
            'Cache-Control': 'no-store',
          },
        });
      } catch (e) {
        // A counter that is down must not surface as a page error.
        return new Response(JSON.stringify({ ok: false, error: 'counter unreachable' }), {
          status: 200, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
        });
      }
    }

    const assets = resolveAssets(env);

    // --- board / smoke test (serviciu local prin tunel) ---------------------
    // /board/ si /board/data sunt servite de Python (127.0.0.1:8140), nu exista
    // in repository. Orice altceva trece pe drumul normal de assets.
    const boardTarget = (env.BOARD_ORIGIN || '').replace(/\/$/, '');
    const boardPath = url.pathname === '/board/data'
      || (url.pathname.startsWith('/board/') && !/\.[a-z0-9]{2,5}$/i.test(url.pathname));
    if (boardTarget && url.pathname !== '/board' && boardPath) {
      const wantsData = url.pathname === '/board/data';
      let sub;
      if (wantsData) sub = '/data';
      else if (url.pathname === '/board') sub = '/';
      else sub = url.pathname.slice('/board'.length); // /board/login -> /login
      try {
        const fwd = {
          'Content-Type': request.headers.get('Content-Type') || 'application/json',
          'X-Board-Token': request.headers.get('X-Board-Token') || '',
        };
        // cookie-ul de sesiune și IP-ul real trebuie să treacă mai departe
        const ck = request.headers.get('Cookie');
        if (ck) fwd['Cookie'] = ck;
        const ip = request.headers.get('CF-Connecting-IP');
        if (ip) fwd['CF-Connecting-IP'] = ip;
        const r = await fetch(boardTarget + sub + url.search, {
          method: request.method,
          headers: fwd,
          body: request.method === 'POST' ? await request.text() : undefined,
        });
        const out = {
          'Content-Type': r.headers.get('Content-Type') || 'application/json',
          'Cache-Control': 'no-store',
          'X-Robots-Tag': 'noindex, nofollow, noarchive',
          'Referrer-Policy': 'no-referrer',
        };
        // Set-Cookie e esențial la /login — fără el browserul nu primește sesiunea
        const sc = r.headers.get('Set-Cookie');
        if (sc) out['Set-Cookie'] = sc;
        if ((r.headers.get('Content-Type') || '').includes('text/html')) {
          out['Content-Security-Policy'] = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; img-src 'self' data:";
        }
        return new Response(r.body, { status: r.status, headers: out });
      } catch (e) {
        return new Response(JSON.stringify({ ok: false, error: 'board unreachable' }), {
          status: 502, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
        });
      }
    }

    // No usable asset binding: serve straight through rather than 500.
    // A missing header is a media nuisance; a broken fetch is a dead site.
    if (!assets) {
      const res = await fetch(request);
      return isMedia ? unblockMedia(res) : res;
    }

    const assetRes = await assets.fetch(request);

    if (!isMedia) return assetRes;

    // Keep nosniff and the asset store's content-type untouched.
    return unblockMedia(assetRes);
  },
};
