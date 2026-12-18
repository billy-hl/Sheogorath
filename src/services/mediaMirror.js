'use strict';
const fs = require('fs');
const path = require('path');
const { promisify } = require('util');
const exec = promisify(require('child_process').exec);
const { GuildPremiumTier } = require('discord.js');
const { ignoreDeletion } = require('./deletions');

/**
 * The half of link mirroring that doesn't care where the media came from:
 * rate limiting, temp dirs, compressing to the guild's upload cap, posting,
 * and cleanup. Each site module (instagram.js, twitter.js) only knows how to
 * spot its links and get the files onto disk.
 */

const TEMP_DIR = path.join(__dirname, '..', '..', 'temp');

/**
 * Discord's per-message attachment cap, by boost tier.
 *
 * This used to be a flat 24MB, which was right back when unboosted guilds got
 * 25MB. Discord since cut the free tier to 10MB, so every reel between 10 and
 * 24MB sailed past the compression check and was then rejected on upload with
 * "Request entity too large" — the download worked, nothing was ever posted,
 * and the failure only showed up in the console.
 */
const UPLOAD_LIMIT_MB = {
  [GuildPremiumTier.None]: 10,
  [GuildPremiumTier.Tier1]: 10,
  [GuildPremiumTier.Tier2]: 50,
  [GuildPremiumTier.Tier3]: 100,
};

/**
 * Bytes we can actually spend on the file. The cap covers the whole multipart
 * body, not just the attachment, so keep half a megabyte back for the envelope
 * rather than aiming at the limit exactly and losing the odd upload to it.
 */
function uploadBudgetMB(guild) {
  const limit = UPLOAD_LIMIT_MB[guild?.premiumTier] || UPLOAD_LIMIT_MB[GuildPremiumTier.None];
  return limit - 0.5;
}

// Rate limit: max 3 downloads per channel per 60 seconds, shared across sites
// so posting a mix of reels and X clips can't double the load.
const channelCooldowns = new Map();
const MAX_DOWNLOADS = 3;
const COOLDOWN_MS = 60000;

function checkRateLimit(channelId) {
  const now = Date.now();
  if (!channelCooldowns.has(channelId)) channelCooldowns.set(channelId, []);
  const timestamps = channelCooldowns.get(channelId).filter(t => now - t < COOLDOWN_MS);
  channelCooldowns.set(channelId, timestamps);
  if (timestamps.length >= MAX_DOWNLOADS) return false;
  timestamps.push(now);
  return true;
}

// Give back the slot a download took. Most X links are text or photo posts
// with nothing to mirror; those shouldn't lock out the next real video.
function refundRateLimit(channelId) {
  channelCooldowns.get(channelId)?.pop();
}

const VIDEO_EXTS = ['.mp4', '.mov', '.webm', '.mkv'];
const IMAGE_EXTS = ['.jpg', '.jpeg', '.png', '.gif', '.webp'];

/**
 * Download and re-post each URL.
 *
 * `download(url, dir)` puts files in `dir` and returns an error string to
 * reply with when nothing landed, or null to skip the link silently.
 * `labels` is `{ video, photo }`, e.g. '🎬 Instagram video'.
 */
async function mirrorLinks(message, { tag, urls, labels, download }) {
  if (!fs.existsSync(TEMP_DIR)) fs.mkdirSync(TEMP_DIR, { recursive: true });

  // A message that is nothing but links is replaced: Sheogorath posts the
  // media himself, credits who shared it, and deletes the bare link. Only
  // when every link came through; otherwise the original stays.
  const replace = isOnlyLinks(message, urls);
  const post = replace ? creditedSender(message) : (payload) => message.reply(payload);
  let allPosted = true;

  for (const url of urls) {
    if (!checkRateLimit(message.channel.id)) {
      console.log(`[${tag}] Rate limit hit in channel ${message.channel.id} — skipping ${url}`);
      try { await message.reply('⏳ Download rate limit: max 3 per minute in this channel.'); } catch { /* ignore */ }
      return;
    }

    const dlDir = path.join(TEMP_DIR, `${tag.toLowerCase()}_${Date.now()}`);
    try {
      await message.channel.sendTyping();
      fs.mkdirSync(dlDir, { recursive: true });

      console.log(`[${tag}] Downloading: ${url}`);
      const failure = await download(url, dlDir);

      const files = fs.readdirSync(dlDir).map(f => path.join(dlDir, f));
      if (files.length === 0) {
        allPosted = false;
        if (failure === null) {
          refundRateLimit(message.channel.id);
        } else {
          try { await message.reply(failure || '❌ Nothing was downloaded from that link.'); } catch { /* ignore */ }
        }
        continue;
      }

      const sent = await postFiles(message, files, tag, labels, post, replace ? url : null);
      if (sent === 0) allPosted = false;
    } catch (error) {
      allPosted = false;
      console.error(`[${tag}] Unexpected error:`, error.message);
    } finally {
      fs.rmSync(dlDir, { recursive: true, force: true });
    }
  }

  if (replace && allPosted) {
    try {
      ignoreDeletion(message.id);
      await message.delete();
      console.log(`[${tag}] Replaced link-only message from ${message.author.username}`);
    } catch (err) {
      console.error(`[${tag}] Could not delete the original link message:`, err.message);
    }
  }
}

const URL_TOKEN = /^<?(https?:\/\/\S+?)>?$/i;

/** x.com and twitter.com are one site, and www./mobile./vm. don't matter. */
function siteOf(url) {
  try {
    const host = new URL(url).hostname.toLowerCase().replace(/^(?:www|mobile|m|vm|vt|old|new)\./, '');
    return host === 'twitter.com' ? 'x.com' : host;
  } catch {
    return null;
  }
}

