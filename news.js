/**
 * News. Only sites that put the whole article in their own public feed are used,
 * so a story can be read inside the app. Nothing is taken from the web pages.
 */
import { DAY, MINUTE } from './sources.js';

export const FEEDS = [
  { id: 'race', name: 'The Race', url: 'https://www.the-race.com/rss/' },
  { id: 'week', name: 'Motorsport Week', url: 'https://www.motorsportweek.com/feed/' },
  { id: 'sc365', name: 'Sportscar365', url: 'https://sportscar365.com/feed/' },
  { id: 'dsc', name: 'DailySportsCar', url: 'https://www.dailysportscar.com/feed' },
  { id: 'toby', name: 'Toby Christie', url: 'https://tobychristie.com/feed/' }
];
export const NEWS_EVERY = 30 * MINUTE;
const KEEP_FOR = 30 * DAY;
const KEEP = 25; // stories per site
const SHORTEST = 500; // anything less is a podcast, video or picture post
const LONGEST = 60000;

const TOPICS = [
  ['F1', /\bformula[ -]?(1|one)\b|\bf1\b/i],
  ['IndyCar', /\bindycar\b/i],
  ['NASCAR', /\bnascar\b/i],
  ['MotoGP', /\bmotogp\b/i],
  ['WEC', /\bwec\b|world endurance|\b24h(ours)?( of)? le mans\b/i],
  ['IMSA', /\bimsa\b|weathertech/i],
  ['WRC', /\bwrc\b|world rally championship/i],
  ['Formula E', /\bformula[ -]?e\b/i]
];

const NAMED = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', hellip: '\u2026', ndash: '\u2013', mdash: '\u2014',
  lsquo: '\u2018', rsquo: '\u2019', ldquo: '\u201c', rdquo: '\u201d', eacute: '\u00e9', pound: '\u00a3', euro: '\u20ac'
};
const decode = (text) => text.replace(/&(#x[\da-f]+|#\d+|[a-z]+);/gi, (whole, code) => {
  if (code[0] !== '#') return NAMED[code.toLowerCase()] ?? whole;
  const n = /^#x/i.test(code) ? parseInt(code.slice(2), 16) : Number(code.slice(1));
  return n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : '';
});
const tidy = (text) => decode(text).replace(/\s+/g, ' ').trim();
const raw = (text) => text.replace(/<!\[CDATA\[|\]\]>/g, '');
const field = (item, name) => raw(new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`).exec(item)?.[1] || '');
const attribute = (tag, name) => decode(new RegExp(`(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'i').exec(tag)?.slice(1).find((v) => v !== undefined) || '');

/** The smallest copy that still looks sharp on a phone; nothing for icons and thumbnails. */
function picture(tag) {
  const sizes = attribute(tag, 'srcset').split(/,\s+/).map((part) => /^(\S+)\s+(\d+)w$/.exec(part.trim()))
    .filter(Boolean).map((m) => ({ url: m[1], width: Number(m[2]) })).sort((a, b) => a.width - b.width);
  const width = Number(attribute(tag, 'width')) || 0;
  if (width && width < 200) return null;
  const url = (sizes.find((s) => s.width >= 700) || sizes.pop())?.url || attribute(tag, 'src');
  return /^https:\/\//i.test(url) ? url : null;
}

/**
 * Article HTML as plain pieces: [kind, text], where kind is p, h (heading), li, q (quote),
 * c (caption) or img (text is its address). No markup ever reaches the app.
 */
export function articleBlocks(html) {
  const blocks = [];
  const open = [];
  let text = '';
  const flush = () => {
    const clean = tidy(text);
    text = '';
    if (!clean || /^The post .+ (appeared first|first appeared) on |^READ MORE:/.test(clean)) return;
    const inside = (names) => open.some((t) => names.includes(t));
    const kind = inside(['h1', 'h2', 'h3', 'h4', 'h5', 'h6']) ? 'h' : inside(['figcaption']) ? 'c' : inside(['blockquote']) ? 'q' : inside(['li']) ? 'li' : 'p';
    blocks.push([kind, clean]);
  };
  const source = html.replace(/<!--[\s\S]*?-->/g, '').replace(/<(script|style|iframe|noscript|svg|form)\b[\s\S]*?<\/\1>/gi, '');
  for (const [, close, name, rest, words] of source.matchAll(/<(\/?)([a-z][a-z0-9-]*)((?:"[^"]*"|'[^']*'|[^'">])*)>|([^<]+)/gi)) {
    if (words) { text += words; continue; }
    const tag = name.toLowerCase();
    if (tag === 'img') {
      const url = picture(rest);
      if (url && !blocks.some((b) => b[0] === 'img' && b[1] === url)) { flush(); blocks.push(['img', url]); }
    } else if (tag === 'td' || tag === 'th') text += ' ';
    else if (/^(p|div|li|h[1-6]|blockquote|figure|figcaption|ul|ol|table|tr|section|br|hr)$/.test(tag)) {
      flush();
      if (tag === 'br' || tag === 'hr') continue;
      if (!close) open.push(tag === 'p' && /wp-caption-text/.test(rest) ? 'figcaption' : tag);
      else {
        const at = Math.max(open.lastIndexOf(tag), tag === 'p' ? open.lastIndexOf('figcaption') : -1);
        if (at !== -1) open.length = at;
      }
    }
  }
  flush();
  return blocks;
}

