'use strict';
/**
 * Game Servers: the games on Leviathan that people Start from a panel in
 * Discord, and that Sheogorath Stops on his own once they have been Idle for a
 * while (see CONTEXT.md for the words, docs/adr/0001 for why it goes through
 * one script).
 *
 * The panels sit in the guild's game-servers channel: what each game is doing,
 * who is on, when its Idle Stop is due, and the buttons. By default
 * (`panelStyle: "compact"`) that is one message with a small card per game;
 * `"cards"` is one big card per game instead. Anyone may
 * Start one or Keep it Up; a Creator may Stop one by hand, and only when it is
 * empty. Everything that happens on its own (it came up, it crashed, it is
 * about to be stopped, it was stopped) is a line under the panels, one per game
 * at most: a new line replaces the game's last one, and a line goes by itself
 * after 12 hours, so a quiet channel is just the panels. When a
 * role is set (`role` or `roleName`), only it and Creators can see the channel
 * or use any of it, from the panel or by asking him.
 *
 * Who is on comes from the game's own log, tailed every few seconds: one line
 * when a player joins and one when they leave. The log is rewritten each time
 * the game starts, so whatever it says is this run's truth, and after a restart
 * of the bot it is read again from the top.
 *
 * Idle time counts from the Start, from the last player leaving, or from the
 * last Keep Up, whichever is latest. The warning goes to whoever pressed Start,
 * Keep Up or Get password during this run: the log knows game names, not
 * Discord people, and those are the people who were here for it.
 *
 * Starting, stopping and asking after a game all go through
 * /usr/local/bin/gameserver, never systemctl directly, so his reach over
 * Leviathan can later be cut down to that one script.
 */
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const {
  ActionRowBuilder, ButtonBuilder, ButtonStyle, ChannelType, PermissionFlagsBits, MessageFlags,
  ContainerBuilder, TextDisplayBuilder, SeparatorBuilder, SeparatorSpacingSize, SectionBuilder,
} = require('discord.js');
const { guildIds, hasFeature, getGuildConfig, updateGuildConfig } = require('../config/guilds');
const { jsonFile } = require('../storage/jsonFile');
const { isAdmin } = require('../utils/permissions');
const { notifyOwner } = require('../utils/errorNotify');

const PREFIX = 'gs:';
const SCRIPT = process.env.GAMESERVER_SCRIPT || '/usr/local/bin/gameserver';
const TICK_MS = 15_000;
/** Up this long, and running, before it counts as online: the process is up well before the world is. */
const SETTLE_MS = 45_000;
const HOUR = 60 * 60 * 1000;
/** A line under the panels (up, stopped, crashed...) is taken down after this. The panels carry the state. */
const EVENT_TTL_MS = 12 * HOUR;
/** An Idle time for people: "30 minutes", "1 hour", "48 hours". */
const span = (h) => (h < 1 ? `${Math.round(h * 60)} minutes` : `${h} hour${h === 1 ? '' : 's'}`);
/** The panel card's edge: green up, amber on the way up or down, red failed, grey off. */
const COLOUR = { off: 0x747f8d, starting: 0xfaa61a, online: 0x3ba55c, stopping: 0xfaa61a, failed: 0xed4245 };

const store = jsonFile(path.join(__dirname, '../../data/game-servers.json'), { empty: () => ({ guilds: {} }) });

let client = null;
/** In memory only: where each game's log was read up to, and whether a script call is running. */
const live = new Map();

// ---------------------------------------------------------------------------
// Config and stored state
// ---------------------------------------------------------------------------

const configOf = (guildId) => (hasFeature(guildId, 'gameServers') ? getGuildConfig(guildId)?.gameServers : null);
const gameOf = (guildId, key) => configOf(guildId)?.games.find((g) => g.key === key) || null;

function blank() {
  return {
    want: 'off', status: 'off', messageId: null, startedBy: null, startedAt: null, upAt: null,
    idleSince: null, keepUpAt: null, players: {}, crew: [], warnedAt: null, warnMessageId: null,
    restarts: 0, failure: null, lastPlayer: null, eventMessageId: null, eventAt: null,
  };
}

function stateOf(guildId, key) {
  const g = store.read().guilds?.[guildId];
  return { ...blank(), ...(g?.games?.[key] || {}) };
}

/** Change one game's stored state. `change` gets the state and must not await. */
function edit(guildId, key, change) {
  return store.update((db) => {
    db.guilds = db.guilds || {};
    const g = (db.guilds[guildId] = db.guilds[guildId] || { games: {} });
    g.games = g.games || {};
    const st = (g.games[key] = { ...blank(), ...(g.games[key] || {}) });
    return change(st);
  });
}

/** The guild's own stored state: the compact panel's message and the style last drawn. */
function guildState(guildId) {
  const g = store.read().guilds?.[guildId] || {};
  return { panelMessageId: g.panelMessageId || null, panelStyle: g.panelStyle || null };
}

function editGuild(guildId, change) {
  return store.update((db) => {
    db.guilds = db.guilds || {};
    const g = (db.guilds[guildId] = db.guilds[guildId] || { games: {} });
    return change(g);
  });
}

const styleOf = (guildId) => configOf(guildId)?.panelStyle || 'compact';

function liveOf(guildId, key) {
  const id = `${guildId}:${key}`;
  if (!live.has(id)) live.set(id, { pos: null, ino: null, rest: '', busy: false, inactiveTicks: 0, activeSince: null });
  return live.get(id);
}

// ---------------------------------------------------------------------------
// Leviathan: the script, memory, the log
// ---------------------------------------------------------------------------

/**
 * Leviathan's public address, for people outside the house. Looked up on
 * startup and hourly; nothing is sent but the request itself. Kept in
 * data/game-servers.json too, so a failed lookup falls back to the last one.
 *
 * Leviathan's Pi-hole blocks most of the what's-my-IP sites, so the sources are tried
 * in order: ifconfig.me, then OpenDNS asked directly (which skips the Pi-hole),
 * then the rest.
 */
let publicIp = null;
const IPV4 = /^(25[0-5]|2[0-4]\d|1?\d?\d)(\.(25[0-5]|2[0-4]\d|1?\d?\d)){3}$/;

