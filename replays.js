/**
 * Apple TV's own page for each F1 session, so the app can open that session directly.
 * One public list names the Grand Prix pages; each of those names its sessions and their start times.
 */
import { HOUR, DAY } from './sources.js';

export const GRANDS_PRIX = 'https://tv.apple.com/us/collection/view-all-grand-prix-events/uts.col.F1RuntimeGrandPrix';
const TYPES = { race: 'race', qualifying: 'quali', sprint: 'sprint', sprintqualifying: 'sq', practice1: 'fp1', practice2: 'fp2', practice3: 'fp3' };

/** [{ id, url }] for each Grand Prix. */
export function parseGrandsPrix(html) {
  const found = new Map();
  for (const [url, id] of html.matchAll(/https:\/\/tv\.apple\.com\/us\/grand-prix\/[a-z0-9-]+\/(umc\.csl\.\w+)/g)) found.set(id, { id, url });
  return [...found.values()];
}

/** { from, to, links: { race: url, quali: url, ... } }, or null when the page has no dated sessions. */
export function parseWeekend(html) {
  const starts = [...html.matchAll(/"isoDatetime":"([^"]+)"/g)].map((m) => Date.parse(m[1])).filter(Boolean);
  const links = {};
  // Whole sessions only: "-race-in-30" and "-race-kids" are other programmes.
  for (const [url, kind] of html.matchAll(/https:\/\/tv\.apple\.com\/us\/sporting-event\/[a-z-]+-(race|qualifying|sprint|sprintqualifying|practice[123])\/umc\.cse\.\w+/g)) links[TYPES[kind]] ??= url;
  const from = Math.min(...starts), to = Math.max(...starts);
  return starts.length && Object.keys(links).length && to - from < 5 * DAY ? { from, to, links } : null;
}

/** The sessions of that weekend, by date, so next year's race never gets this year's page. */
export const matchWeekend = (weekend, events) => events.filter((e) => {
  const at = Date.parse(e.startIso);
  return e.series === 'F1' && weekend.links[e.sessionType] && at > weekend.from - 12 * HOUR && at < weekend.to + 12 * HOUR;
}).map((event) => ({ event, url: weekend.links[event.sessionType] }));
