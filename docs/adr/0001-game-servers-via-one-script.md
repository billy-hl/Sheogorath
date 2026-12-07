# Sheogorath controls Game Servers only through one script per game, even though he has full root

Sheogorath runs on Leviathan as `allisteras`, who has passwordless sudo for everything, so he has full root today. We decided to keep it that way for now, because moving the live bot to its own user means moving his files and service. But he starts and stops each Game Server only by calling one script, `/usr/local/bin/gameserver <game> start|stop|status`, never by running `systemctl` or `sudo` directly. Later we can move him to a `sheogorath` user with a sudoers rule that allows only that script, and his code won't have to change. We also considered going through the dashboard's root helper (`/levctl`), but rejected it because the bot would then depend on a second process for something it can do locally.

## Consequences

- The stop path waits for an autosave ("Save completed SUCCESSFULLY") before stopping, because a plain SIGTERM doesn't save a Dragonwilds world.