const viaHttp = (url) => async () => {
  const res = await fetch(url, { headers: { 'User-Agent': 'Sheogorath' }, signal: AbortSignal.timeout(5000) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return (await res.text()).trim();
};

async function viaOpenDns() {
  const resolver = new (require('dns').promises.Resolver)({ timeout: 5000, tries: 1 });
  resolver.setServers(['208.67.222.222', '208.67.220.220']);
  return (await resolver.resolve4('myip.opendns.com'))[0];
}

const IP_SOURCES = [
  ['ifconfig.me', viaHttp('https://ifconfig.me/ip')],
  ['OpenDNS', viaOpenDns],
  ['checkip.amazonaws.com', viaHttp('https://checkip.amazonaws.com')],
  ['icanhazip.com', viaHttp('https://icanhazip.com')],
  ['api.ipify.org', viaHttp('https://api.ipify.org')],
];

async function lookUpPublicIp() {
  const failures = [];
  for (const [name, ask] of IP_SOURCES) {
    try {
      const ip = String(await ask()).trim();
      if (!IPV4.test(ip)) throw new Error('not an IPv4 address');
      publicIp = ip;
      if (store.read().publicIp !== ip) store.update((db) => { db.publicIp = ip; });
      return publicIp;
    } catch (err) {
      failures.push(`${name}: ${err?.code || err?.message || err}`);
    }
  }
  publicIp = publicIp || store.read().publicIp || null;
  console.error(`[GameServers] Public IP lookup failed (${failures.join('; ')}); using ${publicIp ? 'the last known one' : 'nothing yet'}`);
  return publicIp;
}

function script(args, timeout = 15 * 60_000) {
  return new Promise((resolve, reject) => {
    execFile(SCRIPT, args, { timeout }, (err, stdout, stderr) => {
      if (err) reject(new Error((stderr || err.message).trim().split('\n').pop()));
      else resolve(String(stdout));
    });
  });
}

/** The unit's state, as the script reports it: ActiveState, SubState, Result, NRestarts. */
async function unitStatus(key) {
  const out = await script([key, 'status'], 20_000);
  const kv = Object.fromEntries(out.split('\n').filter((l) => l.includes('=')).map((l) => {
    const i = l.indexOf('=');
    return [l.slice(0, i), l.slice(i + 1)];
  }));
  return {
    active: kv.ActiveState || 'unknown',
    sub: kv.SubState || '',
    result: kv.Result || '',
    restarts: Number(kv.NRestarts) || 0,
  };
}

function freeMb() {
  try {
    const m = /MemAvailable:\s+(\d+)/.exec(fs.readFileSync('/proc/meminfo', 'utf8'));
    return m ? Math.round(Number(m[1]) / 1024) : null;
  } catch {
    return null;
  }
}

/** The biggest memory users, for saying why there is no room. */
function hogs() {
  return new Promise((resolve) => {
    execFile('ps', ['-eo', 'rss=,comm=', '--sort=-rss'], { timeout: 5000 }, (err, stdout) => {
      if (err) return resolve('');
      resolve(String(stdout).trim().split('\n').slice(0, 3)
        .map((l) => l.trim().split(/\s+/))
        .map(([rss, name]) => `${name} (${(Number(rss) / 1048576).toFixed(1)} GB)`)
        .join(', '));
    });
  });
}

/** Passwords never leave in a log line: the game writes the world password into its join lines. */
function scrub(line) {
  return String(line)
    .replace(/([?&]p=)[^?&\s]*/gi, '$1[hidden]')
    .replace(/(password\s*[=:]\s*)\S+/gi, '$1[hidden]');
}

/**
 * When a log line was written, from Unreal's stamp at its start
 * ([2026.12.03-20.56.28:444], in UTC), or now when it has none. Reading the
 * log again from the top after a restart of the bot must not restart anyone's
 * Idle time, so a leave counts from when it happened, not when it was read.
 */
function stampOf(line) {
  const m = /^\[(\d{4})\.(\d{2})\.(\d{2})-(\d{2})\.(\d{2})\.(\d{2})/.exec(line);
  if (!m) return Date.now();
  const t = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]);
  return Number.isFinite(t) && t <= Date.now() ? t : Date.now();
}

function readPassword(game) {
  if (!game.passwordFile) return null;
  try {
    const text = fs.readFileSync(game.passwordFile, 'utf8');
    if (game.passwordGroup) {
      const group = (JSON.parse(text).userGroups || []).find((g) => g.name === game.passwordGroup);
      return group?.password || null;
    }
    if (/\.xml$/i.test(game.passwordFile)) {
      // <property name="ServerPassword" value="..."/> (7 Days to Die)
      const x = new RegExp(`<property\\s+name="${game.passwordKey}"\\s+value="([^"]*)"`).exec(text);
      return x?.[1] || null;
    }
    const m = new RegExp(`^\\s*${game.passwordKey}\\s*=\\s*(.*)$`, 'm').exec(text);
    return m ? m[1].trim().replace(/^"(.*)"$/, '$1') : null;
  } catch {
    return null;
  }
}

function logTail(game, lines = 15) {
  try {
    const text = fs.readFileSync(game.log, 'utf8');
    return text.trimEnd().split('\n').slice(-lines).map(scrub).join('\n');
  } catch (err) {
    return `(could not read the log: ${err.message})`;
  }
}

/**
 * Read what the log has gained since last time, and apply joins and leaves.
 * A new file (the game rewrites it each start) is read from the top, and so is
 * the first read after the bot starts, so the player list is rebuilt either way.
 */
function readLog(guildId, game) {
  const lv = liveOf(guildId, game.key);
  let stat;
  try {
    stat = fs.statSync(game.log);
  } catch {
    return;
  }
  if (lv.ino !== stat.ino || lv.pos === null || stat.size < lv.pos) {
    const fresh = lv.ino !== null && lv.ino !== stat.ino;
    lv.ino = stat.ino;
    lv.pos = 0;
    lv.rest = '';
    lv.ready = false;
    // Lines already in the file happened before now, so they keep their own
    // times. Lines that arrive after this read happen as they are read.
    lv.catchingUp = true;
    // Read from the top, so the player list is rebuilt from what the log says.
    // A new file is a new run of the game: nobody carried over from the old one.
    edit(guildId, game.key, (st) => {
      const had = Object.keys(st.players).length;
      st.players = {};
      if (had && fresh) st.idleSince = Date.now();
    });
  }
  if (stat.size === lv.pos) return;

  let chunk;
  try {
    const fd = fs.openSync(game.log, 'r');
    const buf = Buffer.alloc(Math.min(stat.size - lv.pos, 8 * 1024 * 1024));
    const n = fs.readSync(fd, buf, 0, buf.length, lv.pos);
    fs.closeSync(fd);
    lv.pos += n;
    chunk = lv.rest + buf.slice(0, n).toString('utf8');
  } catch (err) {
    console.warn(`[GameServers] Could not read ${game.log}: ${err.message}`);
    return;
  }
  const lines = chunk.split('\n');
  lv.rest = lines.pop();
  const when = lv.catchingUp ? stampOf : () => Date.now();
  lv.catchingUp = false;

  const ready = game.ready ? new RegExp(game.ready) : null;
  const joined = game.joined ? new RegExp(game.joined) : null;
  const left = game.left ? new RegExp(game.left) : null;
  for (const line of lines) {
    if (ready?.test(line)) lv.ready = true;
    const j = joined?.exec(line);
    if (j) {
      edit(guildId, game.key, (st) => {
        st.players[j[1]] = j[2] || j[1];
        st.idleSince = null;
        st.lastPlayer = { name: j[2] || j[1], at: when(line) };
      });
      dropWarning(guildId, game.key).catch(() => {});
      continue;
    }
    const l = left?.exec(line);
    if (l) {
      edit(guildId, game.key, (st) => {
        delete st.players[l[1]];
        const at = when(line);
        st.lastPlayer = { name: l[2] || l[1], at };
        if (Object.keys(st.players).length === 0) st.idleSince = Math.max(at, st.upAt || 0);
      });
    }
  }
  // Empty, with no Idle time running (the list was just rebuilt, say): it starts now.
  edit(guildId, game.key, (st) => {
    if (st.status === 'online' && !Object.keys(st.players).length && !st.idleSince) st.idleSince = Date.now();
  });
}

// ---------------------------------------------------------------------------
// Who may use them
// ---------------------------------------------------------------------------

/** The role Game Servers are for, null when they are for everyone, or false when it is set but gone. */
function roleOf(guild) {
  const cfg = configOf(guild.id);
  if (!cfg || (!cfg.role && !cfg.roleName)) return null;
  const want = cfg.roleName?.toLowerCase();
  return guild.roles.cache.get(cfg.role)
    || (want && guild.roles.cache.find((r) => r.name.toLowerCase() === want))
    || false;
}

function allowed(member) {
  if (!member?.guild) return false;
  if (isAdmin(member)) return true;
  const role = roleOf(member.guild);
  if (role === null) return true;
  return !!role && member.roles.cache.has(role.id);
}

function refusal(guild) {
  const role = roleOf(guild);
  return role ? `Game Servers are for ${role.name}.` : 'Game Servers are not open to you here.';
}

/** Only the role (and Creators, who see everything) can see the channel; only he can write in it. */
function overwrites(guild) {
  const role = roleOf(guild);
  const quiet = [PermissionFlagsBits.SendMessages, PermissionFlagsBits.AddReactions,
    PermissionFlagsBits.CreatePublicThreads, PermissionFlagsBits.CreatePrivateThreads];
  const out = [
    { id: guild.roles.everyone.id, deny: role === null ? quiet : [PermissionFlagsBits.ViewChannel, ...quiet] },
    { id: client.user.id, allow: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages,
      PermissionFlagsBits.EmbedLinks, PermissionFlagsBits.ManageMessages, PermissionFlagsBits.ReadMessageHistory] },
  ];
  if (role) out.push({ id: role.id, allow: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.ReadMessageHistory], deny: quiet });
  if (role === false) console.warn(`[GameServers] ${guild.name}: the Game Server role is not there any more; only Creators can use them.`);
  return out;
}

