/** Parsers for every upstream feed, and the merge of records that describe one session. */

export const MINUTE = 60 * 1000;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;

import { wikiGrids } from './standings.js';

/* ---------------------------------------------------------------- Helpers */

export function cleanTitle(raw) {
  const cleaned = String(raw || '')
    .replace(/^formula\s*1\s+/i, '')
    .replace(/\b(etihad\s*airways|qatar\s*airways|emirates|aramco|heineken\s*silver|heineken|rolex|pirelli|crypto\.com|aws|gulf\s*air|lenovo|msc\s*cruises|louis\s*vuitton|stc)\s+/gi, '')
    .replace(/\s*[-–·:]?\s*\b(free\s*practice\s*\d|practice\s*\d|fp\s?\d|sprint\s*(qualifying|shootout|race)|sprint|qualifying)\s*$/i, '')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned || String(raw || '').trim();
}

/** Length of a race whose name says how long it runs, e.g. "24 Hours of Le Mans". */
export function enduranceMinutes(title) {
  const match = /\b(\d{1,2})\s*(?:h\b|hours?\b|heures\b)/i.exec(title || '');
  return match ? Number(match[1]) * 60 : 0;
}

export function sessionMeta(label, series, title) {
  const s = String(label || '').toLowerCase();
  if (/practice\s*1\b|\bfp1\b/.test(s)) return { code: 'fp1', label: 'Practice 1', minutes: 60 };
  if (/practice\s*2\b|\bfp2\b/.test(s)) return { code: 'fp2', label: 'Practice 2', minutes: 60 };
  if (/practice\s*3\b|\bfp3\b/.test(s)) return { code: 'fp3', label: 'Practice 3', minutes: 60 };
  if (/practice|warm-?up|shakedown|\bprologue\b|\btest(ing)?\b|\broar before\b/.test(s)) return { code: 'practice', label: 'Practice', minutes: 60 };
  if (/sprint\s*(qualifying|shootout|qual)|^\s*(ss|sq)\s*$/.test(s)) return { code: 'sq', label: 'Sprint Qualifying', minutes: 45 };
  if (/\bsprint\b|^\s*sr\s*$/.test(s)) return { code: 'sprint', label: 'Sprint Race', minutes: 60 };
  if (/qualifying|\bquali?\b|\bpole\b|shootout|\bq[123]\b/.test(s)) return { code: 'quali', label: 'Qualifying', minutes: 60 };

  const defaults = { 'Formula E': 60, NASCAR: 185, WEC: 360, IMSA: 160, WRC: 4 * 24 * 60 };
  return {
    code: 'race',
    label: series === 'F1' ? 'Grand Prix' : (series === 'WRC' ? 'Rally' : 'Race'),
    minutes: enduranceMinutes(title) || defaults[series] || 120
  };
}

/** Parses a source timestamp, treating a missing zone as UTC. Returns ms or NaN. */
export function parseUtc(value) {
  const s = String(value || '').trim().replace(' ', 'T');
  if (!s) return NaN;
  const hasZone = /(Z|[+-]\d{2}:?\d{2})$/i.test(s);
  return Date.parse(hasZone || !s.includes('T') ? s : s + 'Z');
}

/** When a source gives a date but no time, midday UTC holds the date and the app shows "time TBC". */
function parseDateAndTime(date, time) {
  const t = String(time || '').trim();
  const known = Boolean(t) && !/^00:00(:00)?(Z|\+00:00)?$/.test(t);
  return { ms: parseUtc(date + 'T' + (known ? t : '12:00:00')), timeTbc: !known };
}

/** US series whose dates belong to the Eastern calendar day. */
const US_SERIES = new Set(['NASCAR', 'IndyCar']);
const easternClock = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/New_York', hourCycle: 'h23',
  year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit'
});

/** Date and time of day in US Eastern time, e.g. { date: '2027-02-28', time: '00:00' }. */
function eastern(ms) {
  const p = Object.fromEntries(easternClock.formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, time: `${p.hour}:${p.minute}` };
}

/** The day a US session is on. An unknown time sits at midday UTC, which is the same Eastern date. */
const easternDate = (ms) => eastern(ms).date;

