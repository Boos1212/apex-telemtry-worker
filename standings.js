/**
 * Championship tables for every series except F1, read from Wikipedia.
 * Text is CC BY-SA; the app shows the source and date beside each table.
 */

const PAGES = {
  IndyCar: (y) => [`${y} IndyCar Series`],
  NASCAR: (y) => [`${y} NASCAR Cup Series`],
  MotoGP: (y) => [`${y} MotoGP World Championship`, `${y} MotoGP season`],
  WEC: (y) => [`${y} FIA World Endurance Championship`],
  IMSA: (y) => [`${y} IMSA SportsCar Championship`],
  WRC: (y) => [`${y} World Rally Championship`],
  'Formula E': (y) => [`${y - 1}\u2013${String(y).slice(2)} Formula E World Championship`]
};

export const STANDINGS_SERIES = Object.keys(PAGES);

export function standingsUrl(title) {
  return 'https://en.wikipedia.org/w/api.php?action=parse&prop=text&format=json&formatversion=2&redirects=1&page=' +
    encodeURIComponent(title);
}

export function standingsTitles(series, year) {
  // Formula E seasons are named for the year they end in and start in December.
  const y = series === 'Formula E' && new Date().getUTCMonth() === 11 ? year + 1 : year;
  return [...PAGES[series](y), ...PAGES[series](y - 1)];
}

const ENTITIES = { amp: '&', nbsp: ' ', quot: '"', lt: '<', gt: '>', ndash: '\u2013', mdash: '\u2014' };

function textOf(html) {
  return html
    .replace(/<(style|sup|script)\b[\s\S]*?<\/\1>/gi, '')
    .replace(/<br\s*\/?>|<\/(li|p|div)>/gi, ' / ')
    .replace(/<[^>]*>/g, '')
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&([a-z]+);/gi, (m, n) => ENTITIES[n.toLowerCase()] ?? m)
    .replace(/\s+/g, ' ')
    .replace(/(\s*\/\s*)+$|^(\s*\/\s*)+/g, '')
    .trim();
}

/** Every table with its own markup only (nested tables are listed separately). */
function splitTables(html) {
  const tables = [];
  const stack = [];
  let last = 0;
  let heading = '';
  const token = /<table\b[^>]*>|<\/table>|<h([2-4])\b[^>]*>[\s\S]*?<\/h\1>/gi;
  for (let m; (m = token.exec(html));) {
    if (stack.length) stack[stack.length - 1].own += html.slice(last, m.index);
    last = token.lastIndex;
    if (m[1]) heading = textOf(m[0]).replace(/\[\s*edit\s*\]/i, '');
    else if (m[0][1] === '/') {
      const done = stack.pop();
      if (done) tables.push(done);
    } else stack.push({ own: '', heading, at: m.index });
  }
  return tables.sort((a, b) => a.at - b.at);
}

/** Rows as a rectangular grid, with rowspan and colspan filled in. */
function toGrid(tableHtml) {
  const grid = [];
  const rows = tableHtml.split(/<tr\b[^>]*>/i).slice(1);
  rows.forEach((row, r) => {
    grid[r] = grid[r] || [];
    let c = 0;
    const cell = /<(t[hd])\b([^>]*)>([\s\S]*?)(?=<t[hd]\b|<\/tr>|$)/gi;
    for (let m; (m = cell.exec(row));) {
      while (grid[r][c] !== undefined) c++;
      const span = (name) => Math.min(Number(new RegExp(`${name}="?(\\d+)`, 'i').exec(m[2])?.[1]) || 1, 60);
      const value = textOf(m[3].replace(/<\/t[hd]>\s*$/i, ''));
      const wide = span('colspan');
      for (let y = 0; y < span('rowspan'); y++) {
        grid[r + y] = grid[r + y] || [];
        for (let x = 0; x < wide; x++) grid[r + y][c + x] = value;
      }
      c += wide;
    }
  });
  return grid;
}

/** Every table on a page as rows of text. */
export const wikiGrids = (html) => splitTables(html).map((table) => toGrid(table.own));

function readTable(table) {
  const grid = toGrid(table.own);
  const headerAt = grid.findIndex((row) => row.some((v) => /^pos\.?$/i.test(v)));
  if (headerAt < 0) return null;
  const header = grid[headerAt];
  const posCol = header.findIndex((v) => /^pos\.?$/i.test(v));
  const nameCol = header.findIndex((v) => /^(drivers?|riders?|crews?|teams?|manufacturers?|constructors?)( name)?$/i.test(v));
  let ptsCol = -1;
  header.forEach((v, i) => { if (/^(pts|points|total|total points)\.?$/i.test(v)) ptsCol = i; });
  if (nameCol < 0 || ptsCol < 0) return null;

  const rows = [];
  const seen = new Set();
  for (const row of grid.slice(headerAt + 1)) {
    const pos = parseInt(row[posCol], 10);
    const name = row[nameCol];
    const points = parseFloat(String(row[ptsCol] || '').replace(/,/g, ''));
    if (!pos || !name || Number.isNaN(points) || seen.has(name)) continue;
    seen.add(name);
    rows.push({ pos, name, points });
  }
  const kind = /driver|rider|crew/i.test(header[nameCol]) ? 'drivers' : (/team/i.test(header[nameCol]) ? 'teams' : 'constructors');
  return rows.length ? { kind, rows: rows.slice(0, 40), heading: table.heading } : null;
}

const SIDE_TITLES = /rookie|independent|gentlem|junior|trophy|wrc2|wrc3|lmgt3|gtd|lmp2|lmp3|owner|co-driver|qualif|endurance cup|sprint cup|bop|team.?mate/i;

/** Returns { drivers, constructors, division } for the headline class, or null. */
export function parseWikiStandings(data) {
  const html = data?.parse?.text;
  if (typeof html !== 'string') return null;
  const found = splitTables(html).map(readTable).filter((t) => t && !SIDE_TITLES.test(t.heading));
  const drivers = found.find((t) => t.kind === 'drivers' && t.rows.length >= 5);
  if (!drivers) return null;
  const makers = found.find((t) => t.kind === 'constructors' && t.rows.length >= 2) ||
    found.find((t) => t.kind === 'teams' && t.rows.length >= 2);
  return { drivers: drivers.rows, constructors: makers?.rows || [], division: drivers.heading };
}
