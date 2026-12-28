/** Which notifications are due, and what each one says. Never contains a result. */
import { MINUTE, HOUR, DAY, venueKey } from './sources.js';

const WANTED = new Set(['race', 'quali', 'sprint', 'sq']);
/** The alerts a subscriber can switch off, one per message below. */
export const ALERTS = ['day', 'hour', 'start', 'results', 'moved', 'preview', 'story'];
const MAX_LINES = 6;
const SESSION_NAME = { quali: 'Qualifying', sprint: 'Sprint', sq: 'Sprint Qualifying' };

/** US services that carry a session live, among the ones the app lets you pick. */
export function servicesFor(ev) {
  const live = 'Hulu + Live TV'; // includes the ESPN, FOX, NBC, USA and TNT channels
  if (ev.series === 'F1') return ['Apple TV'];
  if (ev.series === 'Formula E') return ['Disney+', 'ESPN', live];
  if (ev.series === 'MotoGP') return ['ESPN', live];
  if (ev.series === 'IMSA') return ['Peacock'];
  if (ev.series === 'WEC') return ['HBO Max'];
  if (ev.series === 'WRC') return ['Rally.TV'];
  if (ev.series === 'IndyCar') return ['FOX', live];
  // NASCAR differs race by race, so only the broadcaster in the feed counts.
  const b = String(ev.broadcaster || '');
  const names = [
    [/prime|amazon/i, 'Prime Video'], [/tnt|trutv|hbo|max/i, 'HBO Max'],
    [/\bnbc\b|usa|peacock/i, 'Peacock'], [/fox|fs1/i, 'FOX']
  ].filter(([pattern]) => pattern.test(b)).map(([, name]) => name);
  if (/fox|fs1|\bnbc\b|usa|tnt|trutv/i.test(b)) names.push(live);
  return names;
}

export function eventName(ev) {
  const extra = SESSION_NAME[ev.sessionType];
  return extra && !new RegExp(extra, 'i').test(ev.title) ? `${ev.title} ${extra}` : ev.title;
}

function clock(ms, timeZone) {
  return new Intl.DateTimeFormat('en-US', {
    timeZone, weekday: 'short', hour: 'numeric', minute: '2-digit', timeZoneName: 'short'
  }).format(ms);
}

/** False when this subscriber switched off the series or this kind of alert. */
export function wants(entry, note) {
  return !entry.mutedSeries?.includes(note.series) && !entry.mutedAlerts?.includes(note.kind);
}

export function notificationsDue(events, nowMs) {
  const due = [];
  for (const ev of events) {
    if (!WANTED.has(ev.sessionType) || ev.timeTbc) continue;
    const start = Date.parse(ev.startIso);
    const end = start + (ev.durationMin || 120) * MINUTE;
    const wait = start - nowMs;
    const name = `${ev.series} ${eventName(ev)}`;
    const add = (kind, text) => due.push({
      id: `${ev.series}|${ev.sessionType}|${ev.startIso.slice(0, 10)}|${venueKey(ev)}|${kind}`,
      series: ev.series,
      kind,
      items: [{ key: ev.id, name, startIso: ev.startIso }],
      message: (entry) => ({
        title: kind === 'results' ? 'Results are in' : ev.series,
        body: text(entry),
        tag: `${ev.id}-${kind}`,
        url: `./?session=${encodeURIComponent(ev.id)}`
      })
    });

    if (wait > 22 * HOUR && wait <= 24 * HOUR) {
      add('day', (e) => `${name} is starting in ${Math.round(wait / HOUR)} hours at ${clock(start, e.timeZone)}`);
    } else if (wait > 45 * MINUTE && wait <= HOUR) {
      add('hour', (e) => {
        const on = servicesFor(ev).filter((s) => e.services.includes(s));
        const minutes = Math.round(wait / MINUTE);
        const left = minutes >= 59 ? '1 hour' : `${minutes} minutes`;
        return on.length ? `${name} starts in ${left}. Watch on ${on.join(' or ')}` : `${name} is starting soon (in ${left})`;
      });
    } else if (wait <= 0 && wait > -10 * MINUTE) {
      add('start', () => `${name} is starting now`);
    }
    if (ev.resultsFinal && nowMs > end - HOUR && nowMs - end < 12 * HOUR) {
      add('results', () => `${name}: results have arrived`);
    }
  }
  return due;
}

