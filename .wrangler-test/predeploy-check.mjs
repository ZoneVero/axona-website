import worker from '../worker.js';
import { spawn } from 'node:child_process';
import { mkdir, cp, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import assert from 'node:assert';
import http from 'node:http';

// Pre-deploy check: prove the Worker strips the navigation-blocking CORP header
// on media, leaves every other page untouched, and keeps the player working.
//
//   node .wrangler-test/predeploy-check.mjs
//
// It copies the REAL assets into /tmp/axona-assets-test, boots `wrangler dev`
// there with this repo's worker.js, then asserts on real HTTP responses.
// Exit 1 on any failure.

const REPO = '/root/axona-website';
const ZONE = '/tmp/axona-assets-test';
const PORT = 8800 + Math.floor(Math.random() * 90);
const BASE = `http://127.0.0.1:${PORT}`;

async function buildZone() {
  await rm(ZONE, { recursive: true, force: true });
  await mkdir(`${ZONE}/pulse/audio`, { recursive: true });
  await mkdir(`${ZONE}/public`, { recursive: true });
  const files = [
    ['_headers', 'public/_headers'],
    ['index.html', 'public/index.html'],
    ['lineup-poster.jpg', 'public/lineup-poster.jpg'],
    ['site.webmanifest', 'public/site.webmanifest'],
    ['pulse/index.html', 'public/pulse/index.html'],
    ['pulse/tracks.json', 'public/pulse/tracks.json'],
    ['pulse/Logo_video_AXONA.mp4', 'public/pulse/Logo_video_AXONA.mp4'],
    ['pulse/audio/we-are-the-impulse.m4a', 'public/pulse/audio/we-are-the-impulse.m4a'],
  ];
  for (const [src, dst] of files) await cp(`${REPO}/${src}`, `${ZONE}/${dst}`);
  await writeFile(`${ZONE}/src-index.js`, `
import worker from '${REPO}/worker.js';
export default {
  async fetch(request, env) {
    return worker.fetch(request, env);
  },
};
`);
  await writeFile(`${ZONE}/wrangler.jsonc`, JSON.stringify({
    name: 'axona-headers-test',
    main: 'src-index.js',
    compatibility_date: '2025-11-01',
    assets: {
      directory: './public',
      binding: 'ASSETS',
      not_found_handling: '404-page',
      run_worker_first: ['/pulse/*', '/*.m4a', '/*.mp3', '/*.mp4', '/*.webm', '/*.jpg', '/*.png', '/*.webp', '/*.wav', '/*.ogg', '/*.svg'],
    },
  }, null, 2));
}

const results = [];
let failed = 0;
function check(name, fn) {
  try { fn(); results.push(`PASS  ${name}`); }
  catch (e) { failed++; results.push(`FAIL  ${name} — ${e.message}`); }
}

await buildZone();

const child = spawn('npx', ['wrangler', 'dev', '--port', String(PORT), '--local'], {
  cwd: ZONE, stdio: ['ignore', 'pipe', 'pipe'],
});
let log = '';
child.stdout.on('data', (d) => { log += d.toString(); });
child.stderr.on('data', (d) => { log += d.toString(); });

async function waitReady(timeoutMs = 60000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    try { const r = await fetch(BASE + '/', { signal: AbortSignal.timeout(3000) }); if (r.status) return true; }
    catch { /* not up */ }
    await new Promise((r) => setTimeout(r, 500));
  }
  return false;
}

async function get(path) {
  try {
    const r = await fetch(BASE + path, {
      headers: { Origin: 'https://weareaxona.com', 'Sec-Fetch-Mode': 'navigate' },
      signal: AbortSignal.timeout(20000),
    });
    return { status: r.status, headers: r.headers, body: Buffer.from(await r.arrayBuffer()) };
  } catch (e) {
    return { status: 0, error: `${e.name}: ${e.message}`, headers: new Headers(), body: Buffer.alloc(0) };
  }
}

function finish(code) {
  try { child.kill('SIGKILL'); } catch { /* already gone */ }
  // workerd is a grandchild and survives a SIGKILL on the npx wrapper.
  try { spawn('pkill', ['-9', '-f', `workerd serve --binary --experimental --socket-addr=entry=localhost:${PORT}`], { stdio: 'ignore' }); } catch { /* best effort */ }
  setTimeout(() => process.exit(code), 600);
}

if (!(await waitReady())) {
  console.error('wrangler dev never became ready:\n' + log.slice(-3000));
  finish(1);
}
await new Promise((r) => setTimeout(r, 800));

// 1. Direct navigation to the single — the exact case Chrome blocked.
const m4a = await get('/pulse/audio/we-are-the-impulse.m4a');
check('m4a 200', () => assert.equal(m4a.status, 200));
check('m4a content-type audio/mp4', () => assert.match(m4a.headers.get('content-type') || '', /audio\/mp4/));
check('m4a CORP is not same-site', () => assert.notEqual(m4a.headers.get('cross-origin-resource-policy'), 'same-site'));
check('m4a real audio body served', () => assert.ok(m4a.body.length > 1_000_000, `only ${m4a.body.length} bytes`));
check('m4a immutable cache kept', () => assert.match(m4a.headers.get('cache-control') || '', /immutable/));

// 2. Video + image, same fix.
const mp4 = await get('/pulse/Logo_video_AXONA.mp4');
check('mp4 200 and CORP fixed', () => {
  assert.equal(mp4.status, 200);
  assert.notEqual(mp4.headers.get('cross-origin-resource-policy'), 'same-site');
});
const jpg = await get('/lineup-poster.jpg');
check('jpg 200 and CORP fixed', () => {
  assert.equal(jpg.status, 200);
  assert.notEqual(jpg.headers.get('cross-origin-resource-policy'), 'same-site');
});

// 3. The player page must survive intact.
const page = await get('/pulse/');
const html = page.body.toString('utf8');
check('pulse page 200 html', () => {
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-type') || '', /text\/html/);
});
check('pulse page still references the video + Audio()', () => {
  assert.ok(html.includes('Logo_video_AXONA.mp4'), 'video src missing');
  assert.ok(html.includes('new Audio()'), 'audio element missing');
});
check('pulse page full size', () => assert.ok(html.length > 30000, `only ${html.length} chars`));

// 4. tracks.json must still parse — the playlist dies silently without it.
const tj = await get('/pulse/tracks.json');
check('tracks.json 200 with 1 track', () => {
  assert.equal(tj.status, 200);
  assert.equal(JSON.parse(tj.body.toString('utf8')).tracks.length, 1);
});

// 5. Non-media HTML untouched: full policy set still present on the home page.
const home = await get('/');
const h = home.headers;
check('home 200', () => assert.equal(home.status, 200));
check('home CSP intact', () => assert.ok((h.get('content-security-policy') || '').includes("default-src 'self'")));
check('home X-Frame-Options DENY', () => assert.equal(h.get('x-frame-options'), 'DENY'));
check('home COOP same-origin', () => assert.equal(h.get('cross-origin-opener-policy'), 'same-origin'));

// 6. 404 handling unchanged.
const nf = await get('/does-not-exist.html');
check('404 still 404', () => assert.equal(nf.status, 404));

console.log(results.join('\n'));
if (failed) console.log('\nWRANGLER LOG TAIL:\n' + log.slice(-2500));
console.log(failed ? `\nRESULT: FAIL (${failed})` : '\nRESULT: ALL PASS');
finish(failed ? 1 : 0);