// ---------------------------------------------------------------------------
// The channel and the panels
// ---------------------------------------------------------------------------

async function channelFor(guildId) {
  const cfg = configOf(guildId);
  if (!cfg || !client) return null;
  if (cfg.channel) {
    const ch = await client.channels.fetch(cfg.channel).catch(() => null);
    if (ch?.isTextBased?.()) {
      if (!permsSet.has(ch.id)) {
        // Once per run: brings a channel made before the role was set into line.
        permsSet.add(ch.id);
        await ch.permissionOverwrites.set(overwrites(ch.guild), 'Game Servers are for one role')
          .catch((err) => console.warn(`[GameServers] Could not set #${ch.name}'s permissions: ${err.message}`));
      }
      return ch;
    }
  }
  // No channel yet, or it was deleted: make it. Everyone reads, only he writes.
  const guild = await client.guilds.fetch(guildId).catch(() => null);
  if (!guild) return null;
  const ch = await guild.channels.create({
    name: cfg.channelName,
    type: ChannelType.GuildText,
    topic: 'Start a game server here. It stops by itself after a couple of days with nobody on.',
    permissionOverwrites: overwrites(guild),
    reason: 'Game Server panels',
  });
  updateGuildConfig(guildId, { gameServers: { channel: ch.id } });
  console.log(`[GameServers] Made #${ch.name} in ${guild.name}.`);
  return ch;
}

const ts = (ms) => `<t:${Math.floor(ms / 1000)}:R>`;

function idleBase(st) {
  return Math.max(st.idleSince || 0, st.keepUpAt || 0) || null;
}

function stopDue(game, st) {
  const base = idleBase(st);
  return base ? base + game.idleHours * HOUR : null;
}

/** How to join a game and its address, as the big card shows it and How to join replies with it. */
function joinLines(guildId, game) {
  const join = [];
  if (game.howToJoin) join.push('**How to join**', game.howToJoin);
  if (game.port) {
    const lan = configOf(guildId)?.lanAddress;
    const outside = publicIp || store.read().publicIp;
    join.push(`**Address:** at home ${lan ? `\`${lan}:${game.port}\`` : '(not set)'} · everyone else ${outside ? `\`${outside}:${game.port}\`` : '(looking it up)'}`);
    if (!game.directConnect) {
      join.push(`-# ${game.name} has no join-by-address, so search by name; the address is for reference.`);
    }
  }
  return join;
}