export function parseNews(xml, feed, nowMs) {
  return xml.split(/<item(?=[\s>])/).slice(1).map((item) => {
    const url = tidy(field(item, 'link')).replace(/[?#].*$/, '');
    const published = Math.min(Date.parse(field(item, 'pubDate')), nowMs);
    const topics = [...item.matchAll(/<category[^>]*>([\s\S]*?)<\/category>/g)].map((m) => tidy(raw(m[1]))).join(' | ') + ' | ' + url.replace(/^https?:\/\/[^/]+/, '').split('/').slice(0, -2).join(' ');
    let body = articleBlocks(field(item, 'content:encoded'));
    const cover = attribute(/<media:content([^>]*)>/.exec(item)?.[1] || '', 'url');
    const image = body.find((b) => b[0] === 'img')?.[1] || (/^https:/.test(cover) ? cover : null);
    if (body[0]?.[0] === 'img') body = body.slice(1); // shown above the story already
    return {
      id: url, url, published, image, body, site: feed.name,
      title: tidy(field(item, 'title')), by: tidy(field(item, 'dc:creator')),
      series: TOPICS.filter(([, test]) => test.test(topics)).map(([series]) => series)
    };
  }).filter((s) => {
    const length = s.body.reduce((sum, [kind, text]) => sum + (kind === 'img' ? 0 : text.length), 0);
    return /^https:/.test(s.url) && s.title && s.series.length && nowMs - s.published < KEEP_FOR && length >= SHORTEST && length <= LONGEST;
  });
}

/* ------------------------------------------------ Who a story is about */

const plain = (t) => String(t || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
const count = (text, words) => text.split(` ${words} `).length - 1;

/** The same rule as News.isAbout in the app (build/parts.js); keep the two in step. */
export function isAbout(story, fan, standings) {
  const [series, name] = fan.split('|');
  if (!story.series.includes(series)) return false;
  let full, last;
  if (standings[series]?.constructors?.some((r) => r.name === name)) {
    full = plain(name).replace(/ (f1 team|wrt\d*)$/, '');
    if (series === 'WRC') full = full.startsWith('m sport') ? 'm sport' : full.split(' ')[0];
    if (full === 'rb') full = 'racing bulls';
    last = full;
  } else {
    const parts = plain(name).replace(/ (jr|sr|ii|iii)$/, '').split(' ');
    full = parts.slice(-2).join(' ');
    last = parts[parts.length - 1];
  }
  const texts = story.body.filter((b) => b[0] !== 'img').map((b) => b[1]);
  const text = ` ${plain([story.title, ...texts].join(' '))} `;
  const lead = ` ${plain([story.title, ...texts.slice(0, 2)].join(' '))} `;
  return count(text, full) > 0 && (count(lead, last) > 0 || count(text, last) >= 3);
}

const STORY_FRESH = 12 * 60 * MINUTE;
const STORY_GAP = 60 * MINUTE; // new stories within an hour share one message

/** New stories about who this subscriber follows. Never the headline: it may give a result away. */
export function storyNote(stories, entry, standings, sent, nowMs) {
  if (!entry.fans?.length || entry.mutedAlerts?.includes('story') || nowMs - (entry.storyAt || 0) < STORY_GAP) return null;
  const fans = entry.fans.filter((f) => !entry.mutedSeries?.includes(f.split('|')[0]));
  const since = Math.max(nowMs - STORY_FRESH, entry.fansAt || 0);
  const names = new Set();
  const fresh = stories.filter((s) => {
    if (s.published < since || sent[`story|${s.id}|${entry.id}`]) return false;
    const about = fans.filter((f) => isAbout(s, f, standings));
    for (const f of about) names.add(f.split('|')[1]);
    return about.length > 0;
  });
  if (!fresh.length) return null;
  const who = [...names];
  const text = `${fresh.length === 1 ? 'New story' : `${fresh.length} new stories`} about ${who.length > 3 ? `${who.slice(0, 3).join(', ')} and others` : who.join(', ').replace(/, ([^,]*)$/, ' and $1')}`;
  const url = fresh.length === 1 ? `./?story=${encodeURIComponent(fresh[0].id)}` : './?tab=NEWS';
  return {
    id: `stories|${nowMs}`, kind: 'story', stories: fresh.map((s) => s.id),
    items: [{ key: `story-${nowMs}`, text, url }],
    message: () => ({ title: 'News', body: text, tag: `stories-${nowMs}`, url })
  };
}

/** New stories replace their older copies; the newest are kept. */
export function mergeNews(old, fresh, nowMs) {
  const byId = new Map([...(old || []), ...fresh].map((s) => [s.id, s]));
  return [...byId.values()].filter((s) => nowMs - s.published < KEEP_FOR).sort((a, b) => b.published - a.published).slice(0, KEEP);
}
