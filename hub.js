/**
 * The one Durable Object. It keeps all data, runs the update loop on its own
 * alarm, and sends notifications. Exactly one copy exists, so no call is doubled.
 */
import { MINUTE, HOUR, DAY, dedupe, venueKey, coordsFor } from './sources.js';
import { SERIES, buildJobs } from './jobs.js';
import { STANDINGS_SERIES, standingsTitles, standingsUrl, parseWikiStandings } from './standings.js';
import { FE_CALENDAR, pageUrl, parseEventLinks, parseRounds, untimedRaces, parseSchedule, zoneLookup, feEvents, nextPage } from './formulae.js';
import {
  resultRequest, winnersUrl, parseWinners, pitStopsUrl, parsePitStops, OPENF1
} from './details.js';
import { createVapidKeys, sendPush, isPushEndpoint, validPushKeys } from './push.js';
import {
  ALERTS, notificationsDue, wants, timeChanges, changeNotes, isQuiet, quietHours, previewNote, digest
} from './notify.js';
import { FEEDS, NEWS_EVERY, parseNews, mergeNews, storyNote } from './news.js';
import { CHANNELS, LOOK_FOR, channelUrl, parseVideos, findVideo, linkedVideo, kindOf, playsInApp } from './highlights.js';
import { GRANDS_PRIX, parseGrandsPrix, parseWeekend, matchWeekend } from './replays.js';

export const SCHEMA = 5;

/* Daily ceilings, all far below Cloudflare's free allowances (100,000 rows
 * written, 100,000 requests). Reaching one pauses upstream calls until 00:00 UTC. */
export const DAILY = { calls: 8000, writes: 40000 };
const PER_TICK_CALLS = 20; // the free plan allows 50 outgoing requests per run
const PER_TICK_PUSHES = 24;
const HOST_GAP = 2 * MINUTE - 10 * 1000; // background calls to one host
const SLOWEST_RETRY = 2 * HOUR; // a job read less often than this is retried sooner after a failure
const LIVE_EVERY = 55 * 1000;
const RESULT_EVERY = 115 * 1000;
const WEATHER_EVERY = 10 * MINUTE - 10 * 1000;
const CHANNEL_EVERY = 20 * MINUTE;
const MAX_FANS = 60;
const MAX_SUBSCRIBERS = 10;
const UNUSED_AFTER = 30 * DAY; // a phone checks in each time the app opens
const TIMED = new Set(['race', 'quali', 'sprint', 'sq']);

const startOf = (ev) => Date.parse(ev.startIso);
const endOf = (ev) => startOf(ev) + (ev.durationMin || 120) * MINUTE;

/** Survives a provider changing its event id. */
export const eventKey = (ev) => `${ev.series}|${ev.sessionType}|${ev.startIso.slice(0, 10)}|${venueKey(ev)}`;

export class Hub {
  constructor(ctx, env) {
    this.storage = ctx.storage;
    this.env = env;
    this.data = new Map();
    this.written = new Map();
    this.events = null;
    this.busy = null;
    this.urlAt = new Map(); // so two tasks never read the same address back to back
    ctx.blockConcurrencyWhile(async () => {
      for (const [key, value] of await this.storage.list()) {
        this.data.set(key, value);
        this.written.set(key, JSON.stringify(value));
      }
    });
  }

  /* ------------------------------------------------------------- Storage */

  get(key, fallback) {
    if (!this.data.has(key)) this.data.set(key, fallback);
    return this.data.get(key);
  }

  meta(nowMs = Date.now()) {
    const meta = this.get('meta', { jobs: {}, hosts: {}, health: {}, lastSuccessAt: 0, lastTickAt: 0, lastSdbAt: 0 });
    const date = new Date(nowMs).toISOString().slice(0, 10);
    if (meta.day?.date !== date) meta.day = { date, calls: 0, writes: 0 };
    return meta;
  }

  async setAlarm(at) {
    this.meta().day.writes++;
    await this.storage.setAlarm(at);
  }

  /** Writes only what changed, and counts every row written. */
  async flush() {
    const meta = this.meta();
    for (const [key, value] of this.data) {
      if (key === 'meta' || value === undefined) continue;
      const text = JSON.stringify(value);
      if (this.written.get(key) === text) continue;
      await this.storage.put(key, value);
      this.written.set(key, text);
      meta.day.writes++;
    }
    meta.day.writes++; // the meta row itself
    await this.storage.put('meta', meta);
  }

  async remove(key) {
    this.data.delete(key);
    this.written.delete(key);
    await this.storage.delete(key);
    this.meta().day.writes++;
  }

  /* ------------------------------------------------------------ Upstream */

  async fetchJson(url, html = false) {
    const meta = this.meta();
    if (this.tickCalls >= PER_TICK_CALLS || meta.day.calls >= DAILY.calls || meta.day.writes >= DAILY.writes) return null;
    this.tickCalls++;
    meta.day.calls++;
    this.urlAt.set(url, Date.now());
    try {
      const res = await fetch(url, {
        signal: AbortSignal.timeout(8000),
        headers: { Accept: html ? 'text/html' : 'application/json', 'User-Agent': 'ApexTelemetry/5 (personal motorsport tracker)' }
      });
      if (!res.ok) return { ok: false, status: res.status, error: `HTTP ${res.status}` };
      const text = (await res.text()).trim();
      if (html && text) return { ok: true, status: res.status, data: text };
      if (!text || text.startsWith('<')) return { ok: false, status: 502, error: 'Empty or HTML reply' };
      return { ok: true, status: res.status, data: JSON.parse(text) };
    } catch (err) {
      const timedOut = err?.name === 'TimeoutError' || err?.name === 'AbortError';
      return { ok: false, status: timedOut ? 504 : 502, error: timedOut ? 'Timed out' : String(err?.message || err) };
    }
  }