/**
 * A YouTube search for one session's highlights: series, year, event and session,
 * e.g. "WEC 2026 6 Hours of Monza Race highlights". The session is left out when the title already says it.
 */
export function youtubeSearchUrl(series, title, label, ms) {
  const session = String(label || '').replace(/^round\s*\d+\s*[·:-]\s*/i, '').trim();
  const name = String(title || '').trim();
  const year = Number.isNaN(ms) ? '' : new Date(ms).getUTCFullYear();
  const words = [series, year, name, session && !name.toLowerCase().includes(session.toLowerCase()) ? session : '', 'highlights'];
  return 'https://www.youtube.com/results?search_query=' + encodeURIComponent(words.filter(Boolean).join(' ').replace(/\s+/g, ' '));
}

function makeEvent(fields) {
  const { ms, ...rest } = fields;
  return {
    session: rest.sessionLabel,
    startIso: new Date(ms).toISOString(),
    highlightUrl: youtubeSearchUrl(rest.series, rest.title, rest.sessionLabel, ms),
    ...rest
  };
}

/* ---------------------------------------------------------------- Parsers */

export function parseJolpicaSchedule(data) {
  const races = data?.MRData?.RaceTable?.Races || [];
  const sessions = [
    ['FirstPractice', 'fp1', 'Practice 1', 60],
    ['SecondPractice', 'fp2', 'Practice 2', 60],
    ['ThirdPractice', 'fp3', 'Practice 3', 60],
    ['SprintQualifying', 'sq', 'Sprint Qualifying', 45],
    ['SprintShootout', 'sq', 'Sprint Qualifying', 45],
    ['Sprint', 'sprint', 'Sprint Race', 60],
    ['Qualifying', 'quali', 'Qualifying', 60]
  ];
  const out = [];

  for (const race of races) {
    if (!race?.date) continue;
    const circuitName = race.Circuit?.circuitName || '';
    const place = race.Circuit?.Location || {};
    const base = {
      series: 'F1',
      season: race.season || null,
      title: cleanTitle(race.raceName),
      rawTitle: race.raceName,
      circuit: [circuitName, place.locality, place.country].filter(Boolean).join(', '),
      venueName: circuitName,
      circuitId: race.Circuit?.circuitId || null,
      coords: place.lat && place.long ? [Number(place.lat), Number(place.long)] : null,
      city: place.locality || '',
      country: place.country || '',
      roundNumber: race.round || null
    };
    const add = (date, time, code, label, minutes) => {
      const { ms, timeTbc } = parseDateAndTime(date, time);
      if (Number.isNaN(ms)) return;
      out.push(makeEvent({
        ...base,
        id: `jolpica-f1-${race.season}-${race.round}-${code}`,
        sessionLabel: `Round ${race.round} · ${label}`,
        sessionType: code,
        durationMin: minutes,
        timeTbc,
        ms
      }));
    };

    for (const [key, code, label, minutes] of sessions) {
      if (race[key]?.date) add(race[key].date, race[key].time, code, label, minutes);
    }
    add(race.date, race.time, 'race', 'Grand Prix', 120);
  }
  return out;
}

