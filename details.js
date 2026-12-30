/** Session results and extras, fetched around the session they belong to. */
import { DAY, parseEspn, parseSportsDb } from './sources.js';
import { LEAGUES, SDB, ESPN, espnUrl } from './jobs.js';

const F1 = 'https://api.jolpi.ca/ergast/f1';
const person = (d) => [d?.givenName, d?.familyName].filter(Boolean).join(' ');

function parseF1Results(data, type) {
  const race = data?.MRData?.RaceTable?.Races?.[0];
  const list = type === 'race' ? race?.Results : (type === 'sprint' ? race?.SprintResults : race?.QualifyingResults);
  if (!list?.length) return null;
  return list.map((r, i) => ({
    pos: Number(r.position) || i + 1,
    driver: person(r.Driver),
    team: r.Constructor?.name || '',
    number: r.number || '',
    grid: r.grid !== undefined ? Number(r.grid) : null,
    status: type === 'quali' ? (r.Q3 || r.Q2 || r.Q1 || '') : (r.Time?.time || r.status || ''),
    fastestLap: r.FastestLap?.rank === '1' ? r.FastestLap?.Time?.time || null : null
  }));
}

export function parseNascarWeekend(data) {
  const race = data?.weekend_race?.[0];
  const list = (race?.results || []).filter((r) => Number(r.finishing_position) > 0);
  if (!list.length) return null;
  return {
    rows: list.sort((a, b) => a.finishing_position - b.finishing_position).map((r) => ({
      pos: Number(r.finishing_position),
      driver: r.driver_fullname || '',
      team: r.team_name || r.car_make || '',
      number: r.car_number || r.official_car_number || '',
      grid: r.starting_position ? Number(r.starting_position) : null,
      status: r.finishing_status || ''
    })),
    extras: {
      cautions: race.number_of_cautions ?? null,
      cautionLaps: race.number_of_caution_laps ?? null,
      leadChanges: race.number_of_lead_changes ?? null,
      leaders: race.number_of_leaders ?? null,
      stageWinners: (race.stage_results || []).map((s) => ({
        stage: s.stage_number,
        driver: s.results?.[0]?.driver_fullname || ''
      })).filter((s) => s.driver)
    }
  };
}

export function parseNascarLive(data, raceId) {
  if (!data?.vehicles?.length || (raceId && data.race_id && Number(data.race_id) !== Number(raceId))) return null;
  const flags = { 1: 'Green', 2: 'Yellow', 3: 'Red', 4: 'Chequered', 5: 'White', 8: 'Warm up', 9: 'Not active' };
  return {
    rows: [...data.vehicles].sort((a, b) => a.running_position - b.running_position).map((v) => ({
      pos: v.running_position,
      driver: v.driver?.full_name || '',
      team: v.vehicle_manufacturer || '',
      number: v.vehicle_number || '',
      status: v.delta ? String(v.delta) : ''
    })),
    extras: { lap: data.lap_number ?? null, laps: data.laps_in_race ?? null, flag: flags[data.flag_state] || null }
  };
}

/**
 * The one call that can answer "what happened / is happening" for a session,
 * or null when no free source covers it.
 */
export function resultRequest(ev, live) {
  const year = new Date(ev.startIso).getUTCFullYear();
  const fromList = (events) => {
    const start = Date.parse(ev.startIso);
    const hit = events
      .filter((e) => e.sessionType === ev.sessionType && Math.abs(Date.parse(e.startIso) - start) < 1.5 * DAY)
      .sort((a, b) => Math.abs(Date.parse(a.startIso) - start) - Math.abs(Date.parse(b.startIso) - start))[0];
    if (!hit) return null;
    const done = hit.statusOverride === 'FINISHED';
    if (hit.fullResults) return { rows: hit.fullResults, classes: hit.resultClasses || null, final: done };
    return hit.resultSummary ? { rows: [], summary: hit.resultSummary, final: true } : null;
  };

  if (ev.series === 'F1' && !live && ev.roundNumber) {
    const file = { race: 'results', quali: 'qualifying', sprint: 'sprint' }[ev.sessionType];
    if (file) {
      return {
        source: 'Jolpica',
        url: `${F1}/${ev.season || year}/${ev.roundNumber}/${file}.json?limit=100`,
        parse: (d) => {
          const rows = parseF1Results(d, ev.sessionType);
          return rows ? { rows, final: true } : null;
        }
      };
    }
  }
  if (ev.series === 'NASCAR' && ev.nascarRaceId && ev.sessionType === 'race') {
    return live
      ? {
        source: 'NASCAR',
        url: 'https://cf.nascar.com/live/feeds/live-feed.json',
        parse: (d) => parseNascarLive(d, ev.nascarRaceId)
      }
      : {
        source: 'NASCAR',
        url: `https://cf.nascar.com/cacher/${year}/1/${ev.nascarRaceId}/weekend-feed.json`,
        parse: (d) => {
          const out = parseNascarWeekend(d);
          return out ? { ...out, final: true } : null;
        }
      };
  }
  if (ESPN[ev.series]) {
    return { source: 'ESPN', url: espnUrl(ev.series), parse: (d) => fromList(parseEspn(d, ev.series)) };
  }
  const pastKey = LEAGUES[ev.series]?.[2];
  if (!live && pastKey && ev.sessionType === 'race') {
    return {
      source: 'TheSportsDB',
      url: `${SDB}/eventspastleague.php?id=${LEAGUES[ev.series][0]}`,
      parse: (d) => fromList(parseSportsDb(d, ev.series))
    };
  }
  return null;
}

/** Post-race detail for F1 and past winners at the next F1 circuit. */
export const winnersUrl = (circuitId) => `${F1}/circuits/${encodeURIComponent(circuitId)}/results/1.json?limit=100`;

export function parseWinners(data) {
  const races = data?.MRData?.RaceTable?.Races;
  if (!races) return null;
  return races.slice(-5).reverse().map((r) => ({
    season: r.season,
    driver: person(r.Results?.[0]?.Driver),
    team: r.Results?.[0]?.Constructor?.name || ''
  }));
}

export const pitStopsUrl = (ev) => `${F1}/${ev.season}/${ev.roundNumber}/pitstops.json?limit=100`;

export function parsePitStops(data) {
  const stops = data?.MRData?.RaceTable?.Races?.[0]?.PitStops;
  if (!stops?.length) return null;
  return stops.map((s) => ({ driver: s.driverId.replace(/_/g, ' '), lap: Number(s.lap), time: s.duration }));
}

export const OPENF1 = 'https://api.openf1.org/v1';
