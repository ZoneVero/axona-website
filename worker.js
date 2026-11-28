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

    const assets = resolveAssets(env);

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