/* ------------------------------------------------- Start times that change */

const SOON = 14 * DAY; // changes further away than this are taken in silently
const SETTLE = 10 * MINUTE; // a source that flips back at once is not a change

/** The same session after a source gives it another date. Formula E records change id once timed. */
const trackId = (ev) => (ev.series === 'Formula E' && ev.roundNumber
  ? `FE|${ev.sessionType}|${ev.season}|${ev.roundNumber}` : ev.id);

/**
 * Compares every coming session with the start remembered in `known`, updates
 * `known`, and returns what subscribers should hear about, grouped by series.
 */
export function timeChanges(events, known, nowMs) {
  const bySeries = {};
  for (const ev of events) {
    if (!WANTED.has(ev.sessionType)) continue;
    const start = Date.parse(ev.startIso);
    const now = ev.timeTbc ? ev.startIso.slice(0, 10) : ev.startIso; // a bare date means: time unknown
    const id = trackId(ev);
    const was = known[id];
    if (!was) {
      if (start > nowMs && start < nowMs + 30 * DAY) known[id] = { start: now };
      continue;
    }
    const before = Date.parse(was.start);
    const wasTimed = was.start.length > 10;
    const lostTime = ev.timeTbc && wasTimed && Math.abs(start - before) < 30 * HOUR;
    if (was.start === now || lostTime) {
      delete was.next;
      delete was.since;
      continue;
    }
    if (was.next !== now) {
      was.next = now;
      was.since = nowMs;
      continue;
    }
    if (nowMs - was.since < SETTLE) continue;
    known[id] = { start: now };
    if (start <= nowMs || Math.min(before, start) > nowMs + SOON) continue;
    if (wasTimed && !ev.timeTbc && Math.abs(start - before) < 10 * MINUTE) continue;
    (bySeries[ev.series] = bySeries[ev.series] || []).push({
      key: ev.id, name: `${ev.series} ${eventName(ev)}`, startIso: ev.startIso, timeTbc: Boolean(ev.timeTbc),
      announced: !wasTimed && !ev.timeTbc && Math.abs(start - before) < 36 * HOUR
    });
  }
  for (const [id, entry] of Object.entries(known)) if (Date.parse(entry.start) < nowMs - DAY) delete known[id];
  return Object.entries(bySeries).map(([series, items]) => ({ id: `moved|${series}|${nowMs}`, at: nowMs, series, items }));
}

/** "Sat, 3:00 PM EST", with the date when that is not obvious. */
function when(item, timeZone, nowMs) {
  const ms = Date.parse(item.startIso);
  const day = (zone) => new Intl.DateTimeFormat('en-US', { timeZone: zone, weekday: 'short', month: 'short', day: 'numeric' }).format(ms);
  if (item.timeTbc) return `${day('UTC')}, time not announced`;
  if (ms - nowMs < 6 * DAY) return clock(ms, timeZone);
  return `${day(timeZone)}, ${new Intl.DateTimeFormat('en-US', { timeZone, hour: 'numeric', minute: '2-digit', timeZoneName: 'short' }).format(ms)}`;
}

const shorten = (lines) => (lines.length > MAX_LINES
  ? [...lines.slice(0, MAX_LINES - 1), `and ${lines.length - MAX_LINES + 1} more`] : lines).join('\n');
const linkTo = (keys) => (new Set(keys).size === 1 ? `./?session=${encodeURIComponent(keys[0])}` : './');

export function changeNotes(changes, nowMs) {
  return changes.map((change) => ({
    id: change.id,
    series: change.series,
    kind: 'moved',
    items: change.items.map((item) => ({ ...item, moved: true })),
    message: (entry) => ({
      title: change.items.every((i) => i.announced) ? 'Start time announced' : 'Start time changed',
      body: shorten(change.items.map((i) => `${i.name} ${i.announced ? 'starts' : 'moved to'} ${when(i, entry.timeZone, nowMs)}`)),
      tag: change.id,
      url: linkTo(change.items.map((i) => i.key))
    })
  }));
}

