'use strict';
/**
 * The owner's DMs go to Leviathan.
 *
 * The bot's owner talks to his own assistant by DMing Sheogorath: each of his
 * DMs is handed to the dashboard API on this machine (POST /api/dm), and what
 * it answers is posted back. The thinking happens there, on Leviathan's own
 * model, with the words of the dashboard's command line ("journal: …", "add
 * lunch with Sam Thursday at noon", "undo", "brief me", "status") and the
 * dashboard's Sheogorath for anything else. The Grok persona never sees these
 * messages, so his money and journal stay in the house.
 *
 * A voice message is passed on as the link to its file and transcribed there.
 * Everyone else's DMs still go to dmRelay. The API's alerts (the Gmail sign-in,
 * the router's firmware) reach the owner too, but through Discord's REST API
 * with this bot's token, not through this process.
 */

const API = (process.env.LEVIATHAN_API_URL || 'http://127.0.0.1:3004').replace(/\/+$/, '');
/** A briefing is the day plus a news read from the model: it can take a while. */
const TIMEOUT_MS = 180_000;
const LIMIT = 2000;

function isOwnerDm(message) {
  return !message.guildId && !message.author.bot
    && Boolean(process.env.ADMIN_USER_ID) && message.author.id === process.env.ADMIN_USER_ID;
}

/** A voice message (or any audio file) in the DM: its link, for the API to fetch. */
function audioUrl(message) {
  const clip = message.attachments.find((a) => (a.contentType || '').startsWith('audio/'));
  return clip ? clip.url : null;
}

/** Text cut to Discord's limit, at a paragraph, line or space where it can be. */
function chunks(text, limit = LIMIT) {
  const out = [];
  let rest = String(text || '').trim();
  while (rest.length > limit) {
    let cut = ['\n\n', '\n', ' '].map((s) => rest.lastIndexOf(s, limit)).find((i) => i >= limit / 2);
    if (cut === undefined) cut = limit;
    out.push(rest.slice(0, cut).trimEnd());
    rest = rest.slice(cut).trimStart();
  }
  if (rest) out.push(rest);
  return out;
}

async function handleOwnerDm(message) {
  const text = (message.content || '').trim();
  const audio = audioUrl(message);
  if (!text && !audio) {
    if (message.attachments.size) await message.reply('Words or a voice message, please: I don’t read files here.').catch(() => {});
    return;
  }

  const channel = message.channel;
  await channel.sendTyping().catch(() => {});
  const typing = setInterval(() => channel.sendTyping().catch(() => {}), 8000);
  let replies;
  try {
    const r = await fetch(`${API}/api/dm`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text, audio_url: audio }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    replies = (await r.json()).replies || [];
  } catch (err) {
    console.error('[LeviathanDm] The API did not answer:', err?.message || err);
    const why = err?.name === 'TimeoutError' ? 'no answer in three minutes' : err?.message || String(err);
    replies = [`I can’t reach Leviathan right now (${why}).`];
  } finally {
    clearInterval(typing);
  }
  for (const reply of replies) {
    for (const part of chunks(reply)) {
      await channel.send({ content: part, allowedMentions: { parse: [] } });
    }
  }
}

module.exports = { isOwnerDm, handleOwnerDm, chunks };