export function parseEspn(data, series) {
  const out = [];
  for (const [i, event] of (data?.events || []).entries()) {
    const rawTitle = event?.name || event?.shortName;
    if (!rawTitle) continue;
    const title = cleanTitle(rawTitle);
    const competitions = event.competitions?.length ? event.competitions : [{}];

    for (const [j, comp] of competitions.entries()) {
      let ms = parseUtc(comp.date || event.date);
      if (Number.isNaN(ms)) continue;

      const venue = comp.venue || event.circuit || {};
      const address = venue.address || {};
      const meta = sessionMeta(
        comp.type?.abbreviation || comp.type?.text || comp.description || '',
        series,
        title
      );
      const status = comp.status?.type || event.status?.type || {};
      const completed = Boolean(status.completed);
      const inProgress = status.state === 'in';

      // ESPN lists US races at midnight Eastern until a start time is announced, and still
      // calls that time valid. F1 is left alone: its sessions can really start then.
      let timeTbc = false;
      if (US_SERIES.has(series) && !completed && !inProgress) {
        const at = eastern(ms);
        if (at.time === '00:00') ({ ms, timeTbc } = parseDateAndTime(at.date, ''));
      }

      // Before a session starts, "competitors" is an entry list, not a result.
      let fullResults = null;
      if ((completed || inProgress) && comp.competitors?.length) {
        fullResults = comp.competitors
          .filter((c) => c?.athlete?.displayName || c?.team?.displayName)
          .sort((a, b) => (Number(a.order) || 999) - (Number(b.order) || 999))
          .map((c, k) => ({
            pos: Number(c.order) || k + 1,
            driver: c.athlete?.displayName || c.team?.displayName,
            team: c.team?.displayName || c.vehicle?.manufacturer || '',
            number: c.vehicle?.number || '',
            status: c.status?.type?.shortDetail || ''
          }));
        if (!fullResults.length) fullResults = null;
      }

      out.push(makeEvent({
        id: `espn-${series.toLowerCase()}-${event.id || i}-${comp.id || j}`,
        series,
        season: new Date(ms).getUTCFullYear(),
        title,
        rawTitle,
        sessionLabel: meta.label,
        sessionType: meta.code,
        circuit: [venue.fullName, address.city, address.country || address.state].filter(Boolean).join(', '),
        venueName: venue.fullName || '',
        city: address.city || '',
        country: address.country || '',
        durationMin: meta.minutes,
        broadcaster: (comp.broadcasts || []).flatMap((b) => b.names || []).join(', '),
        statusOverride: completed ? 'FINISHED' : (inProgress ? 'LIVE' : null),
        fullResults,
        resultSummary: fullResults
          ? fullResults.slice(0, 3).map((r) => `${r.pos}. ${r.driver}`).join(' • ')
          : null,
        timeTbc,
        ms
      }));
    }
  }
  return out;
}

export function parseNascar(data) {
  const list = Array.isArray(data) ? data : (data?.response || data?.races || []);
  const out = [];
  for (const [i, race] of list.entries()) {
    const ms = parseUtc(race?.start_time_utc || race?.race_date || race?.date_scheduled || race?.start_time || race?.date);
    const rawTitle = race?.race_name || race?.event_name || race?.name;
    if (Number.isNaN(ms) || !rawTitle) continue;
    const meta = sessionMeta(race.event_name || '', 'NASCAR', rawTitle);
    const circuit = race.track_name || race.track || '';
    out.push(makeEvent({
      id: `nascar-cup-${race.race_id || race.id || i}-${meta.code}`,
      series: 'NASCAR',
      season: new Date(ms).getUTCFullYear(),
      title: cleanTitle(race.race_name || rawTitle),
      rawTitle,
      sessionLabel: meta.label,
      sessionType: meta.code,
      circuit,
      venueName: circuit,
      nascarRaceId: race.race_id || null,
      broadcaster: race.television_broadcaster || '',
      durationMin: meta.minutes,
      ms
    }));
  }
  return out;
}

/**
 * TheSportsDB results are typed by hand, one finisher per line, in one of two shapes:
 *   1 /Driver /Team /time          or, under a "Pos | No | Team | Drivers | Gap" heading:   1 | 38 | Team | A / B | gap
 * A multi-class race (WEC, IMSA) gives one table per class, each under a heading such as "HYPERCAR".
 * A second table without a class heading is something else (a championship, another session), so it ends the read.
 */
