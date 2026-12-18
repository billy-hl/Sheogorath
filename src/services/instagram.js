'use strict';
const fs = require('fs');
const path = require('path');
const { promisify } = require('util');
const exec = promisify(require('child_process').exec);
const { mirrorLinks } = require('./mediaMirror');

const COOKIES_FILE = path.join(__dirname, '..', '..', 'www.instagram.com_cookies.txt');

const POST_REGEX = /https?:\/\/(?:www\.)?instagram\.com\/(?:p|reel|reels|tv)\/([A-Za-z0-9_-]+)/i;
// The app's Share button now gives instagram.com/share/<code> (sometimes
// /share/reel/<code> or /share/p/<code>), which only redirects to the post.
// Discord shows no preview for these and they used to slip past the mirror.
const LINK_REGEX = /https?:\/\/(?:www\.)?instagram\.com\/(?:(?:p|reel|reels|tv)\/[A-Za-z0-9_-]+|share\/(?:(?:p|reel|reels|tv)\/)?[A-Za-z0-9_-]+)/gi;

/**
 * Download Instagram post (photo or video) using gallery-dl.
 */
async function handleInstagramLinks(message) {
  const matches = message.content.match(LINK_REGEX);
  if (!matches) return;

  console.log(`[Instagram] Detected ${matches.length} Instagram link(s) in message from ${message.author.username}`);

  await mirrorLinks(message, {
    tag: 'Instagram',
    urls: matches,
    labels: { video: '🎬 Instagram video', photo: '📸 Instagram photo' },
    download: downloadPost,
  });
}

/**
 * A share link is a redirect to the real post. Follow it once, without the
 * body, and keep only the /p/ or /reel/ URL it lands on.
 */
async function resolveShareLink(url) {
  if (!/\/share\//i.test(url)) return url;
  try {
    // A few hops: instagram.com without www first bounces to www.
    let current = url;
    for (let hop = 0; hop < 4; hop++) {
      const res = await fetch(current, {
        method: 'GET',
        redirect: 'manual',
        headers: { 'User-Agent': 'Mozilla/5.0' },
        signal: AbortSignal.timeout(10_000),
      });
      const location = res.headers.get('location');
      if (!location) break;
      current = new URL(location, current).href;
      const post = current.match(POST_REGEX);
      if (post) return post[0];
    }
    console.error(`[Instagram] Share link did not redirect to a post: ${url}`);
  } catch (err) {
    console.error(`[Instagram] Could not resolve share link ${url}:`, err.message);
  }
  return url;
}

async function downloadPost(url, dlDir) {
  const target = await resolveShareLink(url);
  const cookieArg = fs.existsSync(COOKIES_FILE) ? `--cookies "${COOKIES_FILE}"` : '';
  try {
    await exec(`gallery-dl ${cookieArg} -D "${dlDir}" "${target}"`, { timeout: 60000 });
  } catch (dlErr) {
    // gallery-dl may exit non-zero even on partial success; the caller checks
    // whether files landed and only uses this message if none did.
    console.error('[Instagram] gallery-dl failed:', dlErr.message.split('\n')[0]);
    return '❌ Instagram download failed — the post may be private or cookies need refreshing.';
  }
  return '❌ Nothing was downloaded from that Instagram link.';
}

module.exports = { handleInstagramLinks, resolveShareLink, LINK_REGEX };
