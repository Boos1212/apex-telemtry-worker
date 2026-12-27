/** Which notifications are due, and what each one says. Never contains a result. */
import { MINUTE, HOUR, venueKey } from './sources.js';

const WANTED = new Set(['race', 'quali', 'sprint', 'sq']);
/** The alerts a subscriber can switch off, one per message below. */
export const ALERTS = ['day', 'hour', 'start', 'results'];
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