  /**
   * A timed task for one session. It runs when `everyMs` has passed, and backs
   * off (doubling, up to 16x) while its source keeps failing.
   */
  async timed(id, everyMs, url, nowMs) {
    const tasks = this.get('tasks', {});
    const task = tasks[id] || (tasks[id] = { at: 0, fails: 0 });
    if (nowMs - task.at < everyMs * 2 ** Math.min(task.fails, 4)) return null;
    if (nowMs - (this.urlAt.get(url) || 0) < LIVE_EVERY) return null;
    const response = await this.fetchJson(url);
    if (!response) return null;
    task.at = nowMs;
    task.fails = response.ok ? 0 : task.fails + 1;
    if (response.ok) this.meta().lastSuccessAt = nowMs;
    return response;
  }

  /* -------------------------------------------------------------- Events */

  baseEvents(nowMs = Date.now()) {
    if (!this.events) {
      const all = [];
      for (const [key, value] of this.data) if (key.startsWith('src:') && value) all.push(...value.events);
      const oldest = Date.UTC(new Date(nowMs).getUTCFullYear() - 1, 0, 1);
      this.events = dedupe(all).filter((e) => startOf(e) >= oldest);
    }
    return this.events;
  }

  /** Events with results, weather and extras attached. */
  fullEvents() {
    const weather = this.get('weather', {});
    const winners = this.get('winners', {});
    const videos = this.get('videos', {});
    const replays = this.get('replays', {});
    return this.baseEvents().map((ev) => {
      const key = eventKey(ev);
      const found = this.data.get(`x:${key}`);
      const out = { ...ev, key, coords: coordsFor(ev) };
      out.resultsFinal = ev.statusOverride === 'FINISHED' && Boolean(ev.fullResults || ev.resultSummary);
      if (found) {
        if (found.rows?.length) {
          out.fullResults = found.rows;
          out.resultSummary = found.rows.slice(0, 3).map((r) => `${r.pos}. ${r.driver}`).join(' \u2022 ');
        } else if (found.summary) out.resultSummary = found.summary;
        out.resultsFinal = Boolean(found.final) || out.resultsFinal;
        out.resultSource = found.source;
        out.extras = found.extras || null;
      }
      const venue = venueKey(ev);
      const forecast = weather[venue];
      if (forecast && Date.now() - forecast.updatedAt < 3 * HOUR) {
        const hours = forecast.hours.filter((h) => h.t >= startOf(ev) - HOUR && h.t <= endOf(ev));
        if (hours.length) out.weather = { updatedAt: forecast.updatedAt, hours };
      }
      if (ev.circuitId && winners[ev.circuitId]) out.pastWinners = winners[ev.circuitId].list;
      if (videos[key]?.id) out.video = { id: videos[key].id, inApp: videos[key].inApp };
      if (replays[key]) out.appleTv = replays[key].url;
      return out;
    });
  }

  /* ---------------------------------------------------------------- Loop */

  async alarm() {
    await this.tick();
  }

  tick() {
    if (!this.busy) this.busy = this.runTick().finally(() => { this.busy = null; });
    return this.busy;
  }

  async runTick() {
    const nowMs = Date.now();
    const meta = this.meta(nowMs);
    meta.lastTickAt = nowMs;
    this.tickCalls = 0;
    let next = nowMs + 2 * MINUTE;
    try {
      // Set first: if anything below fails, the loop still continues.
      await this.setAlarm(next);
      const events = this.baseEvents(nowMs);
      const near = events.filter((e) => !e.timeTbc && nowMs >= startOf(e) - 26 * HOUR && nowMs <= endOf(e) + 3 * DAY);
      await this.runLive(near, nowMs);
      await this.runResults(near, nowMs);
      await this.runWeather(near, nowMs);
      await this.runBackfill(events, nowMs);
      await this.runExtras(events, nowMs);
      await this.runStandings(nowMs);
      await this.runFormulaE(nowMs);
      await this.runBackground(nowMs);
      await this.runNotifications(nowMs);
      await this.runNews(nowMs);
      await this.runHighlights(events, nowMs);
      await this.runRatings(events, nowMs);
      await this.runReplays(events, nowMs);
      this.prune(nowMs);

      const busy = near.some((e) => nowMs >= startOf(e) - 75 * MINUTE && nowMs <= endOf(e) + 2 * HOUR);
      if (busy) {
        next = nowMs + MINUTE;
        await this.setAlarm(next);
      }
    } catch (err) {
      console.log('tick failed', err?.stack || String(err));
    }
    await this.flush();
  }

  /** Running order every minute while a session is on, where a free live source exists. */
  async runLive(near, nowMs) {
    for (const ev of near) {
      if (!TIMED.has(ev.sessionType) || nowMs < startOf(ev) || nowMs > endOf(ev)) continue;
      const request = resultRequest(ev, true);
      if (request) await this.collect(ev, request, LIVE_EVERY, nowMs, `live:${request.url}`);
    }
  }

  /** Every 2 minutes for 2 hours after a session, then every 30 minutes for 3 days. */
  async runResults(near, nowMs) {
    for (const ev of near) {
      const end = endOf(ev);
      if (!TIMED.has(ev.sessionType) || nowMs <= end || nowMs > end + 3 * DAY) continue;
      const key = eventKey(ev);
      if (this.data.get(`x:${key}`)?.final || (ev.fullResults && ev.statusOverride === 'FINISHED')) continue;
      const request = resultRequest(ev, false);
      if (request) {
        const every = nowMs <= end + 2 * HOUR ? RESULT_EVERY : 30 * MINUTE;
        await this.collect(ev, request, every, nowMs, `result:${key}`);
      }
    }
  }

