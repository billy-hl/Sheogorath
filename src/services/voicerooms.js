'use strict';
/**
 * Voice rooms that exist only while someone is in them.
 *
 * Joining the lobby makes you a room and moves you into it; the room is deleted
 * when the last person leaves. Nothing is created by a command and nothing has
 * to be tidied up afterwards, which is the point — a server that makes rooms on
 * request accumulates dead ones nobody will admit to owning.
 *
 * Two things this has to survive:
 *
 *   A restart. Which channels are ours is kept in guild state rather than
 *   inferred from names, so a room made before a restart is still deleted when
 *   it empties, and a channel somebody else made that happens to look like ours
 *   is never touched. Rooms already empty at startup are swept then.
 *
 *   Somebody holding the join button down. Joining the lobby is free and
 *   repeatable, so without a cap it is a one-click way to fill the channel list
 *   and the audit log. Past their limit, a member is moved into a room they
 *   already own instead of getting another.
 *
 * The lobby itself is made at startup when the config names one (`lobbyName`)
 * that isn't there, and its ID is written back to config/guilds.json.
 */
const { ChannelType, OverwriteType, PermissionFlagsBits } = require('discord.js');
const { getGuildConfig, guildIds, updateGuildConfig } = require('../config/guilds');
const { getGuildState, setGuildState } = require('../storage/state');

const NAME_MAX = 100;
const UNKNOWN_CHANNEL = 10003;

// Members whose room is being made right now. Making one takes a few requests,
// and until it is in guild state the limits below can't see it.
const making = new Map(); // guildId -> Map of member ID to the room's name

const roomsFor = (guildId) => getGuildState(guildId).voiceRooms || {};

// Both read the state again each time: other rooms come and go while a request
// to Discord is in flight, and saving an older copy would forget them.
const remember = (guildId, channelId, ownerId) =>
  setGuildState(guildId, { voiceRooms: { ...roomsFor(guildId), [channelId]: ownerId } });
function forget(guildId, channelId) {
  const rooms = { ...roomsFor(guildId) };
  delete rooms[channelId];
  setGuildState(guildId, { voiceRooms: rooms });
}

const isEmpty = (channel) => channel.members.filter((m) => !m.user.bot).size === 0;

/**
 * Delete a room of ours. One that could not be deleted stays on the books, so
 * the next startup sweep tries again.
 */
async function remove(channel, reason) {
  try {
    await channel.delete(reason);
  } catch (err) {
    if (err?.code !== UNKNOWN_CHANNEL) {
      console.warn(`[VoiceRooms] ${channel.guild.name}: could not remove "${channel.name}": ${err?.message || err}`);
      return false;
    }
  }
  forget(channel.guild.id, channel.id);
  return true;
}

/**
 * The first of the guild's `names` that no voice channel has, so the first room
 * is always the first name. Past the end of the list, or without one, the
 * member's own name in `namePattern`.
 */
function nameFor(member, { names, namePattern: pattern }) {
  const taken = new Set([
    ...member.guild.channels.cache.filter((c) => c.type === ChannelType.GuildVoice).map((c) => c.name),
    ...(making.get(member.guild.id)?.values() || []),
  ].map((n) => n.toLowerCase()));
  const free = names.find((n) => !taken.has(n.toLowerCase()));
  if (free) return free;
  const raw = (pattern || "{user}'s room").replace('{user}', () => member.displayName);
  return raw.slice(0, NAME_MAX);
}

/**
 * Make a voice channel with exactly its category's permissions.
 *
 * Overwrites given at creation replace the category's instead of adding to
 * them, which would open a room to people the category shuts out (a Timeout
 * role, say). So none are given, and anything extra is added afterwards.
 */
async function createVoice(guild, name, parent, reason) {
  const channel = await guild.channels.create({
    name, type: ChannelType.GuildVoice, parent: parent || undefined, reason,
  });
  try {
    if (channel.permissionsLocked === false) await channel.lockPermissions();
  } catch (err) {
    await channel.delete('could not match the category\'s permissions').catch(() => {});
    throw err;
  }
  return channel;
}

/** Create a room for `member` and move them into it. */
async function spawn(member, cfg, name) {
  const guild = member.guild;
  const lobby = guild.channels.cache.get(cfg.lobby);
  const parent = cfg.category || lobby?.parentId || null;

  const channel = await createVoice(guild, name, parent,
    `voice room for ${member.user.username}`);
  remember(guild.id, channel.id, member.id);

  // Manage Channel on this one channel and nothing else: the owner can rename
  // it and set its user limit from Discord's own channel settings.
  const owns = await channel.permissionOverwrites.create(member.id,
    { ManageChannels: true }, { type: OverwriteType.Member, reason: 'their voice room' })
    .then(() => true, (err) => {
      console.warn(`[VoiceRooms] ${guild.name}: could not hand "${channel.name}" to its owner: ${err?.message || err}`);
      return false;
    });

  try {
    await member.voice.setChannel(channel);
  } catch {
    // They left the lobby before the room was ready. Nobody will ever leave
    // this room, so nothing else would delete it.
    if (isEmpty(channel)) await remove(channel, 'its owner left before it was ready');
    return;
  }
  console.log(`[VoiceRooms] ${guild.name}: made "${channel.name}" for ${member.user.username}.`);

  if (owns) {
    await channel.send({
      content: `<@${member.id}>, this room is yours. Edit the channel to rename it or set a user limit. It goes away when everyone leaves.`,
      allowedMentions: { parse: [] },
    }).catch(() => {});
  }
}

