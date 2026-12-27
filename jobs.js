/** The background calendar: which feed to read, and how often. One job is one call. */
import {
  DAY, HOUR, MINUTE,
  parseJolpicaSchedule, parseEspn, parseNascar, parseSportsDb, parseStandings, parseMotoGp
} from './sources.js';
import { standingsUrl } from './standings.js';

export const SERIES = ['F1', 'IndyCar', 'NASCAR', 'MotoGP', 'WEC', 'IMSA', 'WRC', 'Formula E'];
export const SDB = 'https://www.thesportsdb.com/api/v1/json/123';
export const LEAGUES = {
  F1: ['4370', 'sdbF1Next', null],
  IndyCar: ['4373', 'sdbIndyNext', null],
  NASCAR: ['4393', 'sdbNascarNext', null],
  WRC: ['4409', 'sdbWrcNext', 'sdbWrcPast'],
  WEC: ['4413', 'sdbWecNext', 'sdbWecPast'],
  IMSA: ['4488', 'sdbImsaNext', 'sdbImsaPast'],
  MotoGP: ['4407', 'sdbMotoNext', 'sdbMotoPast'],
  'Formula E': ['4371', 'sdbFeNext', 'sdbFePast']
};
export const ESPN = { F1: ['espnF1', 'f1'], IndyCar: ['espnIndy', 'irl'], NASCAR: ['espnNascar', 'nascar-premier'] };
export const espnUrl = (series, dates = '') =>
  `https://site.api.espn.com/apis/site/v2/sports/racing/${ESPN[series][1]}/scoreboard?limit=100${dates}`;

const FAST = 30 * MINUTE;
const SLOW = 2 * HOUR;

export function buildJobs(year, nowMs) {
  const jobs = [];
  const add = (job) => jobs.push(job);
  const day = (ms) => new Date(ms).toISOString().slice(0, 10).replace(/-/g, '');

  const f1Schedule = (y, everyMs) => add({
    id: `jolpica:${y}`, health: 'jolpicaSchedule', series: 'F1', everyMs, optional: y !== year,
    url: `https://api.jolpi.ca/ergast/f1/${y}.json?limit=100`, parse: parseJolpicaSchedule
  });
  const table = (kind, health, key, nameOf, teamOf, y, everyMs) => add({
    id: y === year ? health : `${health}:previous`, health, series: 'F1', everyMs, standings: kind, season: y,
    url: `https://api.jolpi.ca/ergast/f1/${y}/${kind.slice(0, -1)}Standings.json`,
    parse: (d) => parseStandings(d, key, nameOf, teamOf)
  });
  const f1Tables = (y, everyMs) => {
    table('drivers', 'jolpicaDrivers', 'DriverStandings',
      (r) => [r.Driver?.givenName, r.Driver?.familyName].filter(Boolean).join(' '),
      (r) => r.Constructors?.[r.Constructors.length - 1]?.name || '', y, everyMs);
    table('constructors', 'jolpicaConstructors', 'ConstructorStandings',
      (r) => r.Constructor?.name || '', null, y, everyMs);
  };
  const espn = (series, slice, dates, everyMs) => add({
    id: `${ESPN[series][0]}:${slice}`, health: ESPN[series][0], series, everyMs, optional: slice === 'far',
    url: espnUrl(series, dates), parse: (d) => parseEspn(d, series)
  });
  const nascar = (y, everyMs) => add({
    id: `nascarSchedule:${y}`, health: 'nascarSchedule', series: 'NASCAR', everyMs, optional: y !== year,
    url: `https://cf.nascar.com/cacher/${y}/1/schedule-feed.json`, parse: parseNascar
  });
  const sdb = (id, health, series, url, merge, optional) => add({
    id, health, series, url, merge, optional, everyMs: SLOW, parse: (d) => parseSportsDb(d, series)
  });
  const season = (series, y, optional) => {
    const [league, key] = LEAGUES[series];
    if (jobs.some((j) => j.id === `${key}:${y}`)) return;
    // Formula E labels seasons "2026-2027".
    const s = series === 'Formula E' ? `${y - 1}-${y}` : String(y);
    sdb(`${key}:${y}`, key, series, `${SDB}/eventsseason.php?id=${league}&s=${s}`, false, optional);
  };

  // MotoGP's own site refuses Cloudflare. 2026 was already collected from SportsDB when this was added.
  for (const y of [year, year + 1]) {
    if (y > 2026) add({
      id: `motogpWiki:${y}`, health: 'motogpSchedule', series: 'MotoGP', everyMs: 12 * HOUR, optional: y > 2027 && y !== year,
      url: standingsUrl(`${y} MotoGP World Championship`), parse: (d) => parseMotoGp(d, y)
    });
  }

  f1Schedule(year, FAST);
  const near = `&dates=${day(nowMs - 180 * DAY)}-${day(nowMs + 180 * DAY)}`;
  for (const series of Object.keys(ESPN)) espn(series, 'near', near, FAST);
  nascar(year, FAST);
  f1Tables(year, FAST);

  if (new Date(nowMs).getUTCMonth() >= 10) season('Formula E', year + 1, false);
  for (const series of Object.keys(LEAGUES)) season(series, year, false);
  for (const [series, [league, nextKey, pastKey]] of Object.entries(LEAGUES)) {
    if (!pastKey) continue;
    sdb(`${nextKey}:upcoming`, nextKey, series, `${SDB}/eventsnextleague.php?id=${league}`, true);
    sdb(`${pastKey}:latest`, pastKey, series, `${SDB}/eventspastleague.php?id=${league}`, true);
  }
  f1Tables(year - 1, SLOW);
  f1Schedule(year - 1, SLOW);
  f1Schedule(year + 1, SLOW);
  const far = `&dates=${day(nowMs + 181 * DAY)}-${day(nowMs + 365 * DAY)}`;
  for (const series of Object.keys(ESPN)) {
    espn(series, 'latest', '', SLOW);
    espn(series, 'far', far, SLOW);
  }
  nascar(year + 1, SLOW);
  for (const series of Object.keys(LEAGUES)) season(series, year + 1, true);
  return jobs;
}
