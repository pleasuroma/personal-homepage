#!/usr/bin/env node
// Collects news articles that mention 박정훈 (내과수의사, 웨스턴동물의료센터)
// from Google News RSS and merges them into press.json at the repo root.
//
// press.json is an archive: items are only ever added, never removed, so the
// /press/ board keeps every article ever found. To hide a wrong match (a
// different 박정훈), set "hidden": true on that item. To add an article by
// hand, append an item with "manual": true; the script keeps it as is.
//
// Only headline metadata is stored (title, outlet, link, date). Article text
// is never copied. Zero npm dependencies, runs on GitHub Actions
// (.github/workflows/press.yml).

import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { createHash } from "node:crypto";

const OUTPUT_PATH = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "press.json"
);

const FEED_BASE = "https://news.google.com/rss/search";

// There is more than one veterinarian named 박정훈, so a bare "박정훈 수의사"
// query is not enough. Each query pairs the name with a word that only fits
// this 박정훈 (his hospital, his association roles), and Google only returns
// articles where both appear.
const QUERIES = [
  '"박정훈" 웨스턴동물의료센터',
  '"박정훈" "웨스턴동물병원"',
  '"박정훈" 한국동물병원협회',
  '"박정훈" KAHA',
  '"박정훈" 카하',
  '"박정훈" 학술편찬위원장',
  '"박정훈" 수의내분비학회',
];

// Headlines about other people named 박정훈 (e.g. the Marine colonel, a
// lawmaker, a ministry official). Anything matching is skipped.
const EXCLUDE = [
  "대령", "해병", "채상병", "수사단", "군사법원", "국방",
  "검역본부", "본부장", "의원", "국회", "국민의힘", "민주당", "정책국장", "방역정책국장", "농식품부",
  "축구", "야구", "배구", "농구", "감독", "선수",
];

function extractTag(block, tag) {
  const re = new RegExp(
    `<${tag}[^>]*>(?:<!\\[CDATA\\[)?([\\s\\S]*?)(?:\\]\\]>)?<\\/${tag}>`,
    "i"
  );
  const match = block.match(re);
  return match ? match[1].trim() : "";
}

function decodeEntities(s) {
  return s
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&");
}

function normalizeTitle(t) {
  return t.replace(/\s+/g, "").replace(/[^\p{L}\p{N}]/gu, "").toLowerCase();
}

function makeId(title, publishedAt) {
  return createHash("sha1")
    .update(normalizeTitle(title) + "|" + publishedAt.slice(0, 10))
    .digest("hex")
    .slice(0, 12);
}

