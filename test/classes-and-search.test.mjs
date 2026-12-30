// Run with: node --test test/
import test from 'node:test';
import assert from 'node:assert/strict';
import { parseResultClasses, parseResultTable, parseSportsDb, youtubeSearchUrl, dedupe } from '../sources.js';
import { resultRequest } from '../details.js';
import { Hub, RETIRED } from '../hub.js';

// Shaped like TheSportsDB's 6 Hours of Monza entry: a title, then one table per class with notes between.
const MONZA = [
  '6 Hours of Monza - FIA WEC 2026, Round 8 (season finale)',
  '',
  'HYPERCAR',
  'Pos | No | Team | Drivers | Gap',
  '1 | 38 | Cadillac Hertz Team JOTA | Jack Aitken / Sebastien Bourdais / Earl Bamber (NZ) | Winner, 191 laps',
  '2 | 7 | Toyota Gazoo Racing | Driver A / Driver B | +4.1s',
  '3 | 6 | Porsche Penske | Driver C / Driver D | +9.8s',
  'Retired: 35 Alpine (Habsburg/Milesi, 102 laps); 19 Genesis (62 laps).',
  'Toyota took the drivers\' and team titles this round; Cadillac won the race.',
  '',
  'LMGT3',
  'Pos | No | Team | Drivers | Gap',
  '1 | 92 | The Bend Manthey | Yasser Shahin / Riccardo Pera / Richard Lietz | Winner, 173 laps',
  '2 | 33 | TF Sport | Driver E / Driver F | +2.2s',
  'Retired: 87 Akkodis ASP (76 laps).',
  'TF Sport won the LMGT3 team title this round.',
  'Source: pitdebrief.com race report.'
].join('\n');

test('a multi-class race gives one table per class, in order', () => {
  const classes = parseResultClasses(MONZA);
  assert.deepEqual(classes.map((c) => c.name), ['HYPERCAR', 'LMGT3']);
  assert.deepEqual(classes.map((c) => c.rows.length), [3, 2]);
  assert.equal(classes[0].rows[0].driver, 'Jack Aitken / Sebastien Bourdais / Earl Bamber');
  assert.equal(classes[0].rows[0].number, '38');
  assert.equal(classes[1].rows[0].team, 'The Bend Manthey');
  assert.equal(classes[1].rows[1].status, '+2.2s');
});

test('the overall table is still the first class, so nothing else changes', () => {
  assert.deepEqual(parseResultTable(MONZA), parseResultClasses(MONZA)[0].rows);
});

test('a single table has no class name', () => {
  const text = '1 /Raul Fernandez /Trackhouse /41:02.1\n2 /Marc Marquez /Ducati /+1.2\n3 /Pedro Acosta /KTM /+3.0';
  const classes = parseResultClasses(text);
  assert.equal(classes.length, 1);
  assert.equal(classes[0].name, null);
  assert.equal(classes[0].rows[2].driver, 'Pedro Acosta');
});

test('a championship table after the race is not read as a class', () => {
  const text = '1 /A /T /1:00\n2 /B /T /+1\n\nChampionship standings\n1 /A /T /300\n2 /B /T /290';
  const classes = parseResultClasses(text);
  assert.equal(classes.length, 1);
  assert.equal(classes[0].rows.length, 2);
});

test('a second table under a session heading is not read as a class', () => {
  const text = 'RACE\n1 /A /T /1:00\n2 /B /T /+1\nQUALIFYING\n1 /B /T /1:20\n2 /A /T /1:21';
  const classes = parseResultClasses(text);
  assert.equal(classes.length, 1);
  assert.equal(classes[0].rows[0].driver, 'A');
});

test('a second table with no heading at all ends the read', () => {
  const head = 'Pos | No | Team | Drivers | Gap\n';
  const text = 'GTP\n' + head + '1 | 7 | Porsche | A / B | 1:00\n2 | 31 | Cadillac | C / D | +1\n\n' + head + '1 | 77 | Team | E / F | 1:00\n2 | 78 | Team | G / H | +1';
  const classes = parseResultClasses(text);
  assert.equal(classes.length, 1);
});

test('IMSA-style four classes all come through', () => {
  const block = (name, a, b) => `${name}\nPos | No | Team | Drivers | Gap\n1 | 1 | ${a} | X / Y | Winner\n2 | 2 | ${b} | Z / W | +1`;
  const text = [block('GTP', 'Porsche', 'Cadillac'), block('LMP2', 'Era', 'TDS'), block('GTD PRO', 'AO', 'Ford'), block('GTD', 'Wright', 'Heart')].join('\n\n');
  assert.deepEqual(parseResultClasses(text).map((c) => c.name), ['GTP', 'LMP2', 'GTD PRO', 'GTD']);
});

test('prose gives no table', () => {
  assert.equal(parseResultClasses('Cadillac won a dramatic race at Monza.'), null);
});

const sdbItem = (extra) => ({
  idEvent: '1', strEvent: '6 Hours of Monza', strTimestamp: '2026-11-08T11:00:00', intRound: '8',
  strVenue: 'Autodromo Nazionale Monza', strCity: 'Monza', strCountry: 'Italy', ...extra
});

