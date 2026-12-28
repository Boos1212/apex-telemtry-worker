/**
 * Apex Telemetry relay. This front door only passes requests to the Hub
 * (see hub.js), so it uses almost none of the 10 ms CPU allowance.
 */
export { Hub } from './hub.js';

/**
 * Where the app is served from. If it ever moves, change this too or it cannot load.
 * Not exported: Cloudflare only accepts handlers and classes as exports of this file.
 */
const APP_ORIGIN = 'https://boos1212.github.io';

const CORS = {
  'Access-Control-Allow-Origin': APP_ORIGIN, // no other website may read the feed
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, X-Force-Upstream, X-Reset-Apis, X-Apex-Key',
  'Cache-Control': 'no-store'
};
const FEED_REUSE_MS = 20 * 1000;
let recent = null; // saves Durable Object requests when the feed is asked for repeatedly

const hub = (env) => env.HUB.get(env.HUB.idFromName('main'));

export default {
  async scheduled(_event, env) {
    await hub(env).fetch('https://hub/wake'); // restarts the alarm loop if it ever stops
  },

  async fetch(request, env) {
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
    // Browsers always name the page a POST comes from, and a page cannot fake it.
    // News is whole articles for personal reading in the app, so it is not handed to anything else either.
    const url = new URL(request.url);
    if ((request.method === 'POST' || url.pathname === '/news') && request.headers.get('Origin') !== APP_ORIGIN) {
      return new Response('{"ok":false,"error":"Not allowed"}', { status: 403, headers: { ...CORS, 'Content-Type': 'application/json' } });
    }
    const isFeed = url.pathname === '/feed/all-series' || url.pathname === '/';
    if (Number(request.headers.get('Content-Length') || 0) > 8192) { // sixty followed names fit
      return new Response('Too large', { status: 413, headers: CORS });
    }
    try {
      if (isFeed && recent && Date.now() - recent.at < FEED_REUSE_MS) {
        return new Response(recent.body, { headers: { ...CORS, 'Content-Type': 'application/json' } });
      }
      const res = await hub(env).fetch(request);
      const body = await res.arrayBuffer(); // passed through undecoded, which costs the least CPU
      if (isFeed && res.ok) recent = { at: Date.now(), body };
      return new Response(body, { status: res.status, headers: { ...CORS, 'Content-Type': 'application/json' } });
    } catch (err) {
      console.log('request failed', err?.stack || String(err));
      return new Response(JSON.stringify({ schema: 5, events: [], error: String(err?.message || err) }), {
        status: 500, headers: { ...CORS, 'Content-Type': 'application/json' }
      });
    }
  }
};