const CLASS_NAME = /^(hypercar|lmh|lmdh|lmp ?[123]|lmgt ?3|lmgte ?(pro|am)?|gte ?(pro|am)?|gtp|gtd( ?pro)?|gt ?[34]( ?(pro|am))?|gtlm|p[12]|rally ?[1-5]|wrc ?[23]?|moto ?[23e]|overall)$/i;
const NOT_A_CLASS = /\b(results?|race|qualifying|practice|sprint|warm ?up|final|classification|retired|retirements|dnf|dns|dsq|notes?|source|round)\b/i;
const isClassHeading = (line) => {
  const text = line.replace(/[*_:#=-]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (text.length < 2 || text.length > 24) return null;
  if (CLASS_NAME.test(text)) return text;
  return /^[A-Z0-9 +]+$/.test(text) && /[A-Z]{2}/.test(text) && !/\d{3}/.test(text) && !NOT_A_CLASS.test(text) ? text : null;
};

/** [{ name, rows }] per class, the overall table first; null when no table could be read. */
export function parseResultClasses(text) {
  const classes = [];
  let rows = [];
  let columns = null;
  let heading = null; // the last class name seen above the table being read
  let name = null;
  const close = () => {
    if (rows.length >= 2 && rows[0].pos === 1) classes.push({ name, rows });
    rows = [];
  };
  for (const line of String(text || '').replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]*>/g, ' ').split(/\r?\n/)) {
    if (/championship|standings/i.test(line) && !/^\s*\d/.test(line) && !isClassHeading(line)) break;
    const title = isClassHeading(line);
    if (title) { heading = title; continue; }
    if (/^\s*pos\s*\|/i.test(line)) {
      if (rows.length) {
        if (!heading || heading === name) break;
        close();
      }
      columns = line.split('|').map((c) => c.trim().toLowerCase());
      continue;
    }
    const m = line.match(/^\s*P?(\d{1,3})[.)]?\s*([/|])\s*(.+)$/i);
    if (!m) continue;
    const pos = Number(m[1]);
    if (rows.length && pos <= rows[rows.length - 1].pos) {
      if (pos !== 1 || !heading || heading === name) break;
      close();
    }
    if (!rows.length) name = heading;
    const cells = m[3].split(m[2]).map((c) => c.replace(/\s+/g, ' ').trim());
    const cell = (re) => (columns ? cells[columns.findIndex((c) => re.test(c)) - 1] || '' : '');
    const row = m[2] === '/'
      ? { pos, driver: cells[0], team: cells[1] || '', number: '', status: cells[2] || '' }
      : { pos, driver: cell(/^drivers?$/).replace(/\s*\([A-Z]{2,3}\)/g, ''), team: cell(/^team$/), number: cell(/^(no|number)\.?$/), status: cell(/^(gap|time)$/) };
    if (row.driver) rows.push(row);
  }
  close();
  if (!classes.length) return null;
  // Names only matter when there is more than one class to choose from.
  if (classes.length === 1) classes[0].name = null;
  return classes;
}

/** The first table's finishers: the overall order, or the top class of a multi-class race. */
export function parseResultTable(text) {
  return parseResultClasses(text)?.[0].rows || null;
}

export function parseSportsDb(data, series) {
  const out = [];
  for (const item of data?.events || []) {
    if (!item?.idEvent || !item.strEvent) continue;
    let ms = parseUtc(item.strTimestamp);
    let timeTbc = false;
    if (Number.isNaN(ms) || /T00:00:00/.test(item.strTimestamp || '')) {
      ({ ms, timeTbc } = parseDateAndTime(item.dateEvent, item.strTime));
    }
    if (Number.isNaN(ms)) continue;

    const title = cleanTitle(item.strEvent);
    const meta = sessionMeta(item.strEvent, series, title);
    const classes = parseResultClasses(item.strResult);
    const fullResults = classes?.[0].rows || null;
    const result = fullResults
      ? fullResults.slice(0, 3).map((r) => `${r.pos}. ${r.driver}`).join(' • ')
      : item.strResult
      ? String(item.strResult).replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 320)
      : null;
    const round = Number(item.intRound) > 0 && Number(item.intRound) < 100 ? String(item.intRound) : null;
    const event = makeEvent({
      id: `sdb-${series.toLowerCase()}-${item.idEvent}`,
      series,
      season: new Date(ms).getUTCFullYear(),
      title,
      rawTitle: item.strEvent,
      sessionLabel: round ? `Round ${round} · ${meta.label}` : meta.label,
      sessionType: meta.code,
      circuit: [item.strVenue, item.strCity, item.strCountry].filter(Boolean).join(', '),
      venueName: item.strVenue || '',
      city: item.strCity || '',
      country: item.strCountry || '',
      roundNumber: round,
      durationMin: meta.minutes,
      statusOverride: result ? 'FINISHED' : null,
      fullResults,
      resultClasses: classes?.length > 1 ? classes : null,
      resultSummary: result,
      timeTbc,
      ms
    });
    out.push(event);
  }
  return out;
}

/**
 * The MotoGP season from Wikipedia's calendar table: every Grand Prix, by race day only.
 * Start times come from the other sources when they have them.
 */
