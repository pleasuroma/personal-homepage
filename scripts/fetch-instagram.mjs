#!/usr/bin/env node
// Pulls the latest posts of the connected Instagram professional account
// (@vet.jpark) with the official Instagram API (Instagram Login) and writes
// instagram.json plus a local copy of each thumbnail in instagram/.
//
// Thumbnails are copied because Instagram's image URLs expire after a few
// days. Only the latest MAX_ITEMS posts are kept; older thumbnails are removed.
//
// Needs one repository secret, IG_TOKEN (a long-lived Instagram user token).
// Each run first refreshes the token, which extends it for another 60 days.
// Without IG_TOKEN the script does nothing, so the site keeps working.
// Zero npm dependencies. Runs on GitHub Actions (.github/workflows/instagram.yml).

import { readFile, writeFile, readdir, unlink, mkdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const JSON_PATH = path.join(ROOT, "instagram.json");
const IMG_DIR = path.join(ROOT, "instagram");
const API = "https://graph.instagram.com";
const FB_API = "https://graph.facebook.com/v21.0";
const DEFAULT_IG_ID = "17841433312406265";
const MAX_ITEMS = 9;

async function getJson(url) {
  const res = await fetch(url);
  const body = await res.json().catch(() => ({}));
  if (!res.ok || body.error) {
    const msg = body.error ? body.error.message : `HTTP ${res.status}`;
    throw new Error(msg);
  }
  return body;
}

async function main() {
  let token = process.env.IG_TOKEN;
  if (!token) {
    console.log("IG_TOKEN is not set. Skipping Instagram update.");
    return;
  }

  const isUnified = token.startsWith("EAA");
  const base = isUnified ? `${FB_API}/${process.env.IG_ACCOUNT_ID || DEFAULT_IG_ID}` : `${API}/me`;

  if (!isUnified) {
    // Refresh first so the token never runs out while the job keeps running.
    // A refresh is refused for tokens younger than 24 hours; then use it as is.
    try {
      const r = await getJson(
        `${API}/refresh_access_token?grant_type=ig_refresh_token&access_token=${encodeURIComponent(token)}`
      );
      if (r.access_token) token = r.access_token;
      console.log(`Token refreshed, valid for ${Math.round((r.expires_in || 0) / 86400)} more days.`);
    } catch (e) {
      console.log(`Token refresh skipped: ${e.message}`);
    }
  }

  const me = await getJson(`${base}?fields=username&access_token=${encodeURIComponent(token)}`);
  const media = await getJson(
    `${base}/media?fields=id,caption,media_type,media_url,thumbnail_url,permalink,timestamp&limit=${MAX_ITEMS}&access_token=${encodeURIComponent(token)}`
  );

  await mkdir(IMG_DIR, { recursive: true });
  const items = [];
  for (const m of media.data || []) {
    const src = m.media_type === "VIDEO" ? m.thumbnail_url : m.media_url;
    if (!src || !/^\d+$/.test(m.id)) continue;
    const file = `${m.id}.jpg`;
    const dest = path.join(IMG_DIR, file);
    const have = await readFile(dest).then(() => true, () => false);
    if (!have) {
      const res = await fetch(src);
      if (!res.ok) { console.log(`Image ${m.id} failed: HTTP ${res.status}`); continue; }
      await writeFile(dest, Buffer.from(await res.arrayBuffer()));
    }
    const caption = (m.caption || "").replace(/\s+/g, " ").trim();
    items.push({
      id: m.id,
      type: m.media_type,
      permalink: m.permalink,
      timestamp: m.timestamp,
      caption: caption.length > 140 ? caption.slice(0, 140) + "…" : caption,
      image: `instagram/${file}`,
    });
  }

  const keep = new Set(items.map((it) => it.image.split("/")[1]));
  for (const f of await readdir(IMG_DIR)) {
    if (f.endsWith(".jpg") && !keep.has(f)) await unlink(path.join(IMG_DIR, f));
  }

  const prev = await readFile(JSON_PATH, "utf8").then(JSON.parse, () => ({}));
  const next = { username: me.username, items };
  if (JSON.stringify({ username: prev.username, items: prev.items }) === JSON.stringify(next)) {
    console.log("No new posts.");
    return;
  }
  await writeFile(JSON_PATH, JSON.stringify({ updatedAt: new Date().toISOString(), ...next }, null, 2) + "\n");
  console.log(`Saved ${items.length} posts from @${me.username}.`);
}

main().catch((e) => {
  console.error(`Instagram update failed: ${e.message}`);
  process.exit(1);
});