const plain = (name) => String(name).replace(/[*_`~|]/g, '');

/** One game's small card in the compact panel: a status line, a detail line, the main button beside them, and a row of the rest. */
function compactCard(guildId, game) {
  const st = stateOf(guildId, game.key);
  const names = Object.values(st.players);
  const rule = `stops ${span(game.idleHours)} after empty`;
  let status;
  let detail;
  switch (st.status) {
    case 'starting':
      status = '🟡 Starting';
      detail = `${st.startedBy ? `Asked for by <@${st.startedBy}> · ` : ''}takes a few minutes`;
      break;
    case 'online': {
      status = '🟢 Online';
      if (names.length) {
        const named = Object.entries(st.players).filter(([id, n]) => n !== id).map(([, n]) => plain(n));
        const who = named.length === names.length ? named.join(', ') : `${names.length} player${names.length === 1 ? '' : 's'}`;
        detail = `${who} on · ${rule}`;
      } else {
        const due = stopDue(game, st);
        detail = `Nobody on · ${due ? `stops by itself ${ts(due)}` : rule}`;
      }
      break;
    }
    case 'stopping':
      status = '🟠 Stopping';
      detail = 'Saving the world first';
      break;
    case 'failed':
      status = '🔴 Not running';
      detail = `${st.failure || 'something went wrong'} · press Start to try again`;
      break;
    default:
      status = '⚫ Off';
      detail = st.lastPlayer && !/^\d+$/.test(st.lastPlayer.name)
        ? `Last seen ${plain(st.lastPlayer.name)} ${ts(st.lastPlayer.at)} · ${rule}`
        : `Press Start · ${rule}`;
  }

  let main;
  if (st.status === 'online') {
    main = new ButtonBuilder().setCustomId(`${PREFIX}keep:${game.key}`).setLabel('Keep Up').setEmoji('⏳').setStyle(ButtonStyle.Primary);
  } else if (st.status === 'starting' || st.status === 'stopping') {
    // A disabled button still needs an id of its own; it is never pressed.
    main = new ButtonBuilder().setCustomId(`${PREFIX}busy:${game.key}`)
      .setLabel(st.status === 'starting' ? 'Starting…' : 'Stopping…').setStyle(ButtonStyle.Secondary).setDisabled(true);
  } else {
    main = new ButtonBuilder().setCustomId(`${PREFIX}start:${game.key}`).setLabel('Start').setEmoji('▶️').setStyle(ButtonStyle.Success);
  }

  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId(`${PREFIX}join:${game.key}`).setLabel('How to join').setEmoji('🧭').setStyle(ButtonStyle.Secondary),
  );
  if (game.passwordFile) {
    row.addComponents(new ButtonBuilder().setCustomId(`${PREFIX}pw:${game.key}`).setLabel('Get password').setEmoji('🔑').setStyle(ButtonStyle.Secondary));
  }
  if (st.status === 'online') {
    row.addComponents(
      new ButtonBuilder().setCustomId(`${PREFIX}restart:${game.key}`).setLabel('Restart').setEmoji('🔄').setStyle(ButtonStyle.Secondary),
      new ButtonBuilder().setCustomId(`${PREFIX}stop:${game.key}`).setLabel('Stop').setEmoji('⏹️')
        .setStyle(ButtonStyle.Secondary).setDisabled(names.length > 0),
    );
  }

  return new ContainerBuilder()
    .setAccentColor(COLOUR[st.status] ?? COLOUR.off)
    .addSectionComponents(new SectionBuilder()
      .addTextDisplayComponents(new TextDisplayBuilder().setContent(`**${game.name}** · ${status}\n-# ${detail}`))
      .setButtonAccessory(main))
    .addActionRowComponents(row);
}

/** Every component in a message, nested ones and accessories included: Discord allows 40. */
function countComponents(list) {
  let n = 0;
  for (const c of list) {
    n += 1;
    if (Array.isArray(c.components)) n += countComponents(c.components);
    if (c.accessory) n += countComponents([c.accessory]);
  }
  return n;
}
const MAX_COMPONENTS = 40;

/** The compact panel: one message, every game in config order, a header when it fits. */
function buildCompact(guildId) {
  const cards = (configOf(guildId)?.games || []).map((game) => compactCard(guildId, game));
  const header = new TextDisplayBuilder().setContent(
    "## Game servers\n-# Press a button to start one. Each stops by itself when nobody's on.");
  let components = [header, ...cards];
  if (countComponents(components.map((c) => c.toJSON())) > MAX_COMPONENTS) components = cards;
  const n = countComponents(components.map((c) => c.toJSON()));
  if (n > MAX_COMPONENTS) console.warn(`[GameServers] The compact panel needs ${n} components and Discord allows ${MAX_COMPONENTS}; use panelStyle "cards".`);
  return { components, flags: MessageFlags.IsComponentsV2, allowedMentions: { parse: [] } };
}

/**
 * A game's panel: one Components V2 card (a container whose edge colour is
 * its state) holding the status, how to join, the Idle rule and the buttons.
 * Sent with only components and the IsComponentsV2 flag, never content or
 * embeds, and with no mentions allowed so the names in it do not ping.
 */