export function parseMotoGp(data, year) {
  const html = data?.parse?.text;
  if (typeof html !== 'string') return [];
  for (const grid of wikiGrids(html)) {
    const at = grid.findIndex((row) => ['Round', 'Date', 'Grand Prix', 'Circuit'].every((name) => row.includes(name)));
    if (at < 0) continue;
    const [round, date, name, circuit] = ['Round', 'Date', 'Grand Prix', 'Circuit'].map((title) => grid[at].indexOf(title));
    return grid.slice(at + 1).flatMap((row) => {
      const day = /(\d{1,2}) ([A-Z][a-z]+)$/.exec(row[date] || '');
      const ms = day && Number(row[round]) ? Date.parse(`${day[1]} ${day[2]} ${year} 12:00 UTC`) : NaN;
      if (Number.isNaN(ms)) return [];
      const title = row[name].replace(/^.*(?=Grand Prix of )/, '');
      const [venueName, city = ''] = row[circuit].split(', ');
      return makeEvent({
        id: `motogp-${year}-${row[round]}-race`, series: 'MotoGP', season: year, title, rawTitle: row[name],
        sessionLabel: 'Race', sessionType: 'race', roundNumber: row[round],
        circuit: row[circuit], venueName, city, country: '', durationMin: 120,
        statusOverride: null, resultSummary: null, timeTbc: true, ms
      });
    });
  }
  return [];
}

/** Returns null when the response holds no standings yet (for example in January). */
export function parseStandings(data, key, nameOf, teamOf) {
  const table = data?.MRData?.StandingsTable;
  const list = table?.StandingsLists?.[0];
  if (!list?.[key]?.length) return null;
  return {
    season: Number(list.season || table.season),
    round: Number(list.round) || null,
    rows: list[key].map((row, i) => ({
      pos: Number(row.position) || i + 1,
      name: nameOf(row),
      ...(teamOf ? { team: teamOf(row) } : {}),
      points: Number(row.points) || 0,
      wins: Number(row.wins) || 0
    }))
  };
}

/* ------------------------------------------------------------ Deduplication */

