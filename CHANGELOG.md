# Changelog

## 0.4.2

- Let e2e runs share a Docker host instead of cancelling each other (#15)

## 0.4.1

- Fix doubled key presses in menus and getcwd noise on update (#12)

## 0.4.0

- **Browser mode.** `vpnhop expose` serves a tunnel on one fixed local port (`127.0.0.1:1080`, SOCKS5 and HTTP proxy), and `vpnhop open <app>` launches a browser or CLI through it. Hosts in `allowHosts` go through the VPN and the rest go direct, or are refused with `--all`.
  - The port closes itself when idle, when the apps it opened have quit, or at a `--for` time limit. `vpnhop stop` closes it by hand.
  - `vpnhop switch vpn <name>` changes the VPN behind the port without restarting apps; `switch app` sets the default app.
  - Built-in adapters for Chrome-family browsers, Firefox, any CLI that reads proxy variables, and ssh. Your own adapters are JSON files in `adapters/` beside `config.json` (`vpnhop adapters new`).
  - Sleep and network changes reconnect the tunnel behind the port (`browserMode.onSleep: "stop"` closes it instead). `vpnhop exposed` shows which processes use the port.
  - MCP tools `expose`, `exposed`, `stop_exposing` and `open_app` (browsers only).
- **No Docker for browser mode.** WireGuard and OpenConnect profiles with `"runtime": "userspace"` run wireproxy, or openconnect with ocproxy, on your machine without admin rights.
- **Windows.** `scripts/install.ps1` and `uninstall.ps1`, Windows paths for state, apps and browsers, and `vpnhop update` runs the PowerShell installer.
- **CLI standard.** `vpnhop` on a terminal opens a full-screen menu, with the vpnhop logo and its own product colours; `status` and `list` read better on a terminal. Piped output, and `vpnhop` started by Claude, are unchanged.

## 0.3.2

- Installs, update checks and links point at the repository's new home, `orimovo/vpnhop`. Nothing changes in how vpnhop works.

## 0.3.1

- The update check follows a repository that was renamed or moved to another owner (up to 3 redirects on the same host), so installed copies keep finding new releases.

## 0.3.0

- Use `session_profile` to prepare a VPNHop profile for a Keyhop plan. Approved HTTP requests use the same authenticated session as the other plan steps.
- Planned requests check the exact profile and approved credential names, enforce the host allowlist, verify TLS, and return redirects for review.
- Install Keyhop 0.10.0 or later and register the updated VPNHop install to use mixed plans.

## 0.2.0

- **Saved profiles, encrypted in keyhop.**
  - `vpnhop add`, `import` (OpenVPN Connect), `list` and `remove`, plus the MCP tools `save_profile` and `remove_profile`.
  - Profile files and credentials are stored in keyhop as `VPNHOP_<PROFILE>_*`. `config.json` keeps only `{ "keyhop": … }` references.
  - Fetching uses keyhop's suite client interface: one Touch ID per new tunnel. The installer registers vpnhop with keyhop.
- **`vpnhop proxy <p> --json`:** a SOCKS5 proxy (dante) on `127.0.0.1` for other tools. hopsql uses it as its `vpnhop` provider.
- ⚠️ **Tunnels are shared and leased.** They outlive the server that started them and stop themselves after `idleMinutes` idle. `refresh` keeps healthy tunnels.

## 0.1.0

- First release: OpenVPN, WireGuard, OpenConnect and IPsec IKEv2 profiles, each in its own Docker container.
- MCP tools: `http_request` (auto-connect), `list_profiles`, `connect`, `disconnect`, `status`, `refresh`.
- `allowHosts` is enforced on the normalised URL and re-checked on every redirect hop.
- `scripts/install.sh` / `scripts/uninstall.sh`: install to `~/.local/share/vpnhop` with a `~/.local/bin/vpnhop` launcher, and register with Claude Code via `--claude [--force]`.
- `vpnhop update` installs the latest GitHub release. `vpnhop refresh` recycles running servers, stops stale or orphaned ones, and removes dangling tunnels.
