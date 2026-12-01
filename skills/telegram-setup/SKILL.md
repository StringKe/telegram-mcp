---
name: telegram-setup
description: Install, log in and keep running the local telegram-mcp daemon that the telegram tools talk to. Use right after installing the telegram-mcp plugin, when a telegram tool fails with NOT_LOGGED_IN or cannot connect to 127.0.0.1:47101, after updating the plugin, or when the user asks to set up, log in to, restart or remove Telegram MCP.
---

# Set up telegram-mcp

The `telegram` MCP tools talk to a daemon on this machine at `http://127.0.0.1:47101`. The daemon logs in to the user's own Telegram account over MTProto and must run as a single process (two processes on one session get both kicked with `AUTH_KEY_DUPLICATED`). Do the steps in order, each once, and stop with the error if one fails. Never print or echo the API hash, the phone number or the session file.

## 1. Check what is already there

```
curl -fsS http://127.0.0.1:47101/health
```

- `"logged_in":true` and `"state":"ready"`: setup is done; go to step 7.
- Responds but not logged in: go to step 5.
- No response: continue.

## 2. Bun

`bun --version` must work (Bun 1.4 or newer). If it is missing, ask the user before installing it with the official installer from https://bun.sh.

## 3. Put the daemon in a stable place

The plugin directory `${CLAUDE_PLUGIN_ROOT}` changes on every plugin update and old copies get cleaned up, so the daemon runs from its own copy. If the user cloned the repository themselves and wants to run from the clone, use the clone as `APP` and skip the copy.

```
APP="$HOME/.local/share/telegram-mcp/app"
mkdir -p "$APP"
rsync -a --delete --exclude node_modules --exclude .git "${CLAUDE_PLUGIN_ROOT}/" "$APP/"
cd "$APP" && bun install --frozen-lockfile --production
```

## 4. API credentials

The daemon needs a Telegram API id and hash (one per user, from https://my.telegram.org -> API development tools). It reads `TELEGRAM_API_ID` / `TELEGRAM_API_HASH` from the environment, otherwise `~/.config/telegram-mcp/config.json` (`$TELEGRAM_CONFIG_DIR/config.json`).

If neither is present, ask the user to run this in their own terminal, which prompts for both and writes the file with mode 600:

```
cd ~/.local/share/telegram-mcp/app && bun run configure
```

If the user prefers to paste the two values into the chat instead, write `{"api_id": <number>, "api_hash": "<hash>"}` to that file yourself and `chmod 600` it. Never commit or log the values.

## 5. Log in

Login shows a QR code and may ask for the two-step verification password, so it needs the user's own terminal window (not the chat). If a daemon is already running, stop it first (`bun run service:uninstall`, or Ctrl-C on a foreground `bun run serve`). Ask the user to run:

```
cd ~/.local/share/telegram-mcp/app && bun run login
```

and scan the code in the phone app: Settings -> Devices -> Link Desktop Device. It prints the logged-in account when done. Wait for the user to confirm.

## 6. Run it in the background

- macOS: `cd "$APP" && bun run service:install` registers a launchd agent (`io.github.stringke.telegram-mcp`) that starts at login and restarts on exit, then waits for `/health`. Run it again after a plugin update (after step 3) or after upgrading Bun, since the agent stores the Bun path and the app directory.
- Linux and other systems: there is no service installer. Run `bun run serve` in a terminal multiplexer, or write a `systemd --user` unit whose `ExecStart` is `<bun path> src/main.ts` with `WorkingDirectory=$APP`.

Logs are in `~/.local/state/telegram-mcp/daemon.log`.

## 7. Verify

Call the `get_me` tool. If Claude Code still shows the server as failed, ask the user to reconnect it with `/mcp`. Report the account's display name and username only, never the phone number.

## Remove

`cd ~/.local/share/telegram-mcp/app && bun run service:uninstall` stops the agent. The login lives in `~/.local/state/telegram-mcp/user.session`; deleting that directory logs this device out locally (also end the session in Telegram: Settings -> Devices). Credentials are in `~/.config/telegram-mcp/`.