// Order matters: more specific names come first ("Petit Le Mans" is not Le Mans).
/** @type {Array<[string, RegExp]>} */
const VENUES = [
  ['roadatlanta', /petit le mans|road atlanta/],
  ['homestead', /homestead/],
  ['abudhabi', /abu dhabi|yas marina/],
  ['bahrain', /bahrain|sakhir/],
  ['jeddah', /jeddah|saudi arabian/],
  ['melbourne', /melbourne|albert park|australian grand prix/],
  ['suzuka', /suzuka/],
  ['shanghai', /shanghai|chinese grand prix/],
  ['imola', /imola|emilia[- ]romagna/],
  ['monaco', /monaco|monte[- ]carlo grand prix/],
  ['montreal', /montr[eé]al|gilles[- ]villeneuve|canadian grand prix/],
  ['barcelona', /barcelona|catalunya/],
  ['spielberg', /spielberg|red bull ring|austrian grand prix/],
  ['silverstone', /silverstone|british grand prix/],
  ['spa', /\bspa\b|francorchamps|belgian grand prix/],
  ['hungaroring', /hungaroring|budapest|hungarian grand prix/],
  ['zandvoort', /zandvoort|dutch grand prix/],
  ['monza', /\bmonza\b|italian grand prix/],
  ['baku', /\bbaku\b|azerbaijan/],
  ['singapore', /marina bay|singapore/],
  ['austin', /\baustin\b|\bcota\b|circuit of the americas|united states grand prix/],
  ['mexicocity', /mexico city|hermanos rodr[ií]guez/],
  ['interlagos', /interlagos|s[aã]o paulo/],
  ['lasvegas', /las vegas/],
  ['lusail', /lusail|qatar/],
  ['miami', /miami/],
  ['madrid', /madrid|madring/],
  ['indianapolis', /indianapolis|indy 500/],
  ['daytona', /daytona/],
  ['lemans', /le mans|sarthe/],
  ['sebring', /sebring/],
  ['phoenix', /phoenix/],
  ['valencia', /valencia|ricardo tormo/],
  ['jeddah', /corniche/],
  ['atlanta', /atlanta motor|echopark speedway|cup series at atlanta/],
  ['talladega', /talladega/],
  ['bristol', /bristol/],
  ['martinsville', /martinsville/],
  ['richmond', /richmond/],
  ['dover', /dover/],
  ['kansas', /kansas speedway|kansas/],
  ['charlotte', /charlotte/],
  ['texas', /texas motor|cup series at texas/],
  ['michigan', /michigan/],
  ['pocono', /pocono/],
  ['nashville', /nashville/],
  ['gateway', /world wide technology|gateway/],
  ['darlington', /darlington/],
  ['newhampshire', /new hampshire|loudon/],
  ['iowa', /iowa speedway/],
  ['northwilkesboro', /wilkesboro/],
  ['sonoma', /sonoma/],
  ['watkinsglen', /watkins glen/],
  ['chicago', /chicago/],
  ['sandiego', /san diego|coronado/],
  ['stpete', /st\.? petersburg/],
  ['longbeach', /long beach/],
  ['barber', /barber/],
  ['detroit', /detroit/],
  ['roadamerica', /road america/],
  ['midohio', /mid-ohio/],
  ['portland', /portland/],
  ['milwaukee', /milwaukee/],
  ['lagunaseca', /laguna seca|monterey/],
  ['toronto', /toronto/],
  ['vir', /virginia international|\bvir\b/],
  ['mosport', /mosport|canadian tire/],
  ['fuji', /fuji/],
  ['portimao', /portim|algarve/],
  ['buriram', /buriram|chang international|thailand/],
  ['mandalika', /mandalika|indonesia/],
  ['phillipisland', /phillip island/],
  ['motegi', /motegi/],
  ['sepang', /sepang|malaysia/],
  ['jerez', /jerez/],
  ['mugello', /mugello/],
  ['assen', /assen|tt circuit/],
  ['sachsenring', /sachsenring/],
  ['brno', /brno/],
  ['aragon', /arag[oó]n/],
  ['misano', /misano/],
  ['balatonpark', /balaton/],
  ['goiania', /goi[aâ]nia|ayrton senna/],
  ['buenosaires', /buenos aires|juan g[aá]lvez/],
  ['adelaide', /adelaide/],
  ['brandshatch', /brands hatch/],
  ['termas', /termas/],
  ['saopauloe', /anhembi/],
  ['tokyo', /tokyo/],
  ['berlin', /berlin|tempelhof/],
  ['london', /london|excel/],
  ['sanya', /sanya/],
  ['montecarlorally', /rallye monte|rally monte/],
  ['rallysweden', /sweden|ume/],
  ['rallykenya', /safari|kenya|naivasha/],
  ['rallycroatia', /croatia/],
  ['rallycanarias', /canarias|islas canarias/],
  ['rallyportugal', /portugal/],
  ['rallygreece', /acropolis|greece/],
  ['rallyestonia', /estonia/],
  ['rallyfinland', /finland/],
  ['rallyparaguay', /paraguay/],
  ['rallychile', /chile/],
  ['rallyjapan', /rally japan/],
  ['rallysaudi', /rally saudi/]
];

const venueKeys = new Map(); // the same venue text recurs hundreds of times

export function venueKey(ev) {
  const text = [ev.title, ev.rawTitle, ev.circuit, ev.venueName, ev.city].join(' ').toLowerCase();
  if (!venueKeys.has(text)) {
    if (venueKeys.size > 3000) venueKeys.clear();
    venueKeys.set(text, findVenue(text, ev));
  }
  return venueKeys.get(text);
}

function findVenue(text, ev) {
  const hit = VENUES.find(([, pattern]) => pattern.test(text));
  if (hit) return hit[0];
  return String(ev.title || '').toLowerCase()
    .replace(/\b(grand prix|gp|race|rally|round \d+|the|of|at)\b/g, ' ')
    .replace(/[^a-z0-9]/g, '') || text;
}

/** Series that never run two races, or two sprints, on one day. */
const ONE_A_DAY = new Set(['MotoGP', 'Formula E']);
const PROVIDER_PRIORITY = { jolpica: 0, nascar: 1, espn: 2, fiae: 3, motogp: 3, sdb: 4 };
const providerOf = (ev) => String(ev.id).split('-')[0];

/**
 * Merges the same session reported by different providers. Two records from one
 * provider are only merged when they share an id, so double-headers survive.
 */
