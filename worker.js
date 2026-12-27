/**
 * Apex Telemetry relay. This front door only passes requests to the Hub
 * (see hub.js), so it uses almost none of the 10 ms CPU allowance.
 */
export { Hub } from './hub.js';

const CORS = {
  'Access-Control-Allow-Origin': '*',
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
    const url = new URL(request.url);
    const isFeed = url.pathname === '/feed/all-series' || url.pathname === '/';
    if (Number(request.headers.get('Content-Length') || 0) > 4096) {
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
