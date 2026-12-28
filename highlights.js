/**
 * Official highlight videos, from each series' own YouTube channel feed. The feed
 * lists only the newest 15 videos, so a channel is read in the days after a session.
 */
import { MINUTE, DAY } from './sources.js';

export const CHANNELS = {
  F1: 'UCB_qr75-ydFVKSF9Dmo6izg',
  NASCAR: 'UCuN9hYw2RpoAW8rZ3VK3isA',
  MotoGP: 'UC8pYaQzbBBXg9GIOHRvTmDQ',
  IndyCar: 'UCy1F61QvUUQXAXi2Voa_fUw',
  IMSA: 'UC58em84jwiyM20qR-iqBDZw',
  WEC: 'UCwU7U7PiarcJKLjDJTnANjw',
  WRC: 'UC5G6kTnHXDz0WIBC2VGBOqg',
  'Formula E': 'UC-DuRqsBQOEk_5o1q4Ze-Fg'
};
export const channelUrl = (series) => `https://www.youtube.com/feeds/videos.xml?channel_id=${CHANNELS[series]}`;
export const LOOK_FOR = 5 * DAY;

/** F1 does not let its videos play outside YouTube, so the app opens those there. */
export const playsInApp = (series) => series !== 'F1';

const plain = (text) => String(text || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
  .replace(/&#?\w+;/g, ' ').replace(/[^a-z0-9]+/g, ' ').trim();

export function parseVideos(xml) {
  return xml.split('<entry>').slice(1).flatMap((entry) => {
    const id = /<yt:videoId>([\w-]{11})<\/yt:videoId>/.exec(entry)?.[1];
    const title = /<title>([^<]*)<\/title>/.exec(entry)?.[1];
    const published = Date.parse(/<published>([^<]*)<\/published>/.exec(entry)?.[1]);
    return id && title && published && !entry.includes('youtube.com/shorts/') ? [{ id, title, published }] : [];
  });
}

/** The video a source linked to, for example youtube.com/watch?v=..., or null for a search link. */
export const linkedVideo = (url) => /(?:[?&]v=|youtu\.be\/|\/embed\/)([\w-]{11})(?![\w-])/.exec(String(url || ''))?.[1] || null;

const OTHER_CLASS = /\b(moto ?[23e]|f[234]|formula [234]|f1 academy|academy|o reilly|xfinity|truck|trucks|craftsman|arca|indy nxt|nxt|wrc ?[23]|jwrc|junior|podcast|preview|press conference|practice|shakedown)\b/;
const PART = /\b(hours? \d+|(first|after|opening) \d+ hours?|part \d|day [123]|friday|saturday)\b/;

/** What a highlights title covers: race, quali, sprint, sq, or null when it is something else. */
export function kindOf(title, series) {
  const text = plain(title);
  if (!/\bhighlights?\b/.test(text) || OTHER_CLASS.test(text) || PART.test(text)) return null;
  if (series === 'WRC') return /\bfinal day\b|\brally highlights\b/.test(text) ? 'race' : null;
  if (/\bsprint (qualifying|shootout)\b/.test(text)) return 'sq';
  if (/\bqualifying\b|\bpole\b/.test(text)) return 'quali';
  return /\bsprint\b/.test(text) ? 'sprint' : 'race';
}

const COMMON = new Set(('grand prix race races series circuit speedway raceway international motor motorsport motorsports cup round hours united states park ' +
  'street streets road course championship highlights nascar indycar motogp formula rally world racing autodromo national presented the of at and in sports ' +
  'super weathertech sportscar extended official final 2025 2026 2027 2028').split(' '));
const words = (text) => plain(text).split(' ').filter((w) => w.length >= 4 && !COMMON.has(w));

/** "Thai GP" and "Grand Prix of Thailand" name one place: the first four letters agree. */
function samePlace(ev, title) {
  const places = new Set(words([ev.title, ev.rawTitle, ev.circuit, ev.venueName, ev.city, ev.country].join(' ')).map((w) => w.slice(0, 4)));
  return words(title).some((w) => places.has(w.slice(0, 4)));
}

/** The video for one finished session, or null. A wrong match would be worse than none. */
export function findVideo(ev, videos) {
  const start = Date.parse(ev.startIso);
  const length = (ev.durationMin || 120) * MINUTE;
  const from = start + (ev.series === 'WRC' ? 0 : length * 0.7);
  const raceNo = (text) => /\brace (\d)\b/.exec(plain(text))?.[1];
  const found = videos.filter((v) => {
    if (v.published < from || v.published > start + length + LOOK_FOR) return false;
    if (kindOf(v.title, ev.series) !== ev.sessionType || !samePlace(ev, v.title)) return false;
    if (raceNo(ev.title) && raceNo(v.title) && raceNo(ev.title) !== raceNo(v.title)) return false;
    const round = ev.series === 'Formula E' && /\bround (\d+)\b/.exec(plain(v.title))?.[1];
    return !(round && ev.roundNumber && Number(round) !== Number(ev.roundNumber));
  });
  const longer = (v) => (/\bextended\b/i.test(v.title) ? 1 : 0);
  return found.sort((a, b) => longer(b) - longer(a) || a.published - b.published)[0] || null;
}
