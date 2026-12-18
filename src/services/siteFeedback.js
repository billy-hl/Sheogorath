'use strict';
/**
 * The website's feedback form, in Discord. Grime & Punishment opens a short
 * questionnaire in the player's browser when they quit
 * (billymcallister.dev/grimeandpunishment); the page adds each answer to a
 * Firestore collection that nobody can read from the web. This watches that
 * collection and posts every new answer to the team's private channel within
 * a second of it being sent, so Billy and Fisher see feedback as it comes in.
 *
 * Billy wanted it instant. A Discord webhook in the page would have been, but
 * anyone reading the page could then post to the channel, so the secret (a
 * Firebase service-account key) stays here instead: config/firebase-key.json,
 * or the path in FIREBASE_KEY. Without the key this stays off and says so once.
 *
 * Config: `playtest.siteFeedback` {channel, collection}. The collection's
 * -test twin (the page's ?test answers) is watched too and marked [test]. The
 * newest answer posted is remembered in data/site-feedback.json, so answers
 * sent while the bot was down are posted when it comes back, and none twice.
 */
const fs = require('fs');
const path = require('path');
const { EmbedBuilder } = require('discord.js');
const { guildIds, getGuildConfig } = require('../config/guilds');

const STATE = path.join(__dirname, '..', '..', 'data', 'site-feedback.json');
const KEY = process.env.FIREBASE_KEY || path.join(__dirname, '..', '..', 'config', 'firebase-key.json');
const RUST = 0x8a3b22;
const LABELS = {
  pace: 'Days', difficulty: 'Difficulty', stopped: 'Stopped because',
  liked: 'Best bit', stuck: "Got stuck / didn't know what to do", change: 'Would change', contact: 'Discord name',
};
const GAME = { b: 'build', p: 'player', d: 'day', n: 'nights', c: 'crew', m: 'minutes', e: 'ending', h: '' };

const readState = () => { try { return JSON.parse(fs.readFileSync(STATE, 'utf8')); } catch { return {}; } };
const writeState = (s) => { try { fs.writeFileSync(STATE, JSON.stringify(s, null, 2)); } catch (err) { console.error('[SiteFeedback] state:', err.message); } };

/** "b=0.1.0 (abc) d=4 c=2 m=63 h=host" -> "build 0.1.0 (abc) · day 4 · crew 2 · minutes 63 · host". */
function gameLine(raw) {
  const out = [];
  for (const m of String(raw || '').matchAll(/(\w)=(.*?)(?= \w=|$)/g)) {
    const name = GAME[m[1]];
    if (name !== undefined && m[2]) out.push(name ? `${name} ${m[2]}` : m[2]);
  }
  return out.join(' · ');
}

/** The answer as one embed: what was given, empty ones left out. */
function embedFor(d, test, created) {
  const e = new EmbedBuilder().setColor(RUST).setTitle(`${test ? '[test] ' : ''}New feedback from the website`).setTimestamp(created);
  const fun = Number(d.fun) || 0;
  if (fun) e.addFields({ name: 'Fun', value: `${'★'.repeat(fun)}${'☆'.repeat(5 - fun)} (${fun}/5)`, inline: true });
  for (const k of ['pace', 'difficulty', 'stopped']) {
    if (d[k]) e.addFields({ name: LABELS[k], value: String(d[k]).slice(0, 100), inline: true });
  }
  for (const k of ['liked', 'stuck', 'change', 'contact']) {
    if (d[k]) e.addFields({ name: LABELS[k], value: String(d[k]).slice(0, 1024) });
  }
  const g = gameLine(d.game);
  e.setFooter({ text: g ? g.slice(0, 2000) : 'no game details (play stats off)' });
  return e;
}

/** Watch one collection; post what is newer than the last one posted. */
function watch(db, client, channelId, collection, test, state) {
  const key = collection;
  db.collection(collection).orderBy('__name__').onSnapshot(async (snap) => {
    const fresh = snap.docChanges()
      .filter((c) => c.type === 'added' && c.doc.createTime.toMillis() > state[key])
      .sort((a, b) => a.doc.createTime.toMillis() - b.doc.createTime.toMillis());
    if (!fresh.length) return;
    let channel;
    try { channel = await client.channels.fetch(channelId); } catch (err) {
      console.error(`[SiteFeedback] can't reach channel ${channelId}:`, err.message);
      return;
    }
    for (const c of fresh) {
      const t = c.doc.createTime.toMillis();
      try {
        await channel.send({ embeds: [embedFor(c.doc.data(), test, t)], allowedMentions: { parse: [] } });
        state[key] = Math.max(state[key] || 0, t);
        writeState(state);
      } catch (err) {
        console.error('[SiteFeedback] post failed:', err.message);
        return;   // (tried again at the next answer or restart)
      }
    }
  }, (err) => {   // (a new key's access can take minutes to arrive; a dropped link comes back)
    console.error(`[SiteFeedback] watching ${collection} stopped, trying again in a minute:`, err.message);
    setTimeout(() => watch(db, client, channelId, collection, test, state), 60 * 1000).unref?.();
  });
}

function startSiteFeedback(client) {
  const wanted = guildIds().map((id) => getGuildConfig(id)?.playtest?.siteFeedback).filter(Boolean);
  if (!wanted.length) return;
  if (!fs.existsSync(KEY)) {
    console.log(`[SiteFeedback] off: no Firebase key at ${KEY}`);
    return;
  }
  const { initializeApp, getApps, getApp, cert } = require('firebase-admin/app');
  const { getFirestore } = require('firebase-admin/firestore');
  const app = getApps().length ? getApp() : initializeApp({ credential: cert(require(KEY)) });
  const db = getFirestore(app);
  const state = readState();
  const now = Date.now();
  for (const sf of wanted) {
    for (const [col, test] of [[sf.collection, false], [`${sf.collection}-test`, true]]) {
      if (state[col] === undefined) state[col] = test ? now : 0;   // (first start: every real answer so far; tests from now)
      watch(db, client, sf.channel, col, test, state);
    }
  }
  writeState(state);
  console.log(`[SiteFeedback] watching ${wanted.map((s) => s.collection).join(', ')}`);
}

module.exports = { startSiteFeedback, gameLine, embedFor };