  /**
   * Fills in older F1 and NASCAR results (after a new install, or a long source
   * outage). One call every 10 minutes at most, newest session first.
   */
  async runBackfill(events, nowMs) {
    const meta = this.meta(nowMs);
    if (nowMs - (meta.hosts.backfill || 0) < 10 * MINUTE) return;
    const tasks = this.get('tasks', {});
    for (let i = events.length - 1; i >= 0; i--) {
      const ev = events[i];
      const covered = ev.series === 'F1' || ev.series === 'NASCAR';
      if (!covered || !TIMED.has(ev.sessionType) || endOf(ev) + 3 * DAY >= nowMs || ev.fullResults) continue;
      const key = eventKey(ev);
      if (this.data.has(`x:${key}`) || nowMs - (tasks[`back:${key}`]?.at || 0) < 3 * DAY) continue;
      const request = resultRequest(ev, false);
      if (!request || request.source === 'ESPN') continue;
      meta.hosts.backfill = nowMs;
      await this.collect(ev, request, 3 * DAY, nowMs, `back:${key}`);
      return;
    }
  }

  async collect(ev, request, everyMs, nowMs, taskId) {
    const response = await this.timed(taskId, everyMs, request.url, nowMs);
    if (!response?.ok) return;
    const found = request.parse(response.data);
    if (!found) return;
    this.data.set(`x:${eventKey(ev)}`, {
      ...this.data.get(`x:${eventKey(ev)}`),
      ...found,
      source: request.source,
      at: startOf(ev)
    });
  }

  /** Every 10 minutes from an hour before a session until it ends. */
  async runWeather(near, nowMs) {
    const done = new Set();
    for (const ev of near) {
      if (nowMs < startOf(ev) - HOUR || nowMs > endOf(ev)) continue;
      const venue = venueKey(ev);
      const coords = coordsFor(ev);
      if (!coords || done.has(venue)) continue;
      done.add(venue);
      const url = 'https://api.open-meteo.com/v1/forecast?latitude=' + coords[0] + '&longitude=' + coords[1] +
        '&hourly=temperature_2m,precipitation_probability,wind_speed_10m,wind_gusts_10m' +
        '&temperature_unit=fahrenheit&wind_speed_unit=mph&timezone=UTC&forecast_days=3&past_days=1';
      const response = await this.timed(`weather:${venue}`, WEATHER_EVERY, url, nowMs);
      const h = response?.ok && response.data.hourly;
      if (!h?.time) continue;
      this.get('weather', {})[venue] = {
        updatedAt: nowMs,
        hours: h.time.map((t, i) => ({
          t: Date.parse(t + 'Z'),
          temp: h.temperature_2m?.[i] ?? null,
          rain: h.precipitation_probability?.[i] ?? null,
          wind: h.wind_speed_10m?.[i] ?? null,
          gust: h.wind_gusts_10m?.[i] ?? null
        })).filter((x) => x.t >= nowMs - 6 * HOUR && x.t <= nowMs + 30 * HOUR)
      };
    }
  }

  /** F1 only: past winners for the next circuits, then pit stops and tyres after a race. */
  async runExtras(events, nowMs) {
    const winners = this.get('winners', {});
    const next = events.find((e) => e.series === 'F1' && e.sessionType === 'race' && e.circuitId && endOf(e) > nowMs);
    if (next && !(nowMs - (winners[next.circuitId]?.at || 0) < 7 * DAY)) {
      const response = await this.timed(`winners:${next.circuitId}`, HOUR, winnersUrl(next.circuitId), nowMs);
      const list = response?.ok && parseWinners(response.data);
      if (list) winners[next.circuitId] = { at: nowMs, list };
    }

    const race = events.filter((e) => e.series === 'F1' && e.sessionType === 'race' && e.roundNumber &&
      endOf(e) + HOUR < nowMs && nowMs - endOf(e) < 10 * DAY).pop();
    if (!race) return;
    const key = `x:${eventKey(race)}`;
    const found = this.data.get(key);
    if (!found?.final) return;
    const extras = { ...found.extras };

    if (!extras.pitStops) {
      const response = await this.timed(`pits:${key}`, 30 * MINUTE, pitStopsUrl(race), nowMs);
      const stops = response?.ok && parsePitStops(response.data);
      if (stops) extras.pitStops = stops;
    }
    if (!extras.stints) {
      const list = await this.timed(`of1:${key}`, HOUR,
        `${OPENF1}/sessions?year=${race.season}&session_name=Race`, nowMs);
      const session = list?.ok && Array.isArray(list.data) &&
        list.data.find((s) => Math.abs(Date.parse(s.date_start) - startOf(race)) < DAY);
      if (session) {
        const [drivers, stints, control] = [
          await this.fetchJson(`${OPENF1}/drivers?session_key=${session.session_key}`),
          await this.fetchJson(`${OPENF1}/stints?session_key=${session.session_key}`),
          await this.fetchJson(`${OPENF1}/race_control?session_key=${session.session_key}`)
        ];
        if (drivers?.ok && stints?.ok && Array.isArray(stints.data) && stints.data.length) {
          const names = new Map(drivers.data.map((d) => [d.driver_number, d.last_name || d.name_acronym]));
          extras.stints = stints.data.map((s) => ({
            driver: names.get(s.driver_number) || `#${s.driver_number}`,
            stint: s.stint_number, compound: s.compound, from: s.lap_start, to: s.lap_end
          }));
        }
        if (control?.ok && Array.isArray(control.data)) {
          extras.incidents = control.data
            .filter((m) => m.category === 'SafetyCar' || m.flag === 'RED')
            .map((m) => ({ lap: m.lap_number, message: m.message }));
        }
      }
    }
    this.data.set(key, { ...found, extras });
  }

