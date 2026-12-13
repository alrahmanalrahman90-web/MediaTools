/*
  Proxy milik sendiri untuk Media Tools (Vercel Edge Function).
  Dipakai downloader TikTok & Instagram supaya request dari browser tidak kena blokir CORS,
  dan file video/audio/foto bisa diunduh (di-stream, jadi tidak kena batas 4,5 MB).

  Pemakaian dari halaman:  /api/proxy?u=<URL yang di-encode>
  Taruh file ini di folder  api/proxy.js  (sejajar dengan index.html), lalu deploy ke Vercel.
*/
export const config = { runtime: 'edge' };

const UA = 'Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Mobile Safari/537.36';
const MAX_HOPS = 5;               // maksimal ikuti redirect
const HEAD_TIMEOUT = 24000;       // Edge Function harus mulai membalas < 25 detik
const MAX_BYTES = 300 * 1024 * 1024;
const OK_TYPE = /^(application\/(json|octet-stream|mp4|x-mpegurl|vnd\.apple\.mpegurl)|video\/|audio\/|image\/|text\/plain|binary\/)/i;
const PASS = ['content-type', 'content-length', 'content-range', 'accept-ranges', 'content-disposition', 'last-modified', 'etag'];

const CORS = { 'access-control-allow-origin': '*', 'access-control-expose-headers': 'content-length, content-range, content-type, content-disposition' };

function json(status, obj) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { ...CORS, 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });
}

/* tolak alamat internal / lokal (cegah penyalahgunaan) */
function privateHost(h) {
  h = h.toLowerCase().replace(/^\[|\]$/g, '');
  if (h === 'localhost' || /\.(localhost|local|internal|lan|home|corp)$/.test(h)) return true;
  if (h.includes(':')) return h === '::1' || h === '::' || /^f[cd]/.test(h) || /^fe[89ab]/.test(h) || h.startsWith('::ffff:');
  const m = h.match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
  if (m) {
    const a = +m[1], b = +m[2];
    return a === 0 || a === 10 || a === 127 || a >= 224 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
  }
  return !h.includes('.');
}

/* hanya melayani halaman sendiri, bukan situs lain */
function crossSite(req) {
  const sf = req.headers.get('sec-fetch-site');
  if (sf && sf !== 'same-origin' && sf !== 'none') return true;
  const self = new URL(req.url).host;
  for (const k of ['origin', 'referer']) {
    const v = req.headers.get(k);
    if (v) { try { if (new URL(v).host !== self) return true; } catch { return true; } }
  }
  return false;
}

function referer(host) {
  if (/(tiktok|tiktokcdn|tiktokv|byteoversea|ibytedtos|muscdn)/i.test(host)) return 'https://www.tiktok.com/';
  if (/(instagram|cdninstagram|fbcdn)/i.test(host)) return 'https://www.instagram.com/';
  return '';
}

export default async function handler(req) {
  const method = req.method;
  if (method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: { ...CORS, 'access-control-allow-methods': 'GET, HEAD, OPTIONS', 'access-control-allow-headers': 'range', 'access-control-max-age': '86400' } });
  }
  if (method !== 'GET' && method !== 'HEAD') return json(405, { status: false, message: 'Method tidak didukung' });
  if (crossSite(req)) return json(403, { status: false, message: 'Proxy ini cuma untuk halaman Media Tools sendiri' });

  const raw = new URL(req.url).searchParams.get('u');
  if (!raw) return json(400, { status: false, message: 'Parameter u (URL tujuan) kosong' });
  let target;
  try { target = new URL(raw); } catch { return json(400, { status: false, message: 'URL tujuan tidak valid' }); }

  const base = { 'user-agent': UA, accept: '*/*', 'accept-language': 'en-US,en;q=0.9' };
  const range = req.headers.get('range');
  if (range) base.range = range;

  let res;
  for (let hop = 0; ; hop++) {
    if (hop > MAX_HOPS) return json(508, { status: false, message: 'Terlalu banyak redirect' });
    if (!/^https?:$/.test(target.protocol) || target.port || target.username || target.password || privateHost(target.hostname)) {
      return json(403, { status: false, message: 'Alamat tujuan tidak diizinkan' });
    }
    const h = { ...base };
    const ref = referer(target.hostname);
    if (ref) h.referer = ref;
    const ac = new AbortController();
    const tm = setTimeout(() => ac.abort(), HEAD_TIMEOUT);
    try {
      res = await fetch(target.toString(), { method, headers: h, redirect: 'manual', signal: ac.signal });
    } catch (e) {
      clearTimeout(tm);
      if (e && e.name === 'AbortError') return json(504, { status: false, message: 'Server sumber timeout. Coba lagi.' });
      return json(502, { status: false, message: 'Gagal terhubung ke server sumber' });
    }
    clearTimeout(tm);
    if ([301, 302, 303, 307, 308].includes(res.status) && res.headers.get('location')) {
      try { target = new URL(res.headers.get('location'), target); } catch { return json(502, { status: false, message: 'Redirect tidak valid' }); }
      continue;
    }
    break;
  }

  const ct = res.headers.get('content-type') || '';
  const trusted = /(^|\.)nexadev\.my\.id$/i.test(target.hostname);   // API sendiri: semua tipe boleh
  if (!trusted && ct && !OK_TYPE.test(ct)) {
    return json(502, { status: false, message: 'Server sumber membalas ' + res.status + ' (' + ct.split(';')[0] + '), bukan file media' });
  }
  const len = +res.headers.get('content-length') || 0;
  if (len > MAX_BYTES) return json(413, { status: false, message: 'File terlalu besar' });

  const out = new Headers(CORS);
  for (const k of PASS) { const v = res.headers.get(k); if (v) out.set(k, v); }
  out.set('cache-control', 'no-store');
  return new Response(method === 'HEAD' ? null : res.body, { status: res.status, headers: out });
}
