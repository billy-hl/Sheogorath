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