/* ------------------------------------------ Quiet hours and the preview */

function local(ms, timeZone) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone, hourCycle: 'h23', weekday: 'short', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit'
  }).formatToParts(ms).map((x) => [x.type, x.value]));
  return { weekday: p.weekday, date: `${p.year}-${p.month}-${p.day}`, hour: Number(p.hour) };
}

/** Whole hours in the subscriber's own time zone, for example from 22 to 7. */
export function isQuiet(entry, nowMs) {
  const q = entry.quiet;
  if (!q || q.from === q.to) return false;
  const { hour } = local(nowMs, entry.timeZone);
  return q.from < q.to ? hour >= q.from && hour < q.to : hour >= q.from || hour < q.to;
}

/** The hours the app sent, null for off, or what was saved when an older app sent nothing. */
export function quietHours(value, before) {
  if (value === undefined) return before || null;
  const hour = (h) => Number.isInteger(h) && h >= 0 && h <= 23;
  return hour(value?.from) && hour(value?.to) && value.from !== value.to ? { from: value.from, to: value.to } : null;
}

/** On Thursday morning: this weekend's races in the series this subscriber follows. */
export function previewNote(events, entry, nowMs) {
  const at = local(nowMs, entry.timeZone);
  if (at.weekday !== 'Thu' || at.hour < 9 || at.hour >= 12) return null;
  const until = nowMs + (4 * 24 - at.hour) * HOUR; // the end of Sunday
  const races = events.filter((ev) => ev.sessionType === 'race' && !entry.mutedSeries?.includes(ev.series) &&
    Date.parse(ev.startIso) > nowMs && Date.parse(ev.startIso) < until);
  if (!races.length) return null;
  const text = shorten(races.map((ev) => {
    const ms = Date.parse(ev.startIso);
    const time = ev.timeTbc
      ? `${new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', weekday: 'short' }).format(ms)}, time not announced`
      : new Intl.DateTimeFormat('en-US', { timeZone: entry.timeZone, weekday: 'short', hour: 'numeric', minute: '2-digit' }).format(ms);
    const on = servicesFor(ev).filter((s) => entry.services.includes(s));
    return `${ev.series} ${eventName(ev)}: ${time}${on.length ? ` (${on.join(' or ')})` : ''}`;
  }));
  return {
    id: `preview|${at.date}`,
    kind: 'preview',
    items: [{ key: 'preview', text }],
    message: () => ({ title: `This weekend: ${races.length} ${races.length === 1 ? 'race' : 'races'}`, body: text, tag: `preview-${at.date}`, url: './' })
  };
}

/** One message for everything held back during quiet hours, one line per session. */
export function digest(held, entry, nowMs) {
  const sessions = new Map();
  for (const item of held) {
    const before = sessions.get(item.key);
    sessions.set(item.key, { ...before, ...item, results: before?.results || item.kind === 'results', moved: before?.moved || item.moved });
  }
  const lines = [...sessions.values()].flatMap((s) => {
    if (s.text) return s.text.split('\n');
    const started = !s.timeTbc && Date.parse(s.startIso) <= nowMs;
    if (s.results) return `${s.name}: results have arrived`;
    if (started) return `${s.name} started at ${clock(Date.parse(s.startIso), entry.timeZone)}`;
    return `${s.name} ${s.moved && !s.announced ? 'moved to' : 'starts'} ${when(s, entry.timeZone, nowMs)}`;
  });
  const all = [...sessions.values()];
  const url = all.length === 1 && all[0].text ? all[0].url || './' : all.every((s) => s.url) ? './?tab=NEWS'
    : all.some((s) => s.text) ? './' : linkTo([...sessions.keys()]);
  return { title: 'During your quiet hours', body: shorten(lines), tag: 'quiet', url };
}