test('a SportsDB event carries every class, and its search link names the session', () => {
  const [ev] = parseSportsDb({ events: [sdbItem({ strResult: MONZA, strVideo: 'https://www.youtube.com/watch?v=abcdefghijk' })] }, 'WEC');
  assert.equal(ev.fullResults.length, 3);
  assert.deepEqual(ev.resultClasses.map((c) => c.name), ['HYPERCAR', 'LMGT3']);
  // A linked video is no longer used: the button always searches.
  assert.equal(ev.highlightUrl, 'https://www.youtube.com/results?search_query=' + encodeURIComponent('WEC 2026 6 Hours of Monza Race highlights'));
});

test('a single-class event has no class list', () => {
  const [ev] = parseSportsDb({ events: [sdbItem({ strResult: '1 /A /T /1:00\n2 /B /T /+1' })] }, 'MotoGP');
  assert.equal(ev.resultClasses, null);
});

test('classes survive the merge of two sources', () => {
  const [sdb] = parseSportsDb({ events: [sdbItem({ strResult: MONZA })] }, 'WEC');
  const bare = { ...sdb, id: 'other-1', fullResults: null, resultClasses: null, resultSummary: null };
  const merged = dedupe([bare, sdb]).find((e) => e.series === 'WEC');
  assert.equal(merged.resultClasses.length, 2);
});

test('the result read after a race keeps its classes', () => {
  const [ev] = parseSportsDb({ events: [sdbItem({ strResult: '' })] }, 'WEC');
  const request = resultRequest(ev, false);
  assert.equal(request.source, 'TheSportsDB');
  const found = request.parse({ events: [sdbItem({ strResult: MONZA })] });
  assert.equal(found.rows.length, 3);
  assert.deepEqual(found.classes.map((c) => c.name), ['HYPERCAR', 'LMGT3']);
});

test('search links name series, year, event and session, once each', () => {
  const url = (s, t, l, iso) => decodeURIComponent(youtubeSearchUrl(s, t, l, Date.parse(iso)).split('=')[1]);
  assert.equal(url('F1', 'Monaco Grand Prix', 'Round 8 · Qualifying', '2026-06-06T14:00:00Z'), 'F1 2026 Monaco Grand Prix Qualifying highlights');
  assert.equal(url('F1', 'Monaco Grand Prix', 'Round 8 · Grand Prix', '2026-06-07T13:00:00Z'), 'F1 2026 Monaco Grand Prix highlights');
  assert.equal(url('Formula E', 'Mexico City E-Prix', 'Qualifying', '2027-01-16T17:00:00Z'), 'Formula E 2027 Mexico City E-Prix Qualifying highlights');
  assert.equal(url('WRC', 'Rally Sweden', 'Rally', '2027-02-14T12:00:00Z'), 'WRC 2027 Rally Sweden highlights');
});

/* ----------------------------------------------------------- Hub */

function fakeHub(rows = {}) {
  const store = new Map(Object.entries(rows));
  const storage = {
    list: async () => new Map(store),
    put: async (k, v) => { store.set(k, v); },
    delete: async (k) => { store.delete(k); },
    setAlarm: async () => {}
  };
  const ctx = { storage, blockConcurrencyWhile: (fn) => { ctx.ready = fn(); } };
  const hub = new Hub(ctx, {});
  return { hub, store, ready: ctx.ready };
}

test('the YouTube lookup is gone, and its old data is cleared once', async () => {
  const meta = { jobs: {}, hosts: { youtube: 1 }, health: { highlights: { ok: false, status: 503 } }, lastSuccessAt: 0, lastTickAt: 0, lastSdbAt: 0 };
  const { hub, store, ready } = fakeHub({ videos: { a: { id: 'x' } }, channelsRead: { F1: 1 }, meta });
  await ready;
  assert.equal(typeof hub.runHighlights, 'undefined');
  await hub.retire();
  for (const key of RETIRED) assert.equal(store.has(key), false);
  assert.equal(hub.meta().health.highlights, undefined);
  assert.equal(hub.meta().hosts.youtube, undefined);
  const writes = hub.meta().day.writes;
  await hub.retire();
  assert.equal(hub.meta().day.writes, writes, 'no writes once cleared');
});

test('a tick calls no YouTube address', async () => {
  const asked = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url) => { asked.push(String(url)); return new Response('', { status: 404 }); };
  try {
    const [ev] = parseSportsDb({ events: [sdbItem({ strResult: MONZA, strTimestamp: new Date(Date.now() - 2 * 86400000).toISOString().slice(0, 19) })] }, 'WEC');
    const { hub, ready } = fakeHub({ 'src:sdbWecPast:latest': { health: 'sdbWecPast', series: 'WEC', events: [ev] } });
    await ready;
    await hub.runTick();
    assert.ok(asked.length > 0);
    assert.equal(asked.filter((u) => /youtube/.test(u)).length, 0);
    const feed = hub.feed();
    assert.equal(feed.health.highlights, undefined);
    const wec = feed.events.find((e) => e.series === 'WEC');
    assert.deepEqual(wec.resultClasses.map((c) => c.name), ['HYPERCAR', 'LMGT3']);
    assert.equal(wec.video, undefined);
  } finally {
    globalThis.fetch = real;
  }
});