async function onVoiceStateUpdate(oldState, newState) {
  const guild = newState.guild || oldState.guild;

  // --- Someone left a room of ours: delete it once it is empty. ---
  // Before the config check, so switching the rooms off still clears them away.
  const left = oldState.channelId;
  if (left && left !== newState.channelId && roomsFor(guild.id)[left]) {
    const channel = guild.channels.cache.get(left);
    if (!channel) {
      forget(guild.id, left);
    } else if (isEmpty(channel) && await remove(channel, 'voice room empty')) {
      console.log(`[VoiceRooms] ${guild.name}: removed "${channel.name}".`);
    }
  }

  // --- Someone joined the lobby: give them a room. ---
  const cfg = getGuildConfig(guild.id)?.voiceRooms;
  // Mutes and deafens land here too; only arriving counts.
  if (!cfg?.lobby || newState.channelId !== cfg.lobby || left === cfg.lobby) return;
  const member = newState.member;
  if (!member || member.user.bot) return;

  if (!making.has(guild.id)) making.set(guild.id, new Map());
  const busy = making.get(guild.id);
  if (busy.has(member.id)) return;

  const live = Object.entries(roomsFor(guild.id)).filter(([id]) => guild.channels.cache.has(id));
  const mine = live.filter(([, ownerId]) => ownerId === member.id);

  if (mine.length >= cfg.maxPerUser) {
    // At their limit. Put them in one they already own rather than leaving them
    // sitting in the lobby wondering why nothing happened.
    const existing = guild.channels.cache.get(mine[0][0]);
    if (existing) await member.voice.setChannel(existing).catch(() => {});
    console.log(`[VoiceRooms] ${guild.name}: ${member.user.username} is at their room limit.`);
    return;
  }
  if (live.length + busy.size >= cfg.maxTotal) {
    console.warn(`[VoiceRooms] ${guild.name}: at ${cfg.maxTotal} rooms, refusing to make another.`);
    return;
  }

  const name = nameFor(member, cfg);
  busy.set(member.id, name);
  try {
    await spawn(member, cfg, name);
  } catch (err) {
    console.warn(`[VoiceRooms] ${guild.name}: could not make a room: ${err?.message || err}`);
  } finally {
    busy.delete(member.id);
  }
}

/** Make the lobby the config names, if it isn't there, and save its ID. */
async function ensureLobby(guild, cfg) {
  if (!cfg.lobbyName || (cfg.lobby && guild.channels.cache.has(cfg.lobby))) return;
  const parent = cfg.category || null;
  // One of that name already there is the one meant.
  const lobby = guild.channels.cache.find((c) => c.type === ChannelType.GuildVoice
      && c.name === cfg.lobbyName && (!parent || c.parentId === parent))
    || await createVoice(guild, cfg.lobbyName, parent, 'join this to get a voice room');
  updateGuildConfig(guild.id, { voiceRooms: { lobby: lobby.id } });
  console.log(`[VoiceRooms] ${guild.name}: the lobby is "${lobby.name}" (${lobby.id}).`);
}

/**
 * At startup: make a missing lobby, and delete rooms that emptied while the
 * bot was down.
 *
 * Without the second a room whose last occupant left during a restart is never
 * seen to empty, and stays forever.
 */
async function startVoiceRooms(client) {
  for (const guildId of guildIds()) {
    const cfg = getGuildConfig(guildId)?.voiceRooms;
    const rooms = Object.keys(roomsFor(guildId));
    if (!cfg && !rooms.length) continue;
    const guild = await client.guilds.fetch(guildId).catch(() => null);
    if (!guild) continue;
    // Without the real channel list every room and the lobby would look gone.
    const fetched = await guild.channels.fetch().catch(() => null);
    if (!fetched) {
      console.warn(`[VoiceRooms] ${guild.name}: could not read the channels, leaving the rooms alone.`);
      continue;
    }

    let removed = 0;
    for (const id of rooms) {
      const channel = guild.channels.cache.get(id);
      if (!channel) { forget(guildId, id); removed++; }
      else if (isEmpty(channel) && await remove(channel, 'voice room empty at startup')) removed++;
    }
    if (removed) console.log(`[VoiceRooms] ${guild.name}: swept ${removed} empty room(s) left from before.`);

    if (cfg) {
      await ensureLobby(guild, cfg).catch((err) =>
        console.warn(`[VoiceRooms] ${guild.name}: could not make the lobby: ${err?.message || err}`));
    }
  }
}

module.exports = { onVoiceStateUpdate, startVoiceRooms };