function buildPanel(guildId, game) {
  const st = stateOf(guildId, game.key);
  const names = Object.values(st.players);
  const lines = [`## ${game.name}`];
  switch (st.status) {
    case 'starting':
      lines.push(`🟡 **Starting**${st.startedBy ? `, asked for by <@${st.startedBy}>` : ''}. It updates itself first, so give it a few minutes.`);
      break;
    case 'online':
      lines.push(`🟢 **Online** since ${ts(st.upAt || Date.now())}.`);
      if (names.length) {
        const named = Object.entries(st.players).filter(([id, n]) => n !== id).map(([, n]) => n.replace(/[*_`~|]/g, ''));
        lines.push(named.length === names.length
          ? `**On now (${names.length}):** ${named.join(', ')}`
          : `**On now:** ${names.length} player${names.length === 1 ? '' : 's'}`);
      }
      else {
        const due = stopDue(game, st);
        lines.push(`Nobody on.${due ? ` Stops by itself ${ts(due)} unless someone joins.` : ''}`);
      }
      break;
    case 'stopping':
      lines.push('🟠 **Stopping.** Waiting for the world to save first.');
      break;
    case 'failed':
      lines.push(`🔴 **Not running: ${st.failure || 'something went wrong'}.** Press Start to try again.`);
      break;
    default:
      lines.push('⚫ **Off.** Press Start and it will be up in a few minutes.');
  }
  if (st.lastPlayer && !names.length && !/^\d+$/.test(st.lastPlayer.name)) {
    lines.push(`Last seen: ${st.lastPlayer.name.replace(/[*_`~|]/g, '')}, ${ts(st.lastPlayer.at)}.`);
  }
  const join = joinLines(guildId, game);

  const up = st.status === 'online' || st.status === 'starting';
  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId(`${PREFIX}start:${game.key}`).setLabel('Start').setEmoji('▶️')
      .setStyle(ButtonStyle.Success).setDisabled(up || st.status === 'stopping'),
    new ButtonBuilder().setCustomId(`${PREFIX}keep:${game.key}`).setLabel('Keep Up').setEmoji('⏳')
      .setStyle(ButtonStyle.Primary).setDisabled(st.status !== 'online'),
    new ButtonBuilder().setCustomId(`${PREFIX}pw:${game.key}`).setLabel('Get password').setEmoji('🔑')
      .setStyle(ButtonStyle.Secondary).setDisabled(!game.passwordFile),
    new ButtonBuilder().setCustomId(`${PREFIX}stop:${game.key}`).setLabel('Stop').setEmoji('⏹️')
      .setStyle(ButtonStyle.Danger).setDisabled(st.status !== 'online' || names.length > 0),
  );
  if (st.status === 'online') {
    row.addComponents(new ButtonBuilder().setCustomId(`${PREFIX}restart:${game.key}`).setLabel('Restart').setEmoji('🔄')
      .setStyle(ButtonStyle.Secondary));
  }
  const card = new ContainerBuilder()
    .setAccentColor(COLOUR[st.status] ?? game.colour ?? COLOUR.off)
    .addTextDisplayComponents(new TextDisplayBuilder().setContent(lines.join('\n')));
  if (join.length) {
    card.addSeparatorComponents(new SeparatorBuilder().setDivider(true).setSpacing(SeparatorSpacingSize.Small))
      .addTextDisplayComponents(new TextDisplayBuilder().setContent(join.join('\n')));
  }
  card.addSeparatorComponents(new SeparatorBuilder().setDivider(true).setSpacing(SeparatorSpacingSize.Small))
    .addTextDisplayComponents(new TextDisplayBuilder().setContent(
      `-# It stops after ${span(game.idleHours)} with nobody on. Only a Creator can stop it sooner, and only when it is empty.`))
    .addActionRowComponents(row);
  return { components: [card], flags: MessageFlags.IsComponentsV2, allowedMentions: { parse: [] } };
}

/** Whether a stored panel is already a card; an old embed panel cannot be turned into one. */
const isCard = (msg) => Boolean(msg?.flags?.has(MessageFlags.IsComponentsV2));

const lastDrawn = new Map();
const permsSet = new Set();

/** Draw a game's panel: in the compact style, that is the one shared message, at most once every 2 seconds. */
function drawPanel(guildId, game) {
  return styleOf(guildId) === 'compact' ? requestCompact(guildId) : drawCard(guildId, game);
}

const COMPACT_GAP_MS = 2000;
const compact = new Map();

/**
 * Ask for the compact panel to be drawn. Asks that come in while one is
 * waiting share it, draws are at least 2 seconds apart, and never overlap (so
 * a first post cannot happen twice). Resolves once the draw is done.
 */
function requestCompact(guildId) {
  let c = compact.get(guildId);
  if (!c) compact.set(guildId, (c = { last: 0, pending: null, chain: Promise.resolve() }));
  if (c.pending) return c.pending;
  const wait = Math.max(0, c.last + COMPACT_GAP_MS - Date.now());
  c.pending = new Promise((resolve) => setTimeout(resolve, wait)).then(() => {
    c.pending = null;
    const run = c.chain.then(() => {
      c.last = Date.now();
      return drawCompact(guildId);
    });
    c.chain = run.catch(() => {});
    return run;
  });
  return c.pending;
}

async function drawCompact(guildId) {
  const ch = await channelFor(guildId);
  if (!ch) return;
  const payload = buildCompact(guildId);
  const key = JSON.stringify(payload.components.map((c) => c.toJSON()));
  const { panelMessageId } = guildState(guildId);
  if (panelMessageId) {
    if (lastDrawn.get(guildId) === key) return;
    const msg = await ch.messages.fetch(panelMessageId).catch(() => null);
    if (msg && isCard(msg)) {
      await msg.edit(payload);
      lastDrawn.set(guildId, key);
      return;
    }
  }
  const msg = await ch.send(payload);
  editGuild(guildId, (g) => { g.panelMessageId = msg.id; g.panelStyle = 'compact'; });
  lastDrawn.set(guildId, key);
}

async function drawCard(guildId, game) {
  const ch = await channelFor(guildId);
  if (!ch) return;
  const payload = buildPanel(guildId, game);
  const key = JSON.stringify(payload.components.map((c) => c.toJSON()));
  const id = `${guildId}:${game.key}`;
  const st = stateOf(guildId, game.key);
  if (st.messageId) {
    if (lastDrawn.get(id) === key) return;
    const msg = await ch.messages.fetch(st.messageId).catch(() => null);
    if (msg && isCard(msg)) {
      await msg.edit(payload);
      lastDrawn.set(id, key);
      return;
    }
  }
  const msg = await ch.send(payload);
  edit(guildId, game.key, (s) => { s.messageId = msg.id; });
  editGuild(guildId, (g) => { g.panelStyle = 'cards'; });
  lastDrawn.set(id, key);
}

/** Delete one of his messages in the channel; one that is already gone is fine. */
async function deleteMessage(guildId, messageId) {
  if (!messageId) return;
  const ch = await channelFor(guildId);
  if (!ch) return;
  await ch.messages.delete(messageId).catch((err) => {
    if (err?.code !== 10008) console.warn(`[GameServers] Could not delete a message: ${err.message}`);
  });
}

/**
 * Post a line about one game under the panels. Each game keeps only its
 * latest line: the one before is deleted first, so the channel stays the
 * panels plus at most one line per game. A ping still lands, because the new
 * line carries it.
 */
async function say(guildId, key, content, { ping = [], components = [] } = {}) {
  const ch = await channelFor(guildId);
  if (!ch) return null;
  const before = stateOf(guildId, key).eventMessageId;
  if (before) {
    edit(guildId, key, (s) => {
      if (s.eventMessageId === before) { s.eventMessageId = null; s.eventAt = null; }
      if (s.warnMessageId === before) s.warnMessageId = null;
    });
    await deleteMessage(guildId, before);
  }
  const msg = await ch.send({ content, components, allowedMentions: { users: ping } }).catch((err) => {
    console.warn(`[GameServers] Could not post: ${err.message}`);
    return null;
  });
  if (msg) edit(guildId, key, (s) => { s.eventMessageId = msg.id; s.eventAt = Date.now(); });
  return msg;
}

async function dropWarning(guildId, key) {
  const st = stateOf(guildId, key);
  if (!st.warnMessageId) return;
  edit(guildId, key, (s) => {
    if (s.eventMessageId === st.warnMessageId) { s.eventMessageId = null; s.eventAt = null; }
    s.warnMessageId = null;
    s.warnedAt = null;
  });
  await deleteMessage(guildId, st.warnMessageId);
}

/**
 * On startup, once: the panels are made to match the style in config. Panels
 * of the other style go, and so do old embed panels; when any go, every game's
 * line goes too, so the new panels are posted under nothing (a standing
 * warning stays). Returns the messages to delete once the new panels are up.
 */
async function settlePanels(guildId) {
  const ch = await channelFor(guildId);
  if (!ch) return [];
  const games = configOf(guildId)?.games || [];
  const style = styleOf(guildId);
  const gone = [];
  const { panelMessageId } = guildState(guildId);
  if (style === 'compact') {
    if (panelMessageId) {
      const msg = await ch.messages.fetch(panelMessageId).catch(() => null);
      if (msg && !isCard(msg)) gone.push(panelMessageId);
    }
    for (const game of games) {
      const id = stateOf(guildId, game.key).messageId;
      if (id) gone.push(id);
    }
  } else {
    if (panelMessageId) gone.push(panelMessageId);
    for (const game of games) {
      const id = stateOf(guildId, game.key).messageId;
      const msg = id && await ch.messages.fetch(id).catch(() => null);
      if (msg && !isCard(msg)) { gone.push(...games.map((g) => stateOf(guildId, g.key).messageId).filter(Boolean)); break; }
    }
  }
  if (!gone.length) return [];
  for (const game of games) {
    const st = stateOf(guildId, game.key);
    if (st.eventMessageId && st.eventMessageId !== st.warnMessageId) gone.push(st.eventMessageId);
    edit(guildId, game.key, (s) => {
      if (gone.includes(s.messageId)) s.messageId = null;
      if (s.eventMessageId !== s.warnMessageId) { s.eventMessageId = null; s.eventAt = null; }
    });
    lastDrawn.delete(`${guildId}:${game.key}`);
  }
  editGuild(guildId, (g) => { if (gone.includes(g.panelMessageId)) g.panelMessageId = null; });
  lastDrawn.delete(guildId);
  console.log(`[GameServers] Posting the panels again in the ${style} style.`);
  return [...new Set(gone)];
}

/** On the tick: a game's line goes once it is 12 hours old. A warning stays while it stands. */
async function expireEvent(guildId, key) {
  const st = stateOf(guildId, key);
  if (!st.eventMessageId || !st.eventAt || Date.now() - st.eventAt < EVENT_TTL_MS) return;
  if (st.eventMessageId === st.warnMessageId) return;
  edit(guildId, key, (s) => {
    if (s.eventMessageId === st.eventMessageId) { s.eventMessageId = null; s.eventAt = null; }
  });
  await deleteMessage(guildId, st.eventMessageId);
}

/**
 * On startup: anything of his in the channel's last 100 messages that is not
 * a panel or a game's current line goes. People's messages and Discord's own
 * are left alone.
 */
async function tidyChannel(guildId) {
  const ch = await channelFor(guildId);
  if (!ch || !client?.user) return;
  const keep = new Set([guildState(guildId).panelMessageId].filter(Boolean));
  for (const game of configOf(guildId)?.games || []) {
    const st = stateOf(guildId, game.key);
    for (const id of [st.messageId, st.eventMessageId, st.warnMessageId]) if (id) keep.add(id);
  }
  const recent = await ch.messages.fetch({ limit: 100 }).catch(() => null);
  if (!recent) return;
  const old = recent.filter((m) => m.author?.id === client.user.id && !m.system && !keep.has(m.id));
  if (!old.size) return;
  let deleted = 0;
  const bulk = await ch.bulkDelete(old, true).catch(() => null);
  if (bulk) deleted += bulk.size;
  for (const m of old.values()) {
    if (bulk?.has(m.id)) continue;
    if (await m.delete().then(() => true, (err) => err?.code === 10008)) deleted += 1;
  }
  console.log(`[GameServers] Tidied #${ch.name}: deleted ${deleted} old line${deleted === 1 ? '' : 's'}.`);
}

// ---------------------------------------------------------------------------
// Start, Keep Up, Stop
// ---------------------------------------------------------------------------

/**
 * Start a game. Returns what to tell the person who asked, and throws with a
 * plain reason when it cannot.
 */
async function start(guildId, key, userId) {
  const game = gameOf(guildId, key);
  if (!game) throw new Error(`there is no game server called "${key}" here`);
  const lv = liveOf(guildId, key);
  if (lv.busy) throw new Error(`${game.name} is already being started or stopped`);
  const st = stateOf(guildId, key);
  if (st.status === 'online') return `${game.name} is already up.`;
  if (st.status === 'starting') return `${game.name} is already starting.`;
  if (st.status === 'stopping') throw new Error(`${game.name} is in the middle of stopping. Try again in a few minutes`);

  const free = freeMb();
  if (free !== null && free < game.minFreeMb) {
    const who = await hogs();
    throw new Error(`Leviathan only has ${(free / 1024).toFixed(1)} GB free and ${game.name} needs about ${(game.minFreeMb / 1024).toFixed(1)} GB`
      + (who ? `. The biggest users right now: ${who}` : '') + '. A Creator can free some up from the dashboard');
  }

  lv.busy = true;
  try {
    const before = await unitStatus(key).catch(() => ({ restarts: 0 }));
    await script([key, 'start'], 60_000);
    const now = Date.now();
    edit(guildId, key, (s) => {
      Object.assign(s, {
        want: 'up', status: 'starting', startedBy: userId || null, startedAt: now, upAt: null,
        idleSince: null, keepUpAt: null, players: {}, crew: userId ? [userId] : [], warnedAt: null,
        warnMessageId: null, restarts: before.restarts || 0, failure: null,
      });
    });
    lv.activeSince = null;
    lv.pos = null;
  } finally {
    lv.busy = false;
  }
  await drawPanel(guildId, game).catch(() => {});
  return `Starting ${game.name}. It updates itself first, so it takes a few minutes. I will ping you here when it is up.`;
}

function addCrew(guildId, key, userId) {
  if (!userId) return;
  edit(guildId, key, (s) => { if (!s.crew.includes(userId)) s.crew.push(userId); });
}

async function stop(guildId, game, why) {
  const lv = liveOf(guildId, game.key);
  if (lv.busy) return;
  lv.busy = true;
  edit(guildId, game.key, (s) => { s.status = 'stopping'; s.want = 'off'; });
  await drawPanel(guildId, game).catch(() => {});
  try {
    await script([game.key, 'stop']);
    edit(guildId, game.key, (s) => {
      Object.assign(s, { status: 'off', players: {}, idleSince: null, keepUpAt: null, upAt: null, warnedAt: null });
    });
    await dropWarning(guildId, game.key);
    await say(guildId, game.key, `⏹️ **${game.name}** stopped: ${why}. Press Start on its panel to bring it back.`);
  } catch (err) {
    edit(guildId, game.key, (s) => { s.status = 'failed'; s.failure = 'it would not stop'; });
    notifyOwner(`⚠️ ${game.name} would not stop: ${err.message}`);
  } finally {
    lv.busy = false;
    await drawPanel(guildId, game).catch(() => {});
  }
}

/**
 * Restart: a safe Stop (the world saves first), then a Start (so SteamCMD
 * updates it). The run carries on: want stays 'up', the crew is kept, it is
 * not a crash, and the Idle time is reset as a Keep Up would.
 */
async function restart(guildId, game, userId) {
  const lv = liveOf(guildId, game.key);
  if (lv.busy) throw new Error(`${game.name} is already being started or stopped`);
  if (stateOf(guildId, game.key).status !== 'online') throw new Error(`${game.name} is not up`);
  lv.busy = true;
  edit(guildId, game.key, (s) => { s.status = 'stopping'; });
  addCrew(guildId, game.key, userId);
  await dropWarning(guildId, game.key);
  await drawPanel(guildId, game).catch(() => {});
  await say(guildId, game.key, `🔄 **${game.name}** is restarting, asked for by <@${userId}>. It saves, updates and comes back in a few minutes.`);
  let stopped = false;
  try {
    await script([game.key, 'stop']);
    stopped = true;
    const before = await unitStatus(game.key).catch(() => ({ restarts: 0 }));
    await script([game.key, 'start'], 60_000);
    const now = Date.now();
    edit(guildId, game.key, (s) => {
      Object.assign(s, {
        want: 'up', status: 'starting', startedBy: userId || s.startedBy, startedAt: now, upAt: null,
        idleSince: null, keepUpAt: now, players: {}, warnedAt: null, warnMessageId: null,
        restarts: before.restarts || 0, failure: null,
      });
    });
    lv.activeSince = null;
    lv.pos = null;
  } catch (err) {
    if (!stopped) {
      edit(guildId, game.key, (s) => { s.status = 'failed'; s.want = 'off'; s.failure = 'it would not stop for a restart'; });
      notifyOwner(`⚠️ ${game.name} would not stop for a restart: ${err.message}`);
    } else {
      lv.busy = false;
      await fail(guildId, game, `it stopped for a restart but would not start again (${err.message})`);
    }
  } finally {
    lv.busy = false;
    await drawPanel(guildId, game).catch(() => {});
  }
}

async function fail(guildId, game, reason) {
  edit(guildId, game.key, (s) => { s.status = 'failed'; s.want = 'off'; s.failure = reason; s.players = {}; });
  await dropWarning(guildId, game.key);
  await say(guildId, game.key, `🔴 **${game.name}** is down: ${reason}. I have told Billy. Press Start to try again.`);
  notifyOwner(`🔴 ${game.name} is down: ${reason}.\nLast lines of its log:\n\`\`\`\n${logTail(game).slice(-1700)}\n\`\`\``);
  await drawPanel(guildId, game).catch(() => {});
}

// ---------------------------------------------------------------------------
// The tick: what the unit is doing, who is on, and when to warn and stop
// ---------------------------------------------------------------------------

async function tick(guildId, game) {
  const lv = liveOf(guildId, game.key);
  if (lv.busy) return;
  let unit;
  try {
    unit = await unitStatus(game.key);
  } catch (err) {
    console.warn(`[GameServers] Could not ask after ${game.key}: ${err.message}`);
    return;
  }
  const now = Date.now();
  const running = unit.active === 'active' && unit.sub === 'running';
  if (running) lv.activeSince = lv.activeSince || now;
  else lv.activeSince = null;
  lv.inactiveTicks = unit.active === 'inactive' ? lv.inactiveTicks + 1 : 0;

  let st = stateOf(guildId, game.key);

  if (running || st.status === 'online') readLog(guildId, game);

  switch (st.status) {
    case 'starting':
      if (running && now - lv.activeSince >= SETTLE_MS && (!game.ready || lv.ready)) {
        edit(guildId, game.key, (s) => {
          s.status = 'online';
          s.upAt = now;
          // Kept when it is coming back after a restart of Leviathan: its Idle time carries on.
          if (!Object.keys(s.players).length) s.idleSince = s.idleSince || now;
        });
        await say(guildId, game.key, `🟢 **${game.name}** is up.`
          + (st.startedBy ? ` <@${st.startedBy}>, it's ready.` : ''), { ping: st.startedBy ? [st.startedBy] : [] });
      } else if (unit.active === 'failed') {
        await fail(guildId, game, 'it failed while starting');
      } else if (now - st.startedAt > game.startMinutes * 60_000) {
        await fail(guildId, game, `it was not up ${game.startMinutes} minutes after Start`);
      }
      break;

    case 'online':
      if (unit.active === 'failed') {
        await fail(guildId, game, 'it crashed again, so I have left it off');
        break;
      }
      if (unit.restarts > st.restarts) {
        edit(guildId, game.key, (s) => { s.restarts = unit.restarts; s.players = {}; s.idleSince = now; });
        await say(guildId, game.key, `⚠️ **${game.name}** crashed. It is restarting by itself, so give it a minute.`);
      }
      if (lv.inactiveTicks >= 2) {
        // Stopped, but not by him: by hand on Leviathan.
        edit(guildId, game.key, (s) => { Object.assign(s, { status: 'off', want: 'off', players: {}, upAt: null }); });
        await dropWarning(guildId, game.key);
        break;
      }
      st = stateOf(guildId, game.key);
      if (Object.keys(st.players).length === 0) {
        const due = stopDue(game, st);
        if (due && now >= due) {
          await stop(guildId, game, `nobody has been on for ${span(game.idleHours)}`);
          return;
        }
        if (due && game.warnHours > 0 && !st.warnedAt && now >= due - game.warnHours * HOUR) await warn(guildId, game, st, due);
      }
      break;

    default:
      // Off, failed or stopping: if it is running anyway, someone started it by
      // hand, so it is looked after like any other run.
      if (running && st.status !== 'stopping' && now - lv.activeSince >= SETTLE_MS) {
        edit(guildId, game.key, (s) => {
          Object.assign(s, { want: 'up', status: 'online', startedBy: null, startedAt: now, upAt: now,
            idleSince: now, keepUpAt: null, players: {}, crew: [], failure: null, restarts: unit.restarts });
        });
        liveOf(guildId, game.key).pos = null;
      }
  }
  await drawPanel(guildId, game).catch((err) => console.warn(`[GameServers] Could not draw ${game.key}: ${err.message}`));
}

async function warn(guildId, game, st, due) {
  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId(`${PREFIX}keep:${game.key}`).setLabel('Keep Up').setEmoji('⏳').setStyle(ButtonStyle.Primary),
  );
  const ping = st.crew.slice(0, 20);
  const msg = await say(guildId, game.key,
    `⏳ **${game.name}** stops ${ts(due)}: nobody has been on since ${ts(idleBase(st))}. `
    + 'Join it, or press Keep Up to give it another '
    + `${span(game.idleHours)}.${ping.length ? ` ${ping.map((id) => `<@${id}>`).join(' ')}` : ''}`,
    { ping, components: [row] });
  edit(guildId, game.key, (s) => { s.warnedAt = Date.now(); s.warnMessageId = msg?.id || null; });
}

/** On boot: anything that was up before Leviathan or the bot went down comes back up. */
async function restore(guildId, game) {
  const st = stateOf(guildId, game.key);
  if (st.want !== 'up') return;
  const unit = await unitStatus(game.key).catch(() => null);
  if (!unit || unit.active === 'active' || unit.active === 'activating') return;
  console.log(`[GameServers] ${game.key} was up before the restart; starting it again.`);
  // Its Idle time carries on: idleSince and keepUpAt are left as they were.
  const keep = { idleSince: st.idleSince, keepUpAt: st.keepUpAt, crew: st.crew, startedBy: st.startedBy };
  edit(guildId, game.key, (s) => { s.status = 'off'; });
  try {
    await start(guildId, game.key, st.startedBy);
    edit(guildId, game.key, (s) => { Object.assign(s, keep); });
  } catch (err) {
    await fail(guildId, game, `it could not come back after Leviathan restarted (${err.message})`);
  }
}

// ---------------------------------------------------------------------------
// Buttons
// ---------------------------------------------------------------------------

const isGameServerButton = (interaction) =>
  typeof interaction.customId === 'string' && interaction.customId.startsWith(PREFIX);

async function handleButton(interaction) {
  const [, action, key] = interaction.customId.split(':');
  const guildId = interaction.guild?.id;
  const game = guildId && gameOf(guildId, key);
  if (!game) {
    await interaction.reply({ content: 'That button is not wired to anything any more.', ephemeral: true });
    return;
  }
  const userId = interaction.user.id;

  if (!allowed(interaction.member)) {
    await interaction.reply({ content: refusal(interaction.guild), ephemeral: true });
    return;
  }

  if (action === 'start') {
    await interaction.deferReply({ ephemeral: true });
    try {
      await interaction.editReply(await start(guildId, key, userId));
    } catch (err) {
      await interaction.editReply(`Could not start ${game.name}: ${err.message}.`);
    }
    return;
  }

  if (action === 'keep') {
    const st = stateOf(guildId, key);
    if (st.status !== 'online') {
      await interaction.reply({ content: `${game.name} is not up, so there is nothing to keep up.`, ephemeral: true });
      return;
    }
    addCrew(guildId, key, userId);
    if (Object.keys(st.players).length) {
      await interaction.reply({ content: 'People are on it right now, so it is not going anywhere.', ephemeral: true });
      return;
    }
    edit(guildId, key, (s) => { s.keepUpAt = Date.now(); });
    await dropWarning(guildId, key);
    await drawPanel(guildId, game).catch(() => {});
    await interaction.reply({ content: `Done. ${game.name} stays up for another ${span(game.idleHours)} unless someone plays.`, ephemeral: true });
    return;
  }

  if (action === 'join') {
    const join = joinLines(guildId, game);
    await interaction.reply({
      content: join.length ? `**${game.name}**\n${join.join('\n')}` : `There are no join steps for ${game.name} yet.`,
      ephemeral: true,
    });
    return;
  }

  if (action === 'pw') {
    const pw = readPassword(game);
    addCrew(guildId, key, userId);
    await interaction.reply({
      content: pw ? `The ${game.name} password is ||${pw}||. Keep it in the group.` : `${game.name} has no password.`,
      ephemeral: true,
    });
    return;
  }

  if (action === 'stop') {
    if (!isAdmin(interaction.member)) {
      await interaction.reply({ content: `Only a Creator can stop ${game.name}. Otherwise it stops by itself after ${span(game.idleHours)} with nobody on.`, ephemeral: true });
      return;
    }
    const st = stateOf(guildId, key);
    if (st.status !== 'online') {
      await interaction.reply({ content: `${game.name} is not up.`, ephemeral: true });
      return;
    }
    if (Object.keys(st.players).length) {
      await interaction.reply({ content: `People are on ${game.name} right now, so it stays up.`, ephemeral: true });
      return;
    }
    await interaction.reply({ content: `Stopping ${game.name} once the world has saved. That can take up to 8 minutes.`, ephemeral: true });
    await stop(guildId, game, `<@${userId}> stopped it`);
    return;
  }

  if (action === 'restartno') {
    await interaction.update({ content: `Left ${game.name} running.`, components: [] });
    return;
  }

  if (action === 'restart' || action === 'restartyes') {
    const st = stateOf(guildId, key);
    if (st.status !== 'online') {
      const msg = { content: `${game.name} is not up, so there is nothing to restart. Press Start instead.`, components: [] };
      await (action === 'restartyes' ? interaction.update(msg) : interaction.reply({ ...msg, ephemeral: true }));
      return;
    }
    const n = Object.keys(st.players).length;
    if (action === 'restart' && n) {
      const row = new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId(`${PREFIX}restartyes:${key}`).setLabel('Restart anyway').setEmoji('🔄').setStyle(ButtonStyle.Danger),
        new ButtonBuilder().setCustomId(`${PREFIX}restartno:${key}`).setLabel('Cancel').setStyle(ButtonStyle.Secondary),
      );
      await interaction.reply({
        content: `${n} player${n === 1 ? ' is' : 's are'} on ${game.name} and will be kicked for a few minutes. Restart anyway?`,
        components: [row], ephemeral: true,
      });
      return;
    }
    const msg = { content: `Restarting ${game.name}: it saves, stops, updates and starts again. I will ping you here when it is up.`, components: [] };
    await (action === 'restartyes' ? interaction.update(msg) : interaction.reply({ ...msg, ephemeral: true }));
    try {
      await restart(guildId, game, userId);
    } catch (err) {
      await interaction.followUp({ content: `Could not restart ${game.name}: ${err.message}.`, ephemeral: true }).catch(() => {});
    }
    return;
  }

  await interaction.reply({ content: 'That button is not wired to anything any more.', ephemeral: true });
}

// ---------------------------------------------------------------------------
// From chat: [ACTION:gameserver:key]
// ---------------------------------------------------------------------------

async function startFromChat(guildId, key, requester) {
  if (requester && !allowed(requester)) throw new Error(refusal(requester.guild).replace(/\.$/, ''));
  const game = gameOf(guildId, String(key).trim().toLowerCase());
  if (!game) {
    const have = (configOf(guildId)?.games || []).map((g) => g.key).join(', ');
    throw new Error(`there is no game server called "${key}" here${have ? ` (there is ${have})` : ''}`);
  }
  return start(guildId, game.key, requester?.id || null);
}

/** What he can Start here, for his powers block. */
function gameKeys(guildId) {
  return (configOf(guildId)?.games || []).map((g) => g.key);
}

// ---------------------------------------------------------------------------

function startGameServers(discordClient) {
  client = discordClient;
  const guilds = guildIds().filter((id) => configOf(id)?.games.length);
  if (!guilds.length) return;

  if (guilds.some((id) => configOf(id).games.some((g) => g.port))) {
    lookUpPublicIp();
    setInterval(lookUpPublicIp, HOUR).unref();
  }

  (async () => {
    for (const guildId of guilds) {
      const gone = await settlePanels(guildId).catch((err) => {
        console.warn(`[GameServers] Could not check the panels: ${err?.message || err}`);
        return [];
      });
      for (const game of configOf(guildId).games) {
        try {
          await restore(guildId, game);
          await drawPanel(guildId, game);
        } catch (err) {
          console.error(`[GameServers] Could not set up ${game.key}: ${err?.message || err}`);
        }
      }
      for (const id of gone) await deleteMessage(guildId, id);
      await tidyChannel(guildId).catch((err) => console.warn(`[GameServers] Could not tidy the channel: ${err?.message || err}`));
    }
  })();

  let ticking = false;
  setInterval(async () => {
    if (ticking) return;
    ticking = true;
    try {
      for (const guildId of guilds) {
        for (const game of configOf(guildId)?.games || []) {
          await tick(guildId, game).catch((err) => console.error(`[GameServers] ${game.key}: ${err?.message || err}`));
          await expireEvent(guildId, game.key).catch(() => {});
        }
      }
    } finally {
      ticking = false;
    }
  }, TICK_MS).unref();
}

module.exports = {
  startGameServers, isGameServerButton, handleButton, startFromChat, gameKeys,
  // for tests
  scrub, buildPanel, buildCompact, countComponents, stopDue, tick, restore, stateOf, allowed,
};
