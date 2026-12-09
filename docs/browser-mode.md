# Browser mode

Browser mode serves a tunnel on one fixed local port, so individual apps use the VPN while the rest of your machine doesn't. The VPN client still runs in vpnhop's throwaway container. A small relay on `127.0.0.1:1080` speaks SOCKS5 and HTTP proxy on the same port and passes each connection into the tunnel.

```bash
vpnhop expose aws              # serve the aws tunnel on 127.0.0.1:1080
vpnhop open chrome             # Chrome with its own profile, through the port
vpnhop open curl -- -s https://wiki.internal/health
vpnhop switch vpn corp         # same port, now through corp; apps keep working
vpnhop stop                    # close the port now
```

Run `vpnhop` on its own for the menu.

## How traffic is routed

- **split** (default): hosts in the VPN profile's `allowHosts` go through the tunnel and everything else goes direct from your machine, so a work browser still loads public sites normally.
- **all** (`expose --all`): hosts in `allowHosts` go through the tunnel and other hosts are refused.
- A profile without `allowHosts` sends everything through the tunnel in either mode.
- Host names are passed to the tunnel unresolved (socks5h), so internal DNS is answered inside the VPN. `allowHosts` CIDRs match only when the app connects by IP address.
- Only TCP is carried. Browsers fall back from QUIC to TCP; the browser adapters turn QUIC off.

## When it switches off

The first of these rules to fire closes the port. The tunnel then stops itself when its normal lease (`idleMinutes`) runs out, so Claude can keep using it in the meantime.

| Rule | Default | Change with |
| --- | --- | --- |
| No connection for a while | 30 minutes | `browserMode.idleMinutes` |
| Every app started by `vpnhop open` has quit | On | `--keep` on `expose` or `open`, or `browserMode.stopWhenAppsClose: false` |
| Time limit | Off | `expose --for 2h` |
| By hand | | `vpnhop stop` |

Sleep and network changes: when the machine wakes or its network addresses change, the relay reconnects the tunnel and restarts the idle clock, so apps keep the same port. Set `browserMode.onSleep` to `"stop"` to close the port instead.

`vpnhop exposed` lists the processes connected to the port right now (lsof or ss; netstat on Windows), and `--json` includes them as `clients`.

Running apps keep the port up even when idle. `~/.local/state/vpnhop/exposed/history.log` records why each exposure stopped, and `<port>.log` beside it holds the relay's log.

## Apps

`vpnhop open <name>` looks for, in order:

1. an app profile in `config.json` (`apps`),
2. a known app: `chrome`, `chromium`, `edge`, `brave`, `firefox`, `ssh`,
3. any command on your `PATH`, run with proxy variables (the `env` adapter).

Arguments after `--` go to the app. `--dry-run` prints exactly what would run (command, environment, files) without starting a tunnel.

```bash
vpnhop apps add work-chrome --adapter chromium --vpn aws
vpnhop apps add work-edge --adapter chromium --vpn corp --app "Microsoft Edge"
vpnhop apps add kube --adapter env --vpn corp --command "kubectl --context prod"
vpnhop switch app work-chrome      # what `vpnhop open` starts with no name
```

Browsers get their own profile folder per app profile (`~/.local/share/vpnhop/apps/<name>`), so work cookies stay out of your everyday browser and the proxy flags apply even when the browser is already open. `--shared` on `apps add` shares one folder between app profiles with the same adapter.

## Your own adapters

An adapter is a JSON file in `~/.config/vpnhop/adapters/<name>.json` (beside `config.json`). The built-in adapters use the same format; `vpnhop adapters show chromium` prints one, and a file with a built-in's name replaces it.

```bash
vpnhop adapters new psql --cli            # or --gui, or --from=chromium to copy a built-in
vpnhop apps add db --adapter psql --vpn aws
vpnhop open db --dry-run -- -h db.internal
```

```json
{
  "description": "psql through the vpnhop port",
  "command": ["psql"],
  "env": { "PGSSLMODE": "require", "ALL_PROXY": "{socksh}" },
  "vars": { "note": "anything" }
}
```

| Field | Meaning |
| --- | --- |
| `command` | Program and args, or `{ "darwin": [...], "linux": [...] }`. An app profile's `command` replaces it. Without one, the app's name is the command |
| `args` | Added after the command, before arguments given after `--` |
| `env` | Added to the app's environment |
| `files` | `{ "<absolute path>": "<contents>" }`, written owner-only before launch. Paths usually start with `{profileDir}` |
| `gui` | `true` for long-running apps: vpnhop tracks them, and the port can close when they quit |
| `vars`, `platformVars` | Defaults for your own placeholders; an app profile's `vars` override them |

Placeholders, filled in every field: `{host}`, `{port}`, `{socks}` (`socks5://127.0.0.1:1080`), `{socksh}` (`socks5h://…`), `{http}` (`http://127.0.0.1:1080`), `{profileDir}`, `{name}`, `{vpn}`, `{vpnhop}` (a shell command that runs vpnhop, for hooks like ssh's `ProxyCommand`), plus any `vars`. Write `{{` for a literal brace. An unknown placeholder is an error that lists the known ones.

`vpnhop pipe [--proxy 127.0.0.1:1080] <host> <port>` connects stdin and stdout to a host through the port, for tools that take a proxy command.

## Without Docker

A WireGuard or OpenConnect profile with `"runtime": "userspace"` runs its client on your machine instead of in a container, for browser mode only (`connect` and `http_request` still need Docker):

- WireGuard uses [wireproxy](https://github.com/whyvl/wireproxy), which serves the tunnel as SOCKS5 without a network interface.
- OpenConnect uses `openconnect --script-tun` with [ocproxy](https://github.com/cernekee/ocproxy).

Neither needs admin rights. The secrets go to owner-only files in a private folder that is removed as soon as the client is up, never on the command line. vpnhop says how to install the binaries when they are missing.

## Windows

Browser mode works on Windows: state lives under `%LOCALAPPDATA%\vpnhop`, the Chrome-family and Firefox adapters use the Windows install paths (override with `--app` or `vars.winPath`), and an adapter's `command` can have a `win32` entry. keyhop is macOS only, so use `env`, `file` or `command` secrets.

## Limits

- ⚠️ Any local process can use the port while it is open. Chrome can't send SOCKS credentials, so the port has none; it listens on loopback only and closes itself when idle.
- Pages and cookies from one VPN stay in a browser after `switch vpn`; reload its tabs.
- Apps that ignore proxy settings (Node's built-in `fetch`, some Electron apps) need an adapter that configures them another way, or can't use browser mode.
- On Windows, `vpnhop refresh` doesn't recycle servers.