/**
 * True when the message is only links to the site being mirrored: no words,
 * no attachments, and no link to anywhere else that deleting it would lose.
 */
function isOnlyLinks(message, urls) {
  if (message.attachments?.size) return false;
  const sites = new Set(urls.map(siteOf));
  const tokens = message.content.trim().split(/\s+/).filter(Boolean);
  return tokens.length > 0 && tokens.every((t) => {
    const m = t.match(URL_TOKEN);
    return m && sites.has(siteOf(m[1]));
  });
}

/**
 * Posts that stand in for a deleted message: sent to the channel (as a reply
 * to whatever the original replied to, if anything), naming the sharer
 * without pinging them.
 */
function creditedSender(message) {
  const replyTo = message.reference?.messageId;
  return (payload) => message.channel.send({
    ...payload,
    allowedMentions: { parse: [] },
    ...(replyTo ? { reply: { messageReference: replyTo, failIfNotExists: false } } : {}),
  });
}

async function postFiles(message, files, tag, labels, post, sourceUrl) {
  const budgetMB = uploadBudgetMB(message.guild);
  let sent = 0;

  for (const filePath of files) {
    const ext = path.extname(filePath).toLowerCase();
    const sizeMB = fs.statSync(filePath).size / (1024 * 1024);
    const isVideo = VIDEO_EXTS.includes(ext);
    const isImage = IMAGE_EXTS.includes(ext);

    if (!isVideo && !isImage) {
      console.log(`[${tag}] Skipping unknown file type: ${ext}`);
      continue;
    }

    let finalPath = filePath;

    if (sizeMB > budgetMB && isVideo) {
      const compressedPath = filePath.replace(ext, '_c.mp4');
      finalPath = await compressVideo(filePath, compressedPath, message, budgetMB, tag) || null;
      if (!finalPath) continue;
    } else if (sizeMB > budgetMB) {
      try {
        await message.reply(`❌ File too large to send (${sizeMB.toFixed(1)}MB, limit is ${budgetMB.toFixed(1)}MB here).`);
      } catch { /* ignore */ }
      continue;
    }

    let label = `${isVideo ? labels.video : labels.photo} from ${message.author}:`;
    if (sourceUrl) {
      // The original is about to go, so the link and (for an old message
      // being caught up on) when it was shared go with the media.
      const ageMs = Date.now() - message.createdTimestamp;
      const when = ageMs > 10 * 60 * 1000 ? ` <t:${Math.floor(message.createdTimestamp / 1000)}:R>` : '';
      label = `${isVideo ? labels.video : labels.photo} shared by ${message.author}${when} · <${sourceUrl}>`;
    }

    try {
      await post({ content: label, files: [finalPath] });
      sent++;
      console.log(`[${tag}] Sent ${isVideo ? 'video' : 'photo'}: ${path.basename(finalPath)}`);
    } catch (sendErr) {
      const finalSizeMB = fs.statSync(finalPath).size / (1024 * 1024);
      console.error(`[${tag}] Send failed (${finalSizeMB.toFixed(1)}MB):`, sendErr.message);
      // Say something in-channel. A silent console-only failure is how the
      // 24MB/10MB mismatch went unnoticed for weeks.
      try { await message.reply('❌ Grabbed that one, but Discord refused the upload.'); } catch { /* ignore */ }
    }
  }
  return sent;
}

async function compressVideo(inputPath, outputPath, message, budgetMB, tag) {
  try { await message.channel.send('⏳ Video is large, compressing...'); } catch { /* ignore */ }
  try {
    const { stdout: probeOut } = await exec(
      `ffprobe -v error -show_entries format=duration -of default=noprint_wrappers=1:nokey=1 "${inputPath}"`
    );
    const duration = parseFloat(probeOut.trim()) || 60;
    const targetSizeKbits = budgetMB * 8 * 1024;
    // A 10MB budget doesn't leave much for audio on a long reel; spend less on
    // it there so the video track keeps a usable share.
    const audioBitrate = budgetMB > 24 ? 128 : 96;
    const videoBitrate = Math.floor(targetSizeKbits / duration - audioBitrate);
    if (videoBitrate < 100) {
      try {
        await message.reply(`❌ Video is too long to compress under ${budgetMB.toFixed(1)}MB.`);
      } catch { /* ignore */ }
      return null;
    }
    // At the bitrates a 10MB budget implies, 720p just smears; drop to 480p
    // rather than spending every bit on blocking artifacts.
    const maxDim = videoBitrate < 600 ? [854, 480] : [1280, 720];
    await exec(
      `ffmpeg -i "${inputPath}" -b:v ${videoBitrate}k -b:a ${audioBitrate}k ` +
      `-vf "scale='min(${maxDim[0]},iw)':'min(${maxDim[1]},ih)':force_original_aspect_ratio=decrease,pad=ceil(iw/2)*2:ceil(ih/2)*2" ` +
      `-y "${outputPath}"`,
      { timeout: 120000 }
    );
    if (!fs.existsSync(outputPath)) return null;
    const compressedSizeMB = fs.statSync(outputPath).size / (1024 * 1024);
    if (compressedSizeMB > budgetMB) {
      try { await message.reply('❌ Video still too large after compression.'); } catch { /* ignore */ }
      return null;
    }
    return outputPath;
  } catch (err) {
    console.error(`[${tag}] Compression failed:`, err.message);
    return null;
  }
}

module.exports = { mirrorLinks, uploadBudgetMB };