  /** Each table is re-read every 6 hours, one series per tick. */
  async runStandings(nowMs) {
    const checked = this.get('standingsChecked', {});
    const series = STANDINGS_SERIES.filter((s) => nowMs - (checked[s] || 0) >= 6 * HOUR)
      .sort((a, b) => (checked[a] || 0) - (checked[b] || 0))[0];
    if (!series) return;
    const meta = this.meta(nowMs);
    if (nowMs - (meta.hosts.wikipedia || 0) < HOST_GAP) return;

    const progress = this.get('standingsTry', {});
    const titles = standingsTitles(series, new Date(nowMs).getUTCFullYear());
    const n = progress[series] || 0;
    const response = await this.fetchJson(standingsUrl(titles[n]));
    if (!response) return;
    meta.hosts.wikipedia = nowMs;
    const table = response.ok && parseWikiStandings(response.data);
    const failed = this.get('standingsErrors', {});
    if (table) delete failed[series];
    else if (!response.ok) failed[series] = response.error;
    if (table) {
      this.data.set(`table:${series}`, {
        ...table,
        season: Number(/\d{4}/.exec(titles[n])[0]) + (series === 'Formula E' ? 1 : 0),
        source: 'Wikipedia',
        url: 'https://en.wikipedia.org/wiki/' + encodeURIComponent(titles[n].replace(/ /g, '_')),
        asOf: new Date(nowMs).toISOString()
      });
    }
    // A missing or table-less page means: try the next candidate title, then wait.
    const more = !table && response.ok && n + 1 < titles.length;
    progress[series] = more ? n + 1 : 0;
    // A failed request is retried in 30 minutes, not in six hours.
    if (!more) checked[series] = response.ok ? nowMs : nowMs - 6 * HOUR + 30 * MINUTE;
  }

  /** Formula E session times from the organisers, one page per tick at most. */
  async runFormulaE(nowMs) {
    const meta = this.meta(nowMs);
    if (nowMs - (meta.hosts.formulae || 0) < HOST_GAP) return;
    const state = this.get('fiae', { at: 0, slugs: [], pages: {}, zones: {}, error: null });

    if (nowMs - state.at >= DAY || (!state.rounds && nowMs - state.at >= HOUR)) {
      const response = await this.fetchJson(FE_CALENDAR, true);
      if (!response) return;
      meta.hosts.formulae = nowMs;
      const slugs = response.ok ? parseEventLinks(response.data) : [];
      state.error = slugs.length ? null : `calendar: ${response.error || 'no event links found'}`;
      if (slugs.length) {
        state.slugs = slugs;
        // Added to what is known, in case a finished round leaves the page.
        state.rounds = { ...state.rounds, ...Object.fromEntries(parseRounds(response.data)) };
        this.fillFormulaE(state);
      }
      state.at = slugs.length ? nowMs : nowMs - DAY + HOUR;
      return;
    }

    const slug = nextPage(state.slugs, state.pages, nowMs);
    if (!slug) return;
    const response = await this.fetchJson(pageUrl(slug), true);
    if (!response) return;
    meta.hosts.formulae = nowMs;
    const page = response.ok && parseSchedule(response.data);
    if (!page?.sessions?.length) { // `page` is false when the request failed
      state.pages[slug] = { at: nowMs, event: state.pages[slug]?.event || false, failed: !response.ok };
      return;
    }
    let zone = state.zones[slug];
    if (!zone) {
      const lookup = zoneLookup(slug, page.title);
      const found = await this.fetchJson(lookup.url);
      zone = found?.ok ? lookup.zone(found.data) : null;
      if (!zone) { // without a time zone the times cannot be trusted
        state.pages[slug] = { at: nowMs, event: true, failed: true };
        state.error = `no time zone for ${slug}`;
        return;
      }
      state.zones[slug] = zone;
    }
    state.pages[slug] = { at: nowMs, event: true };
    state.error = null;
    const next = feEvents(slug, page, zone);
    if (JSON.stringify(this.data.get(`src:fiae:${slug}`)?.events) !== JSON.stringify(next)) {
      this.data.set(`src:fiae:${slug}`, { health: 'formulaE', series: 'Formula E', events: next });
      this.events = null;
      this.fillFormulaE(state);
    }
  }

  /** Adds the calendar's races that the event pages leave out. */
  fillFormulaE(state) {
    const pages = [...this.data].filter(([key, value]) => key.startsWith('src:fiae:') && value).flatMap(([, value]) => value.events);
    this.data.set('src:fiaeRounds', { health: 'formulaE', series: 'Formula E', events: untimedRaces(state.rounds || {}, pages) });
    this.events = null;
  }

  /** Schedules and the rest: the most overdue job for each host, two minutes apart. */
  async runBackground(nowMs) {
    const meta = this.meta(nowMs);
    const year = new Date(nowMs).getUTCFullYear();
    const due = buildJobs(year, nowMs)
      .map((job, order) => {
        const last = meta.jobs[job.id] || 0;
        return { job, order, score: last ? (nowMs - last) / job.everyMs : Number.MAX_SAFE_INTEGER };
      })
      .filter(({ job, score }) => score >= 1 &&
        !(job.standings && job.season !== year && (this.get('f1', {})[job.standings]?.season || 0) >= year - 1))
      .sort((a, b) => b.score - a.score || a.order - b.order);

    for (const { job } of due) {
      const host = new URL(job.url).hostname;
      if (nowMs - (meta.hosts[host] || 0) < HOST_GAP) continue;
      if (nowMs - (this.urlAt.get(job.url) || 0) < HOST_GAP) continue;
      const response = await this.fetchJson(job.url);
      if (!response) return;
      meta.hosts[host] = nowMs;
      meta.jobs[job.id] = nowMs;
      if (job.url.includes('thesportsdb')) meta.lastSdbAt = nowMs;
      this.file(job, response, nowMs);
      if (response.status === 429) meta.jobs[job.id] = nowMs - job.everyMs + 10 * MINUTE;
      else if (!response.ok && job.everyMs > SLOWEST_RETRY) meta.jobs[job.id] = nowMs - job.everyMs + 30 * MINUTE;
    }
  }