export function dedupe(events) {
  const byId = new Map();
  for (const ev of events) {
    const seen = byId.get(ev.id);
    if (!seen || (!seen.fullResults && !seen.resultSummary)) byId.set(ev.id, ev);
  }

  const ordered = [...byId.values()].sort(
    (a, b) => PROVIDER_PRIORITY[providerOf(a)] - PROVIDER_PRIORITY[providerOf(b)]
  );
  const groups = new Map();

  for (const ev of ordered) {
    const groupKey = `${ev.series}|${ev.sessionType}`;
    if (!groups.has(groupKey)) groups.set(groupKey, []);
    const group = groups.get(groupKey);
    const provider = providerOf(ev);
    const start = Date.parse(ev.startIso);
    const venue = venueKey(ev);

    // The nearest one, so the second race of a double-header is not taken for the first.
    const match = group.filter((kept) => {
      if (kept.providers.has(provider)) return false;
      if (ONE_A_DAY.has(ev.series) && (kept.ev.timeTbc || ev.timeTbc) && kept.ev.startIso.slice(0, 10) === ev.startIso.slice(0, 10)) return true;
      const gap = Math.abs(kept.start - start);
      if (kept.venue === venue) return gap <= 30 * HOUR;
      // A US race with no venue in one source and no time in another: the day settles it.
      if (US_SERIES.has(ev.series) && (kept.ev.timeTbc || ev.timeTbc) && (!kept.ev.venueName || !ev.venueName)) {
        return easternDate(kept.start) === easternDate(start);
      }
      return gap <= 30 * MINUTE;
    }).sort((a, b) => Math.abs(a.start - start) - Math.abs(b.start - start))[0];

    if (!match) {
      group.push({ ev: { ...ev }, start, venue, providers: new Set([provider]) });
      continue;
    }

    match.providers.add(provider);
    const target = match.ev;
    for (const field of ['circuit', 'venueName', 'city', 'country', 'roundNumber', 'fullResults', 'resultClasses', 'resultSummary']) {
      if (!target[field] && ev[field]) target[field] = ev[field];
    }
    if (ev.statusOverride && !target.statusOverride) target.statusOverride = ev.statusOverride;
    if (target.timeTbc && !ev.timeTbc) {
      target.timeTbc = false;
      target.startIso = ev.startIso;
      match.start = start;
    }
  }

  for (const group of groups.values()) dropClashes(group);

  return [...groups.values()]
    .flat()
    .map((entry) => entry.ev)
    .sort((a, b) => Date.parse(a.startIso) - Date.parse(b.startIso));
}

/**
 * ESPN once listed Mid-Ohio at the very minute of Road America, a week early. No series
 * races in two places at once, so when another source has one of the two on a
 * nearby date, that date is believed and the race is shown once.
 */
function dropClashes(group) {
  for (const wrong of [...group]) {
    if (!group.some((e) => e !== wrong && e.start === wrong.start && e.venue !== wrong.venue && !e.ev.timeTbc && !wrong.ev.timeTbc)) continue;
    const other = group.filter((e) => e !== wrong && e.venue === wrong.venue && e.start !== wrong.start && Math.abs(e.start - wrong.start) <= 10 * DAY &&
      ![...e.providers].some((p) => wrong.providers.has(p)));
    if (other.length !== 1) continue;
    const kept = { ...wrong.ev };
    for (const [field, value] of Object.entries(other[0].ev)) if (!kept[field] && value) kept[field] = value;
    Object.assign(kept, { startIso: other[0].ev.startIso, timeTbc: other[0].ev.timeTbc });
    other[0].ev = kept;
    group.splice(group.indexOf(wrong), 1);
  }
}