async function fetchQuery(query) {
  const url = `${FEED_BASE}?q=${encodeURIComponent(query)}&hl=ko&gl=KR&ceid=KR:ko`;
  const res = await fetch(url, {
    headers: { "User-Agent": "Mozilla/5.0 (compatible; personal-homepage-press-bot/1.0)" },
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const xml = await res.text();
  const blocks = xml.match(/<item>[\s\S]*?<\/item>/g) || [];
  const items = [];
  for (const block of blocks) {
    let title = decodeEntities(extractTag(block, "title"));
    const link = extractTag(block, "link");
    const source = decodeEntities(extractTag(block, "source"));
    const pubDate = new Date(extractTag(block, "pubDate"));
    if (!title || !link || Number.isNaN(pubDate.getTime())) continue;
    if (source && title.endsWith(` - ${source}`)) {
      title = title.slice(0, -(source.length + 3)).trim();
    }
    items.push({ title, link, source: source || null, publishedAt: pubDate.toISOString() });
  }
  return items;
}

// Google sometimes matches the name somewhere unrelated on the page, so a new
// article is shown only when its headline itself points to this 박정훈.
// Anything else is still saved, with "hidden": true, so it can be reviewed
// and switched on by hand.
const SHOW_IF_TITLE_HAS = [
  "박정훈", "웨스턴", "KAHA", "카하", "동물병원협회", "수의내분비",
];

function shouldShow(title) {
  return SHOW_IF_TITLE_HAS.some((word) => title.includes(word));
}

function isExcluded(title) {
  return EXCLUDE.some((word) => title.includes(word));
}

// When several outlets cover the same story, show only the 데일리벳 one.
// Two headlines count as the same story when they were published within
// DUP_DAYS of each other and share at least DUP_MIN of their character pairs
// (measured against the shorter headline). The other outlet's item is kept in
// the archive with "hidden": true and "duplicateOf": <데일리벳 item id>.
// To show it anyway, set "keep": true on that item.
const PREFERRED_SOURCE = "데일리벳";
const DUP_DAYS = 10;
const DUP_MIN = 0.25;

function bigrams(title) {
  const s = normalizeTitle(
    title.replace(/KAHA/gi, "카하").replace(/(한국)?동물병원협회/g, "카하")
  );
  const set = new Set();
  for (let i = 0; i < s.length - 1; i++) set.add(s.slice(i, i + 2));
  return set;
}

function similarity(a, b) {
  const A = bigrams(a);
  const B = bigrams(b);
  if (!A.size || !B.size) return 0;
  let shared = 0;
  for (const x of A) if (B.has(x)) shared++;
  return shared / Math.min(A.size, B.size);
}

function preferPreferredSource(items) {
  const preferred = items.filter((it) => it.source === PREFERRED_SOURCE && !it.hidden);
  let count = 0;
  for (const it of items) {
    if (it.source === PREFERRED_SOURCE || it.hidden || it.keep) continue;
    const t = new Date(it.publishedAt).getTime();
    const match = preferred.find(
      (p) =>
        Math.abs(new Date(p.publishedAt).getTime() - t) <= DUP_DAYS * 864e5 &&
        similarity(p.title, it.title) >= DUP_MIN
    );
    if (match) {
      it.hidden = true;
      it.duplicateOf = match.id;
      count++;
    }
  }
  return count;
}

async function loadExisting() {
  try {
    const raw = await readFile(OUTPUT_PATH, "utf8");
    const data = JSON.parse(raw);
    return Array.isArray(data.items) ? data.items : [];
  } catch {
    return [];
  }
}

async function main() {
  const existing = await loadExisting();
  const seen = new Set(existing.map((it) => normalizeTitle(it.title)));
  const seenLinks = new Set(existing.map((it) => it.link));
  // Same outlet, same day: almost always the same article under another
  // headline (e.g. a hand-added entry).
  const seenDay = new Set(existing.map((it) => (it.source || "") + "|" + it.publishedAt.slice(0, 10)));

  let fetchedAny = false;
  const fresh = [];
  for (const query of QUERIES) {
    try {
      const items = await fetchQuery(query);
      fetchedAny = true;
      for (const it of items) {
        const key = normalizeTitle(it.title);
        const day = (it.source || "") + "|" + it.publishedAt.slice(0, 10);
        if (seen.has(key) || seenLinks.has(it.link) || seenDay.has(day) || isExcluded(it.title)) continue;
        seen.add(key);
        seenLinks.add(it.link);
        seenDay.add(day);
        const item = { id: makeId(it.title, it.publishedAt), ...it, addedAt: new Date().toISOString() };
        if (!shouldShow(it.title)) item.hidden = true;
        fresh.push(item);
      }
    } catch (err) {
      console.error(`[${query}] ${err.message}`);
    }
  }

  if (!fetchedAny) {
    console.error("Every feed request failed; leaving press.json unchanged.");
    process.exit(1);
  }

  const items = [...existing, ...fresh].sort((a, b) =>
    b.publishedAt.localeCompare(a.publishedAt)
  );
  const dups = preferPreferredSource(items);
  await writeFile(
    OUTPUT_PATH,
    JSON.stringify({ updatedAt: new Date().toISOString(), items }, null, 2) + "\n"
  );
  console.log(`Added ${fresh.length} new article(s); ${items.length} in archive; hid ${dups} duplicate(s) of ${PREFERRED_SOURCE} articles.`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