  file(job, response, nowMs) {
    const meta = this.meta(nowMs);
    if (response.ok) {
      meta.lastSuccessAt = nowMs;
      if (job.standings) {
        const table = job.parse(response.data);
        const tables = this.get('f1', {});
        if (table && table.season >= (tables[job.standings]?.season || 0)) {
          // Keep the old timestamp when nothing moved, so nothing is rewritten.
          const old = tables[job.standings];
          const same = old && JSON.stringify(old.rows) === JSON.stringify(table.rows);
          tables[job.standings] = same ? old : { ...table, fetchedAt: nowMs };
        }
      } else {
        const events = job.parse(response.data);
        if (events.length) { // an empty reply keeps what we already had
          const old = this.data.get(`src:${job.id}`)?.events;
          let next = events;
          if (job.merge) {
            const byId = new Map((old || []).map((e) => [e.id, e]));
            for (const e of events) byId.set(e.id, e);
            next = [...byId.values()].filter((e) => startOf(e) > nowMs - 400 * DAY);
          }
          if (JSON.stringify(old) !== JSON.stringify(next)) {
            this.data.set(`src:${job.id}`, { health: job.health, series: job.series, events: next });
            this.events = null;
          }
        }
      }
    } else if (job.optional) return;

    const previous = meta.health[job.health];
    meta.health[job.health] = {
      ok: response.ok,
      status: response.ok ? 200 : response.status,
      error: response.ok ? null : response.error,
      lastUpstreamCallAt: new Date(nowMs).toISOString(),
      lastSuccessAt: response.ok ? new Date(nowMs).toISOString() : previous?.lastSuccessAt || null
    };
  }

  /** Each news site every 30 minutes, one site per run. */
  async runNews(nowMs) {
    const checked = this.get('newsChecked', {});
    const feed = FEEDS.find((f) => nowMs - (checked[f.id]?.at || 0) >= NEWS_EVERY);
    if (!feed) return;
    const response = await this.fetchJson(feed.url, true);
    if (!response) return;
    const isFeed = response.ok && response.data.includes('<item');
    checked[feed.id] = { at: nowMs, error: isFeed ? null : response.error || 'not a news feed' };
    if (isFeed) {
      const key = `news:${feed.id}`;
      this.data.set(key, mergeNews(this.data.get(key), parseNews(response.data, feed, nowMs), nowMs));
    }
    const failing = FEEDS.filter((f) => checked[f.id]?.error);
    const { health } = this.meta(nowMs);
    const now = new Date(nowMs).toISOString();
    health.news = {
      ok: !failing.length,
      status: failing.length ? Number(/\d{3}/.exec(checked[failing[0].id].error)?.[0]) || 502 : 200,
      error: failing.map((f) => `${f.name}: ${checked[f.id].error}`).join('; ') || null,
      lastUpstreamCallAt: now,
      lastSuccessAt: isFeed ? now : health.news?.lastSuccessAt || null
    };
  }

  /** Official highlights: one channel or one linked video per run, only while a session still lacks its video. */
  async runHighlights(events, nowMs) {
    const meta = this.meta(nowMs);
    if (nowMs - (meta.hosts.youtube || 0) < HOST_GAP) return;
    const videos = this.get('videos', {});
    const read = this.get('channelsRead', {});
    const waiting = events.filter((e) => CHANNELS[e.series] && TIMED.has(e.sessionType) && startOf(e) < nowMs && !videos[eventKey(e)]?.id);
    const due = [...new Set(waiting.filter((e) => nowMs < endOf(e) + LOOK_FOR && (e.series === 'WRC' || nowMs > endOf(e))).map((e) => e.series))]
      .filter((s) => nowMs - (read[s] || 0) >= CHANNEL_EVERY).sort((a, b) => (read[a] || 0) - (read[b] || 0))[0];
    // Between races one channel is still read each day (hourly while failing), so the status shows whether YouTube answers.
    const last = meta.health.highlights;
    const quiet = nowMs - (Date.parse(last?.lastUpstreamCallAt) || 0) >= (last?.ok ? DAY : HOUR);
    const series = due || (quiet && Object.keys(CHANNELS).sort((a, b) => (read[a] || 0) - (read[b] || 0))[0]);

    if (series) {
      const response = await this.fetchJson(channelUrl(series), true);
      if (!response) return;
      meta.hosts.youtube = nowMs;
      const isFeed = response.ok && response.data.includes('<feed');
      read[series] = isFeed ? nowMs : nowMs - CHANNEL_EVERY + 6 * MINUTE; // YouTube often fails once, then answers
      const now = new Date(nowMs).toISOString();
      meta.health.highlights = {
        ok: isFeed, status: isFeed ? 200 : response.ok ? 502 : response.status, error: isFeed ? null : `${series}: ${response.error || 'not a video feed'}`,
        lastUpstreamCallAt: now, lastSuccessAt: isFeed ? now : meta.health.highlights?.lastSuccessAt || null
      };
      if (!isFeed) return;
      const list = parseVideos(response.data);
      const taken = new Set(Object.values(videos).map((v) => v.id));
      for (const ev of waiting.filter((e) => e.series === series)) {
        const video = findVideo(ev, list.filter((v) => !taken.has(v.id)));
        if (!video) continue;
        taken.add(video.id);
        videos[eventKey(ev)] = { id: video.id, inApp: playsInApp(series), at: startOf(ev) };
      }
      return;
    }

    // Older sessions: TheSportsDB sometimes links a video. YouTube says whether it is the right kind.
    const linked = waiting.reverse().find((e) => linkedVideo(e.highlightUrl) && !videos[eventKey(e)]);
    if (!linked) return;
    const id = linkedVideo(linked.highlightUrl);
    const response = await this.fetchJson('https://www.youtube.com/oembed?format=json&url=' + encodeURIComponent('https://www.youtube.com/watch?v=' + id));
    if (!response) return;
    meta.hosts.youtube = nowMs;
    if (!response.ok && (response.status === 429 || response.status >= 500)) return; // asked again later
    const right = response.ok && kindOf(response.data.title, linked.series) === linked.sessionType;
    videos[eventKey(linked)] = { id: right ? id : null, inApp: playsInApp(linked.series), at: startOf(linked) };
  }

