/**
 * Formula E session times, read from the organisers' own pages. The calendar
 * page links to each event; an event page carries a schedule table in track
 * time. Nothing here is a typed-in list of rounds or times.
 */
import { coordsFor, sessionMeta, HOUR, DAY } from './sources.js';

export const FE_CALENDAR = 'https://www.fiaformulae.com/en/calendar';
export const pageUrl = (slug) => `https://www.fiaformulae.com/en/${slug}`;

export function parseEventLinks(html) {
  const found = html.matchAll(/(?:fiaformulae\.com|href=\\?")\/en\/([a-z0-9-]+)(?=\\?["'?#])/g);
  return [...new Set([...found].map((m) => m[1]))].filter((s) => s !== 'calendar').slice(0, 60);
}

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const plain = (s) => s.replace(/<[^>]*>/g, '').replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim();

/** Every "Round N, D Month YYYY" table on an event page, times still local. */
export function parseSchedule(html) {
  const sessions = [];
  const tables = html.matchAll(/<caption[^>]*>\s*Round\s+(\d+),\s*\d{1,2}\s+([A-Za-z]+)\s+(\d{4})\s*<\/caption>([\s\S]*?)<\/table>/g);
  for (const [, round, raceMonth, raceYear, body] of tables) {
    const raceAt = MONTHS.indexOf(raceMonth.slice(0, 3).toLowerCase());
    for (const row of body.split(/<tr\b[^>]*>/).slice(1)) {
      const cells = [...row.matchAll(/<t[hd]\b[^>]*>([\s\S]*?)<\/t[hd]>/g)].map((m) => plain(m[1]));
      const date = /(\d{1,2})\s+([A-Za-z]{3})/.exec(cells[1] || '');
      const time = /^(\d{1,2}):(\d{2})(?:\s*\D\s*(\d{1,2}):(\d{2}))?/.exec(cells[2] || '');
      if (!cells[0] || !date || !time || raceAt < 0) continue;
      const month = MONTHS.indexOf(date[2].toLowerCase());
      if (month < 0) continue;
      const length = time[3] ? (Number(time[3]) * 60 + Number(time[4])) - (Number(time[1]) * 60 + Number(time[2])) : 0;
      sessions.push({
        round, name: cells[0],
        // A December session ahead of a January race belongs to the year before.
        year: Number(raceYear) - (month === 11 && raceAt === 0 ? 1 : 0),
        month, day: Number(date[1]), hour: Number(time[1]), minute: Number(time[2]),
        minutes: length > 0 ? length : null
      });
    }
  }
  const title = plain(/<title[^>]*>([\s\S]*?)<\/title>/.exec(html)?.[1] || '')
    .split(' - ')[0].replace(/\b20\d\d\b/g, '').trim();
  return { title, sessions };
}

/** Track time in an IANA zone, as UTC milliseconds. */
export function zonedToUtc({ year, month, day, hour, minute }, zone) {
  const wall = Date.UTC(year, month, day, hour, minute);
  const format = new Intl.DateTimeFormat('en-US', {
    timeZone: zone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric'
  });
  const offset = (ms) => {
    const p = Object.fromEntries(format.formatToParts(ms).map((x) => [x.type, Number(x.value)]));
    return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute) - ms;
  };
  return wall - offset(wall - offset(wall));
}

/** Every round on the calendar page: { round, place, date }. The event pages leave some races out. */
export function parseRounds(html) {
  const rounds = new Map();
  for (const [, place, round, day, name, year] of html.matchAll(/<h3[^>]*>([^<]+)<\/h3>(?:(?!<h3)[\s\S])*?>\s*R(\d{1,2})\s*[^\w<]{1,8}\s*(\d{1,2})\s+([A-Za-z]+)\s+(\d{4})\s*</g)) {
    const month = MONTHS.indexOf(name.slice(0, 3).toLowerCase());
    if (month < 0) continue;
    const date = new Date(Date.UTC(Number(year), month, Number(day))).toISOString().slice(0, 10);
    const key = seasonRound(round, date);
    if (!rounds.has(key)) rounds.set(key, { round: String(Number(round)), place: plain(place), date });
  }
  return rounds;
}

/** Seasons start in December and are named for the next year. */
const seasonRound = (round, iso) => `${Number(iso.slice(0, 4)) + (Number(iso.slice(5, 7)) > 10 ? 1 : 0)}|${Number(round)}`;

/** Races on the calendar that no event page has a time for: the day is known, the time is not. */
export function untimedRaces(rounds, pageEvents) {
  const timed = new Set(pageEvents.filter((e) => e.sessionType === 'race').map((e) => seasonRound(e.roundNumber, e.startIso)));
  return Object.entries(rounds).filter(([key]) => !timed.has(key)).map(([key, r]) => {
    const startIso = `${r.date}T12:00:00.000Z`;
    const near = pageEvents.find((e) => Math.abs(Date.parse(e.startIso) - Date.parse(startIso)) < 3 * DAY);
    const title = near?.title || `${r.place} E Prix`; // the same name as the rest of its weekend
    return {
      id: `fiae-round-${key.replace('|', '-')}-race`,
      series: 'Formula E', season: Number(key.slice(0, 4)), title, rawTitle: title,
      session: 'Race', sessionLabel: 'Race', sessionType: 'race',
      circuit: '', venueName: '', city: '', country: '',
      roundNumber: r.round, durationMin: 60, statusOverride: null, resultSummary: null, timeTbc: true, startIso,
      highlightUrl: 'https://www.youtube.com/results?search_query=' +
        encodeURIComponent(`Formula E ${title} Race ${r.date.slice(0, 4)} highlights`)
    };
  });
}

const placeOf = (slug) => slug.replace(/20\d\d|e-?prix/g, ' ').replace(/-+/g, ' ').trim();
const flat = (s) => String(s).normalize('NFD').replace(/[^a-z]/gi, '').toLowerCase();

/** Where to ask for the time zone of an event: known venue position, else by name. */
export function zoneLookup(slug, title) {
  const coords = coordsFor({ title: `${title} ${placeOf(slug)}`, circuit: '' });
  if (coords) {
    return { url: `https://api.open-meteo.com/v1/forecast?latitude=${coords[0]}&longitude=${coords[1]}&timezone=auto&forecast_days=1&daily=sunrise`,
      zone: (d) => d?.timezone };
  }
  const name = placeOf(slug).split(' ').pop();
  return { url: `https://geocoding-api.open-meteo.com/v1/search?count=1&name=${encodeURIComponent(name)}`,
    zone: (d) => (d?.results?.[0] && flat(d.results[0].name) === flat(name) ? d.results[0].timezone : null) };
}

export function feEvents(slug, page, zone) {
  return page.sessions.map((s) => {
    const meta = sessionMeta(s.name, 'Formula E', page.title);
    const ms = zonedToUtc(s, zone);
    return {
      id: `fiae-${slug}-${s.round}-${meta.code}`,
      series: 'Formula E',
      season: new Date(ms).getUTCFullYear(),
      title: page.title,
      rawTitle: page.title,
      session: meta.label,
      sessionLabel: meta.label,
      sessionType: meta.code,
      circuit: '', venueName: '', city: '', country: '',
      roundNumber: s.round,
      durationMin: s.minutes || meta.minutes,
      statusOverride: null, resultSummary: null, timeTbc: false,
      startIso: new Date(ms).toISOString(),
      highlightUrl: 'https://www.youtube.com/results?search_query=' +
        encodeURIComponent(`Formula E ${page.title} ${meta.label} ${new Date(ms).getUTCFullYear()} highlights`)
    };
  });
}

/** Which page to read next: unread first, then the stalest one that is due. */
export function nextPage(slugs, pages, nowMs) {
  const due = slugs.filter((s) => {
    const p = pages[s];
    if (!p) return true;
    return nowMs - p.at >= (p.failed ? HOUR : p.event ? 12 * HOUR : 7 * DAY);
  });
  return due.sort((a, b) => (pages[a]?.at || 0) - (pages[b]?.at || 0))[0];
}