/** Approximate venue positions, used for weather. */
export const VENUE_COORDS = {
  abudhabi: [24.4672, 54.6031],
  bahrain: [26.0325, 50.5106],
  jeddah: [21.6319, 39.1044],
  melbourne: [-37.8497, 144.968],
  suzuka: [34.8431, 136.541],
  shanghai: [31.3389, 121.22],
  imola: [44.3439, 11.7167],
  monaco: [43.7347, 7.4206],
  montreal: [45.5006, -73.5228],
  barcelona: [41.57, 2.2611],
  spielberg: [47.2197, 14.7647],
  silverstone: [52.0786, -1.0169],
  spa: [50.4372, 5.9714],
  hungaroring: [47.5789, 19.2486],
  zandvoort: [52.3888, 4.5409],
  monza: [45.6156, 9.2811],
  baku: [40.3725, 49.8533],
  singapore: [1.2914, 103.864],
  austin: [30.1328, -97.6411],
  mexicocity: [19.4042, -99.0907],
  interlagos: [-23.7036, -46.6997],
  lasvegas: [36.1147, -115.1728],
  lusail: [25.49, 51.4542],
  miami: [25.9581, -80.2389],
  madrid: [40.466, -3.616],
  indianapolis: [39.795, -86.2347],
  daytona: [29.1851, -81.0694],
  lemans: [47.956, 0.207],
  sebring: [27.4547, -81.3483],
  valencia: [39.4858, -0.6283],
  phoenix: [33.3747, -112.3111],
  roadatlanta: [34.147, -83.812],
  homestead: [25.452, -80.408],
  atlanta: [33.3835, -84.3174],
  talladega: [33.567, -86.064],
  bristol: [36.5157, -82.257],
  martinsville: [36.634, -79.851],
  richmond: [37.592, -77.419],
  dover: [39.19, -75.53],
  kansas: [39.116, -94.831],
  charlotte: [35.352, -80.683],
  texas: [33.037, -97.281],
  michigan: [42.066, -84.241],
  pocono: [41.055, -75.511],
  nashville: [36.046, -86.409],
  gateway: [38.649, -90.135],
  darlington: [34.295, -79.905],
  newhampshire: [43.363, -71.461],
  iowa: [41.678, -93.014],
  northwilkesboro: [36.143, -81.073],
  sonoma: [38.161, -122.455],
  watkinsglen: [42.337, -76.927],
  chicago: [41.876, -87.619],
  sandiego: [32.69, -117.19],
  stpete: [27.766, -82.632],
  longbeach: [33.766, -118.19],
  barber: [33.532, -86.619],
  detroit: [42.329, -83.04],
  roadamerica: [43.797, -87.989],
  midohio: [40.689, -82.636],
  portland: [45.597, -122.695],
  milwaukee: [43.02, -88.01],
  lagunaseca: [36.584, -121.753],
  toronto: [43.633, -79.418],
  vir: [36.566, -79.206],
  mosport: [44.048, -78.677],
  fuji: [35.372, 138.927],
  portimao: [37.227, -8.627],
  buriram: [14.962, 103.085],
  mandalika: [-8.895, 116.307],
  phillipisland: [-38.502, 145.231],
  motegi: [36.533, 140.227],
  sepang: [2.761, 101.737],
  jerez: [36.709, -6.034],
  mugello: [43.997, 11.371],
  assen: [52.958, 6.522],
  sachsenring: [50.792, 12.689],
  brno: [49.203, 16.444],
  aragon: [41.078, -0.202],
  misano: [43.962, 12.684],
  balatonpark: [47.01, 18.19],
  goiania: [-16.72, -49.19],
  buenosaires: [-34.694, -58.459],
  adelaide: [-34.93, 138.62],
  brandshatch: [51.357, 0.263],
  termas: [-27.493, -64.86],
  saopauloe: [-23.516, -46.634],
  tokyo: [35.63, 139.796],
  berlin: [52.481, 13.39],
  london: [51.508, 0.028],
  sanya: [18.23, 109.65],
  montecarlorally: [44.56, 6.08],
  rallysweden: [63.83, 20.26],
  rallykenya: [-0.72, 36.43],
  rallycroatia: [45.33, 14.44],
  rallycanarias: [28.1, -15.42],
  rallyportugal: [41.18, -8.69],
  rallygreece: [38.9, 22.43],
  rallyestonia: [58.38, 26.73],
  rallyfinland: [62.24, 25.75],
  rallyparaguay: [-27.33, -55.87],
  rallychile: [-36.83, -73.05],
  rallyjapan: [35.08, 137.16],
  rallysaudi: [21.49, 39.19]
};

export const coordsFor = (ev) => ev.coords || VENUE_COORDS[venueKey(ev)] || null;