  /** F1 races, for the "worth watching" rating: how often the lead changed and cars passed. One race per 10 minutes. */
  async runRatings(events, nowMs) {
    const meta = this.meta(nowMs);
    if (nowMs - (meta.hosts.ratings || 0) < 10 * MINUTE) return;
    const tasks = this.get('tasks', {});
    const race = events.filter((e) => {
      const key = eventKey(e);
      const found = this.data.get(`x:${key}`);
      return e.series === 'F1' && e.sessionType === 'race' && endOf(e) + 2 * HOUR < nowMs && (e.fullResults || found?.final) &&
        found?.extras?.passes === undefined && nowMs - (tasks[`rate:${key}`]?.at || 0) > DAY;
    }).pop();
    if (!race) return;
    const key = eventKey(race);
    meta.hosts.ratings = nowMs;
    tasks[`rate:${key}`] = { at: nowMs, fails: 0 };
    const list = await this.fetchJson(`${OPENF1}/sessions?year=${new Date(race.startIso).getUTCFullYear()}&session_name=Race`);
    if (!list?.ok || !Array.isArray(list.data)) return;
    const session = list.data.find((s) => Math.abs(Date.parse(s.date_start) - startOf(race)) < DAY);
    let numbers = { passes: null };
    if (session) {
      const passes = await this.fetchJson(`${OPENF1}/overtakes?session_key=${session.session_key}`);
      const first = await this.fetchJson(`${OPENF1}/position?session_key=${session.session_key}&position=1`);
      if (!passes?.ok || !first?.ok || !Array.isArray(passes.data) || !Array.isArray(first.data)) return;
      numbers = raceNumbers(passes.data, first.data, Date.parse(session.date_start));
    }
    const old = this.data.get(`x:${key}`);
    this.data.set(`x:${key}`, { at: startOf(race), ...old, extras: { ...old?.extras, ...numbers } });
  }

  /** Apple TV's page for each F1 session. One page per 4 minutes: the list daily, a Grand Prix once, and again around its weekend. */
  async runReplays(events, nowMs) {
    const meta = this.meta(nowMs);
    if (nowMs - (meta.hosts.appleTv || 0) < 4 * MINUTE) return;
    const known = this.get('grandsPrix', { listAt: 0, pages: {} });
    const isNear = (p) => nowMs > p.from - 2 * DAY && nowMs < p.to + 3 * DAY;
    const listDue = nowMs - known.listAt >= DAY;
    const page = listDue ? null : Object.values(known.pages).find((p) => !p.at || (nowMs - p.at >= 6 * HOUR && (p.from ? isNear(p) : nowMs - p.at >= DAY)));
    if (!listDue && !page) return;
    const response = await this.fetchJson(page ? page.url : GRANDS_PRIX, true);
    if (!response) return;
    meta.hosts.appleTv = nowMs;

    let ok = false;
    if (page) {
      const weekend = response.ok && parseWeekend(response.data);
      page.at = nowMs;
      if (weekend) {
        ok = true;
        Object.assign(page, { from: weekend.from, to: weekend.to });
        const replays = this.get('replays', {});
        for (const { event, url } of matchWeekend(weekend, events)) replays[eventKey(event)] = { url, at: startOf(event) };
      }
    } else {
      const list = response.ok ? parseGrandsPrix(response.data) : [];
      ok = list.length > 0;
      known.listAt = ok ? nowMs : nowMs - DAY + HOUR;
      if (ok) known.pages = Object.fromEntries(list.map((p) => [p.id, { ...known.pages[p.id], ...p }]));
    }
    const now = new Date(nowMs).toISOString();
    meta.health.appleTv = {
      ok, status: ok ? 200 : response.ok ? 502 : response.status, error: ok ? null : response.error || 'no F1 sessions on the page',
      lastUpstreamCallAt: now, lastSuccessAt: ok ? now : meta.health.appleTv?.lastSuccessAt || null
    };
  }

  stories() {
    return FEEDS.flatMap((f) => this.data.get(`news:${f.id}`) || []).sort((a, b) => b.published - a.published);
  }

  /* ------------------------------------------------------- Notifications */

  async vapid() {
    let keys = this.data.get('vapid');
    if (!keys) {
      keys = await createVapidKeys();
      this.data.set('vapid', keys);
      await this.storage.put('vapid', keys);
      this.written.set('vapid', JSON.stringify(keys));
    }
    return keys;
  }

