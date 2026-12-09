# vpnhop

MCP server that sends API calls through a VPN **without connecting your machine to the VPN**.
Each profile's VPN client runs in its own throwaway Docker container; requests run from inside it.

| VPN | Client in container | Auth |
|---|---|---|
| OpenVPN (incl. AWS Client VPN, OpenVPN Connect `.ovpn`) | `openvpn` 2.7 | certs, username/password |
| WireGuard | `wg-quick` (kernel, falls back to `wireguard-go`) | private key |
| Cisco AnyConnect / ocserv, GlobalProtect, Pulse/Ivanti, Juniper NC, Fortinet, F5, Array | `openconnect` | username/password, TOTP, cert pin |
| IPsec IKEv2 | strongSwan (`swanctl`) | EAP-MSCHAPv2, PSK |

Part of a suite with [keyhop](https://github.com/orimovo/keyhop) (the encrypted vault) and [hopsql](https://github.com/orimovo/hopsql) (databases). See [docs/suite.md](docs/suite.md).

## Save a profile once

```bash
vpnhop import                                  # lists OpenVPN Connect profiles, with the command to save each
vpnhop add aws ~/Downloads/aws.ovpn            # any .ovpn or WireGuard .conf
vpnhop add corp --type openconnect --server vpn.example.com --protocol gp --user me --totp
vpnhop list
```

- The profile file and its credentials are encrypted in keyhop (Touch ID). Referenced cert/key files and an `auth-user-pass` file are inlined first.
- `config.json` only gets names, settings and `{ "keyhop": "VPNHOP_AWS_CONFIG" }` references.
- Missing credentials are asked for in the terminal, with the input hidden. You can then delete the original file.
- Claude can save a profile from a file path with `save_profile`; you confirm with Touch ID. Claude never sees the contents.

## How it works

- No sudo, no host routes, no system VPN. Host traffic is never affected.
- When a tunnel starts, vpnhop fetches all of the profile's secrets from keyhop in one request, which takes one Touch ID tap. keyhop only answers the vpnhop install it pinned.
- Secrets can also come from `env`, `file` or `command` (e.g. `op read`).
- Either way, secrets reach the container as a tar on stdin: no host temp file, env var or bind mount.
- DNS is resolved inside the tunnel (pushed DNS, WireGuard `DNS=`, or `dns`/`searchDomains` overrides).
- Tunnels are shared and leased:
  - Every request or `vpnhop proxy` call extends the lease.
  - The container stops itself after `idleMinutes` without use.
  - Reusing a running tunnel needs no secrets, so no Touch ID.
- Other tools reach the VPN through `vpnhop proxy <p>`, a SOCKS5 proxy on `127.0.0.1`. hopsql uses it with `"vpn": {"provider": "vpnhop", "profile": "aws"}`.
- Client logs come back redacted, and only for tunnels this server started.

## Browser mode

Serve a tunnel on one fixed local port and choose which apps use it, instead of connecting the whole machine. See [docs/browser-mode.md](docs/browser-mode.md).

```bash
vpnhop expose aws                 # 127.0.0.1:1080, SOCKS5 and HTTP proxy on one port
vpnhop open chrome                # Chrome with its own profile, through the port
vpnhop open kubectl -- get pods   # any CLI, with proxy variables set
vpnhop switch vpn corp            # same port, different VPN
vpnhop stop
```

- Hosts in the profile's `allowHosts` go through the tunnel and the rest go direct (`--all` refuses them instead).
- The port closes itself when idle (30m), when the apps it opened have quit, or at a `--for` time limit.
- App profiles and adapters are extensible: an adapter is a JSON file in `~/.config/vpnhop/adapters/`. `vpnhop adapters new <name>` starts one.
- Sleep or a network change reconnects the tunnel and keeps the port (`browserMode.onSleep: "stop"` closes it instead).
- `vpnhop exposed` shows which processes are using the port.
- WireGuard and OpenConnect profiles can run without Docker (`"runtime": "userspace"`), for browser mode only.
- Run `vpnhop` on its own in a terminal for the menu.

## Tools

| Tool | Does |
|---|---|
| `list_profiles` | Profiles, type, allowed hosts, tunnel state |
| `http_request` | HTTP(S) via a profile; auto-connects |
| `session_profile` | Returns a profile's fingerprint and credential names for a Keyhop plan |
| `connect` / `disconnect` | Manual tunnel control |
| `save_profile` / `remove_profile` | Save a profile file into keyhop, or delete one (Touch ID) |
| `status` | State, plus the redacted client log |
| `refresh` | Same as `vpnhop refresh` |
| `expose` / `exposed` / `stop_exposing` | Browser mode: serve a tunnel on a local port, list exposures (with the processes using them), close one |
| `open_app` | Open a browser (GUI adapters only) through the port |

### Use VPNHop in a Keyhop plan

For a task with several requests or a mix of VPN and secret-backed local commands, ask your agent to use a single Keyhop plan. It calls VPNHop `session_profile` for each profile, includes its `profileHash` and `secretNames` in Keyhop's `vpn_http` steps, and submits the complete plan to Keyhop. Approve it once and authenticate once. Run the VPN steps through Keyhop's `run_session_step` so the pinned VPNHop install receives just the approved credentials.

This works with self-contained profiles using Keyhop-backed credentials, such as profiles saved by `vpnhop add`. Keyhop checks that the registration and credentials are current. VPNHop checks the profile fingerprint, enforces its `allowHosts`, and uses TLS verification for HTTPS. Each step makes one request and returns any redirect without following it. Existing tunnels retain their idle leases.

Update Keyhop and VPNHop together. The VPNHop installer re-pins the client, or run `vpnhop keyhop-register` from your terminal after updating. For Codex, register VPNHop with `codex mcp add vpnhop -- vpnhop serve` if it is not already configured.

## Install

Needs Docker Desktop (running) and Node.js 24+. One command installs and registers it with Claude Code:

```bash
curl -fsSL https://raw.githubusercontent.com/orimovo/vpnhop/main/scripts/install.sh | bash -s -- --claude
```

What the installer does:
- Installs into `~/.local/share/vpnhop`, with a `vpnhop` launcher in `~/.local/bin`. The launcher uses the Node it found at install time.
- Builds the VPN runtime image.
- Creates `~/.config/vpnhop/config.json` from the example if you don't have one. Edit it to add your VPNs.
- Starts the new version: servers on the old build are stopped, and Claude starts the new one when it reconnects.

Options:
- Pin a branch, tag or commit: `bash -s -- --claude <ref>`.
- An existing `vpnhop` entry stops the installer. `--force` replaces it.
- From a local checkout: `VPNHOP_SOURCE_DIR=~/Code/vpnhop bash scripts/install.sh --claude`.
- `VPNHOP_INSTALL_DIR` and `VPNHOP_BIN_DIR` choose other directories.

Start a new Claude session after installing.

**Windows** (PowerShell, no admin rights):

```powershell
& ([scriptblock]::Create((irm https://raw.githubusercontent.com/orimovo/vpnhop/main/scripts/install.ps1))) -Claude
```

It installs into `%LOCALAPPDATA%\vpnhop` with a `vpnhop.cmd` launcher in `%LOCALAPPDATA%\Programs\vpnhop`, and offers to add that folder to your PATH. keyhop is macOS only, so keep secrets in `env`, `file` or `command` refs on Windows; without Docker Desktop only userspace profiles work. `scripts/uninstall.ps1` removes it.

## Uninstall

```bash
curl -fsSL https://raw.githubusercontent.com/orimovo/vpnhop/main/scripts/uninstall.sh | bash
```

This removes:
- the Claude entry;
- running servers;
- tunnel containers and runtime images;
- the launcher and the install directory.

Your config is kept. Add `-s -- --purge` to delete `~/.config/vpnhop` as well.

## Command line

| Command | Does |
|---|---|
| `vpnhop` | Menu on a terminal; MCP server on stdio when Claude starts it |
| `vpnhop serve` | MCP server on stdio |
| `vpnhop expose [vpn]` / `stop` / `exposed` | Browser mode: serve a tunnel on `127.0.0.1:1080`, close it, list what is exposed. `--port`, `--for 2h`, `--all`, `--keep`, `--json` |
| `vpnhop open [app] [-- args]` | Launch an app or command through the port, exposing first if needed. `--vpn`, `--dry-run` |
| `vpnhop switch [vpn\|app] [name]` | Change the VPN behind the port, or the app `open` starts by default |
| `vpnhop apps [add\|remove]` / `adapters [new\|show]` | App profiles and your own adapters |
| `vpnhop about` / `version` | About this install; `version` piped prints `vpnhop <version>` |
| `vpnhop update` | Checks GitHub for a newer release and reruns the installer for it. `--check` only reports, `--yes` skips the prompt, `--json` for scripts |
| `vpnhop refresh` | Closes and restarts dangling instances (details below). macOS and Linux |
| `vpnhop add` / `import` / `remove` / `list [--json]` | Manage saved profiles (see above) |
| `vpnhop proxy <p> [--json]` | SOCKS5 proxy into the tunnel for other tools; extends the lease |
| `vpnhop keyhop-register` | Register this install with keyhop again (the installer does this) |
| `vpnhop status` | Every profile and its tunnel state, plus what is exposed. Piped or with `--json`, the same JSON as before |
| `vpnhop connect <p>` / `disconnect <p>` | Bring a tunnel up or down |
| `vpnhop get <p> <url>` | GET a URL through a tunnel |
| `vpnhop build` | Rebuild the runtime image |

What `vpnhop refresh` does:
- Running servers drop the secrets they cached.
- Servers older than the installed build, or orphaned by a closed client, are stopped. Claude restarts them on reconnect.
- Tunnels that are stopped, belong to a deleted profile, or were built from an older profile or image are removed. Healthy tunnels stay up.
- Old runtime images are removed.

**Releasing:** bump `version` in `package.json` and `src/version.ts`, then publish a `v<version>` GitHub release. `vpnhop update` picks it up.

## Config

`~/.config/vpnhop/config.json` (or `$VPNHOP_CONFIG`). See [examples/config.json](examples/config.json). Relative paths resolve against the config file's folder.

| Field | Applies to | Notes |
|---|---|---|
| `allowHosts` | all | `*`, exact host, `*.suffix`, IPv4 CIDR. Omit to allow any |
| `dns`, `searchDomains` | all | Override pushed DNS |
| `idleMinutes`, `connectTimeoutSeconds` | all | Also settable under `defaults` |
| secrets | all | `{ "keyhop": "NAME" }` (what `vpnhop add` writes), `{ "env": "X" }`, `{ "file": "path" }`, `{ "command": ["op","read","op://…"] }`. Literal values are rejected |
| `config` | openvpn, wireguard | A file path, or `{ "keyhop": "NAME" }` holding the whole file |
| `browserMode` | top level | `port`, `defaultVpn`, `defaultApp`, `route` (`split`/`all`), `idleMinutes`, `stopWhenAppsClose`, `onSleep` (`pause`/`stop`) |
| `runtime` | wireguard, openconnect | `docker` (default) or `userspace`: wireproxy / openconnect + ocproxy on your machine, browser mode only |
| `apps` | top level | App profiles: `adapter`, `vpn`, `command`, `vars`, `isolated`, `description` |

⚠️ For OpenVPN, external `ca`/`cert`/`key`/`tls-*` files are copied in, and host hook scripts (`up`, `down`, …) are dropped.

## Limits

- SAML / browser SSO VPNs (AWS Client VPN federated auth, Okta-fronted GlobalProtect) need a human in a browser, so they can't run headless.
- L2TP, PPTP and SSTP are not supported.
- Claude gets HTTP(S) only. Raw TCP goes through `vpnhop proxy`.
- ⚠️ Any local process can use a tunnel's SOCKS port, or the browser mode port, while it is up.
- ⚠️ Anything that can run `docker exec` can read a running tunnel's staged secrets. That includes Claude's shell.

## Develop

```bash
npm install
npm test            # unit
npm run test:e2e    # real WireGuard, OpenVPN and IPsec servers in Docker, a fake keyhop, SOCKS and leases
npm run typecheck
```
