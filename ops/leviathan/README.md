# Game Servers on Leviathan

What Leviathan needs for the Game Server panels (`src/services/gameServers.js`).
Run once, as allisteras, from this folder on Leviathan:

```sh
sudo install -o root -g root -m 755 gameserver /usr/local/bin/gameserver
sudo install -D -m 644 dragonwilds-on-demand.conf /etc/systemd/system/dragonwilds.service.d/on-demand.conf
sudo systemctl daemon-reload
sudo systemctl disable dragonwilds.service   # the bot starts it, not boot
gameserver dragonwilds status                # should print ActiveState=...
```

Leave `dragonwilds-restart.timer` alone: it runs `dragonwilds-safe-restart --if-running`,
so it only restarts Dragonwilds when it is already up.

Sheogorath runs as allisteras, who has passwordless sudo, so the script's
`sudo -n` works today. To narrow that later, run the bot as its own user and
give it only this:

```
sheogorath ALL=(root) NOPASSWD: /usr/local/bin/gameserver
```

To add another game: a `case` entry in `gameserver` (its unit, the log line that
means the world saved, how long to wait for it) and an entry under
`gameServers.games` in `config/guilds.json`.

## Sheogorath's own unit

`sheogorath.service` here is the copy of `/etc/systemd/system/sheogorath.service`.
It is ordered after `network-online.target`, so a reboot does not start him
before DNS is up:

```sh
sudo install -m 644 sheogorath.service /etc/systemd/system/sheogorath.service
sudo systemctl daemon-reload
```

## 7 Days to Die

Native Linux server (app 294420) in `/home/allisteras/7daystodie`, run as
`7daystodie.service` (not enabled). Saves live in `~/.local/share/7DaysToDie`.
In `serverconfig.xml`: ServerName and GameName Wabbajack, a generated
ServerPassword (handed out by Get password), 8 slots on Navezgane, a 2x
server (V3.4 sets 2x loot and XP through SandboxCode
AAAJABJACJADJARFASIBNCDAK in serverconfig.xml, the Adventurer preset
otherwise; the original file is kept as serverconfig.xml.default), and
TelnetEnabled true on port
8081 with an empty TelnetPassword, so its console only listens on localhost.
That console is how `gameserver 7daystodie stop` saves and shuts it down.
Friends outside the house need TCP+UDP 26900 and UDP 26901-26902 forwarded.

## Project Zomboid

Vanilla Build 42, native Linux (app 380870), for the friend group. The game is
in `/home/allisteras/zomboid-server`, and its world, settings and logs in
`/home/allisteras/zomboid-data` (`-cachedir`), run as `zomboid.service` (not
enabled). The first run was by hand, to make the admin account (its password is
in `~/zomboid-data/.admin-password`) and `Server/wabbajack.ini`. In that ini:
Public false, PublicName Wabbajack, 8 slots, UPnP off, a save every 10 minutes,
a generated Password (handed out by Get password) and a generated RCONPassword.
`gameserver zomboid stop` saves and quits it over RCON (`gameserver-rcon`).
Joins and leaves are read from `Logs/*_user.txt`, which the game names after
the minute it started. Friends outside the house need UDP 16261-16262 forwarded.

This has nothing to do with the old public, modded server (retired
2026-09-23): its save is in `~/backup-mirror/gameservers/zomboid`, and the
`zomboid-*` units and scripts on Leviathan are that server's, all disabled.

## Minecraft

Vanilla Java Edition, the official `server.jar` in `/home/allisteras/minecraft-server`
(its version is in `VERSION`), on `openjdk-25-jre-headless`, run as
`minecraft.service` (not enabled) with a 4 GB heap. It does not update itself.
`eula.txt` there says `eula=true`: Billy agreed to Mojang's EULA on 2026-12-18.
`gameserver minecraft stop` stops it over RCON, which saves the world. `server.properties`
turns the whitelist on, so nobody gets in until their name is added. People add
themselves with **Whitelist me** on the panel, which asks for the group password
in `~/minecraft-server/.join-password` (one line, mode 600; change it there).
By hand:

```sh
gameserver-rcon minecraft whitelist add SomeName   # while it is up
```

Friends outside the house need TCP 25565 forwarded. The old modded NeoForge
server's files are in `~/backups/gameservers-20261111.tar.zst`.

```sh
sudo install -m 644 zomboid.service minecraft.service /etc/systemd/system/
sudo install -o root -g root -m 755 gameserver gameserver-rcon /usr/local/bin/
sudo systemctl daemon-reload
```

## Enshrouded

Installed 2026-12-07 as a Windows build under Wine (app 2278520), in
`/home/allisteras/enshrouded`, with its own Wine prefix in
`/home/allisteras/.wine-enshrouded`:

```sh
~/steamcmd/steamcmd.sh +@sSteamCmdForcePlatformType windows +force_install_dir ~/enshrouded +login anonymous +app_update 2278520 validate +quit
WINEPREFIX=~/.wine-enshrouded WINEARCH=win64 WINEDEBUG=-all wineboot -i
sudo install -m 644 enshrouded.service /etc/systemd/system/enshrouded.service   # KillMode=mixed: see the unit
sudo systemctl daemon-reload            # not enabled: the bot starts it
```

`enshrouded_server.json` is written on the first run. It is named Wabbajack,
16 slots, and its user groups each have their own password. Only the Friend
group's is handed out (Get password, Wabba Gang only). The Admin one stays on
Leviathan. Friends outside the house need UDP 15637 forwarded to Leviathan.

## Firewall

Leviathan runs ufw, which only lets in ports it has rules for. Each game needs
its ports opened, and denied on Tailscale the way Dragonwilds' 7777/8888 are
(the deny goes above the tailnet allow, so `insert 1`):

```sh
# 7 Days to Die
sudo ufw insert 1 deny in on tailscale0 to any port 26900:26902 proto tcp comment '7 Days to Die: not over Tailscale'
sudo ufw insert 1 deny in on tailscale0 to any port 26900:26902 proto udp comment '7 Days to Die: not over Tailscale'
sudo ufw allow 26900:26902/tcp comment '7 Days to Die'
sudo ufw allow 26900:26902/udp comment '7 Days to Die'
# Enshrouded
sudo ufw insert 1 deny in on tailscale0 to any port 15637 proto udp comment 'Enshrouded: not over Tailscale'
sudo ufw allow 15637/udp comment 'Enshrouded'
# Project Zomboid
sudo ufw insert 1 deny in on tailscale0 to any port 16261:16262 proto udp comment 'Project Zomboid: not over Tailscale'
sudo ufw allow 16261:16262/udp comment 'Project Zomboid'
# Minecraft
sudo ufw insert 1 deny in on tailscale0 to any port 25565 proto tcp comment 'Minecraft: not over Tailscale'
sudo ufw allow 25565/tcp comment 'Minecraft'
sudo ufw status numbered
```

If friends can't connect, `sudo journalctl -k | grep 'UFW BLOCK'` shows what
is being dropped.