  async runNotifications(nowMs) {
    const subs = this.get('subs', {});
    const starts = this.get('starts', {});
    if (!Object.keys(subs).length) {
      // Nobody to tell, and by the next sign-up what is remembered would be old.
      for (const id of Object.keys(starts)) delete starts[id];
      return;
    }
    const events = this.fullEvents();
    const changes = this.get('changes', []).filter((c) => nowMs - c.at < 2 * HOUR);
    changes.push(...timeChanges(events, starts, nowMs));
    this.data.set('changes', changes);

    const sent = this.get('sent', {});
    const held = this.get('held', {});
    const due = [...notificationsDue(events, nowMs), ...changeNotes(changes, nowMs)];
    const stories = this.stories();
    const standings = this.standings();
    this.pushes = 0;
    for (const [endpoint, entry] of Object.entries(subs)) {
      const quiet = isQuiet(entry, nowMs);
      if (!quiet && held[entry.id]) {
        const result = await this.send(endpoint, digest(held[entry.id], entry, nowMs));
        if (result === 'done') delete held[entry.id];
        if (result === 'gone') continue;
      }
      for (const note of [...due, previewNote(events, entry, nowMs), storyNote(stories, entry, standings, sent, nowMs)]) {
        if (!note || !wants(entry, note)) continue;
        const id = `${note.id}|${entry.id}`;
        if (sent[id]) continue;
        const told = () => {
          sent[id] = nowMs;
          if (note.kind !== 'story') return;
          entry.storyAt = nowMs;
          for (const story of note.stories) sent[`story|${story}|${entry.id}`] = nowMs;
        };
        if (quiet) {
          (held[entry.id] = held[entry.id] || []).push(...note.items.map((item) => ({ ...item, kind: note.kind })));
          told();
          continue;
        }
        const result = await this.send(endpoint, note.message(entry));
        if (result === 'done') told();
        if (result === 'gone') break;
      }
    }
    const ids = new Set(Object.values(subs).map((entry) => entry.id));
    for (const id of Object.keys(held)) if (!ids.has(id)) delete held[id];
  }

  /** 'done' (sent, or refused for good), 'gone' (that phone no longer exists) or 'later'. */
  async send(endpoint, message) {
    if (this.pushes >= PER_TICK_PUSHES) return 'later';
    this.pushes++;
    const subs = this.get('subs', {});
    try {
      const { status } = await sendPush(subs[endpoint].subscription, message, await this.vapid(), this.contact());
      if (status === 404 || status === 410) {
        delete subs[endpoint];
        return 'gone';
      }
      return status < 300 || (status >= 400 && status < 429) ? 'done' : 'later';
    } catch (err) {
      console.log('push failed', String(err));
      return 'later';
    }
  }

  contact() {
    return this.env?.PUSH_CONTACT || 'https://apex-sdb-relay.jmead0213.workers.dev';
  }

  prune(nowMs) {
    const drop = (object, age, stamp) => {
      for (const [k, v] of Object.entries(object)) if (nowMs - stamp(v) > age) delete object[k];
    };
    // Sign-ups from before check-ins were noted start counting now.
    for (const entry of Object.values(this.get('subs', {}))) entry.seenAt ??= Math.floor(nowMs / DAY) * DAY;
    drop(this.get('tasks', {}), 4 * DAY, (v) => v.at);
    drop(this.get('sent', {}), 7 * DAY, (v) => v);
    drop(this.get('weather', {}), DAY, (v) => v.updatedAt);
    drop(this.get('videos', {}), 800 * DAY, (v) => v.at);
    drop(this.get('replays', {}), 800 * DAY, (v) => v.at);
  }

  /* --------------------------------------------------------------- Feed */

  /** Shown in the app's debug log, so a quiet failure can be seen. */
  problems() {
    const list = Object.entries(this.get('standingsErrors', {})).map(([k, v]) => `${k} standings: ${v}`);
    const fe = this.get('fiae', null);
    if (fe?.error) list.push(`Formula E site: ${fe.error}`);
    return list.join('; ') || null;
  }

  standings() {
    const f1 = this.get('f1', {});
    const standings = {};
    for (const series of SERIES) {
      standings[series] = this.data.get(`table:${series}`) || { season: null, drivers: [], constructors: [] };
    }
    const newest = f1.drivers || f1.constructors;
    if (newest) {
      standings.F1 = {
        season: newest.season,
        round: newest.round,
        source: 'Jolpica',
        asOf: new Date(newest.fetchedAt).toISOString(),
        drivers: f1.drivers?.rows || [],
        constructors: f1.constructors?.season === newest.season ? f1.constructors.rows : []
      };
    }
    return standings;
  }

  feed() {
    const nowMs = Date.now();
    const meta = this.meta(nowMs);
    const events = this.fullEvents();
    const counts = {};
    for (const [key, value] of this.data) {
      if (key.startsWith('src:') && value) counts[value.health] = (counts[value.health] || 0) + value.events.length;
    }
    const f1 = this.get('f1', {});
    counts.jolpicaDrivers = f1.drivers?.rows.length || 0;
    counts.jolpicaConstructors = f1.constructors?.rows.length || 0;
    counts.news = this.stories().length;
    counts.highlights = Object.values(this.get('videos', {})).filter((v) => v.id).length;
    const health = {};
    for (const [key, entry] of Object.entries(meta.health)) health[key] = { ...entry, count: counts[key] || 0 };

    const standings = this.standings();
    return {
      schema: SCHEMA,
      generatedAt: meta.lastSuccessAt ? new Date(meta.lastSuccessAt).toISOString() : null,
      season: new Date(nowMs).getUTCFullYear(),
      lastSportsDbCallAt: meta.lastSdbAt ? new Date(meta.lastSdbAt).toISOString() : null,
      events,
      standings,
      health,
      storage: 'durable',
      note: this.problems(),
      usageToday: { ...meta.day, callLimit: DAILY.calls, writeLimit: DAILY.writes }
    };
  }

  /* ------------------------------------------------------------- Requests */

  /** Makes sure the alarm chain is alive. */
  async wake() {
    const nowMs = Date.now();
    const alarm = await this.storage.getAlarm();
    if (alarm === null || alarm < nowMs - 5 * MINUTE) await this.setAlarm(nowMs + 1000);
  }

  async fetch(request) {
    const url = new URL(request.url);
    const json = (body, status = 200) => new Response(JSON.stringify(body), {
      status, headers: { 'Content-Type': 'application/json; charset=utf-8' }
    });
    await this.wake();

    if (url.pathname === '/wake') return json({ ok: true });
    if (url.pathname === '/health') {
      const meta = this.meta();
      return json({
        ok: true,
        service: 'apex-telemetry-worker',
        schema: SCHEMA,
        storage: 'durable',
        loopRunning: Date.now() - meta.lastTickAt < 5 * MINUTE,
        lastRunAt: meta.lastTickAt ? new Date(meta.lastTickAt).toISOString() : null,
        usageToday: { ...meta.day, callLimit: DAILY.calls, writeLimit: DAILY.writes },
        subscribers: Object.keys(this.get('subs', {})).length
      });
    }
    if (url.pathname === '/push/key') return json({ publicKey: (await this.vapid()).publicKey });
    if (url.pathname.startsWith('/push/') && request.method === 'POST') return this.push(url.pathname, request, json);
    if (url.pathname === '/news') return json({ stories: this.stories() });
    if (url.pathname === '/feed/all-series' || url.pathname === '/') return json(this.feed());
    return json({ ok: false, error: 'Not Found' }, 404);
  }

  async push(path, request, json) {
    let body;
    try {
      body = await request.json();
    } catch {
      return json({ ok: false, error: 'Bad request' }, 400);
    }
    const subscription = body?.subscription;
    const endpoint = subscription?.endpoint;
    if (!isPushEndpoint(endpoint) || !validPushKeys(subscription.keys)) {
      return json({ ok: false, error: 'Not a push subscription' }, 400);
    }
    const subs = this.get('subs', {});

    if (path === '/push/unsubscribe') {
      delete subs[endpoint];
    } else {
      const today = Math.floor(Date.now() / DAY) * DAY; // whole days, so opening the app often saves nothing extra
      if (!subs[endpoint] && Object.keys(subs).length >= MAX_SUBSCRIBERS) {
        // Full: the place of the phone unused the longest is given away, never one still in use.
        const [oldest, entry] = Object.entries(subs).sort((a, b) => (a[1].seenAt ?? today) - (b[1].seenAt ?? today))[0];
        if (today - (entry.seenAt ?? today) < UNUSED_AFTER) return json({ ok: false, error: 'Subscriber limit reached' }, 429);
        delete subs[oldest];
      }
      const old = subs[endpoint];
      subs[endpoint] = {
        id: old?.id || crypto.randomUUID(),
        subscription: { endpoint, keys: { p256dh: subscription.keys.p256dh, auth: subscription.keys.auth } },
        timeZone: validZone(body.timeZone),
        services: Array.isArray(body.services) ? body.services.slice(0, 12).map((s) => String(s).slice(0, 30)) : [],
        // An older copy of the app does not send these, which must not undo a choice.
        mutedSeries: chosen(body.mutedSeries, SERIES, old?.mutedSeries),
        mutedAlerts: chosen(body.mutedAlerts, ALERTS, old?.mutedAlerts),
        quiet: quietHours(body.quiet, old?.quiet),
        fans: fansFrom(body.fans, old?.fans),
        // Only stories from after someone was first followed are told about.
        fansAt: old?.fans?.length ? old.fansAt : Date.now(),
        storyAt: old?.storyAt || 0,
        seenAt: today,
        testedAt: old?.testedAt || 0
      };
      if (path === '/push/test') {
        if (Date.now() - subs[endpoint].testedAt < MINUTE) return json({ ok: false, error: 'Wait a minute' }, 429);
        subs[endpoint].testedAt = Date.now();
        const sent = await sendPush(subs[endpoint].subscription,
          { title: 'Apex Telemetry', body: 'Notifications are working.', tag: 'test' },
          await this.vapid(), this.contact());
        await this.flush();
        return json({ ok: sent.status < 300, ...sent });
      }
    }
    await this.flush();
    return json({ ok: true });
  }
}

/** The known names in a list the app sent, or what was saved before if it sent none. */
const chosen = (list, known, before) => (Array.isArray(list) ? known.filter((k) => list.includes(k)) : before || []);

/** Followed drivers and teams as "series|name", or what was saved before if the app sent none. */
const fansFrom = (list, before) => (Array.isArray(list)
  ? list.filter((f) => typeof f === 'string' && f.length <= 80 && SERIES.includes(f.split('|')[0]) && f.split('|')[1]).slice(0, MAX_FANS) : before || []);

/** From OpenF1: passes, changes of leader and different leaders, from lights out. */
export function raceNumbers(passes, first, start) {
  const rows = first.filter((r) => r.position === 1).sort((a, b) => Date.parse(a.date) - Date.parse(b.date));
  const pole = rows.filter((r) => Date.parse(r.date) < start).pop();
  const order = [...(pole ? [pole] : []), ...rows.filter((r) => Date.parse(r.date) >= start)].map((r) => r.driver_number);
  return {
    passes: passes.length,
    leadChanges: order.filter((n, i) => i > 0 && n !== order[i - 1]).length,
    leaders: new Set(order).size
  };
}

function validZone(zone) {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: zone });
    return zone || 'America/New_York';
  } catch {
    return 'America/New_York';
  }
}
