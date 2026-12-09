import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { Config } from './config.ts';
import { PROFILE_NAME } from './config.ts';
import type { Keyhop } from './keyhop.ts';
import { removeProfile, saveProfile } from './profiles.ts';
import { RequestInput } from './request.ts';
import { sessionProfile } from './session.ts';
import type { Tunnels } from './tunnels.ts';
import { VERSION } from './version.ts';
import { spawn } from 'node:child_process';
import { loadAdapters, resolveApp } from './apps.ts';
import { selfArgv } from './exposure.ts';

/** Runs this vpnhop's own CLI with --json (no terminal, so it never prompts) and parses its answer. */
function cli(args: string[]): Promise<unknown> {
  const [node, script] = selfArgv();
  return new Promise((resolve, reject) => {
    const child = spawn(node!, [script!, ...args], { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, NO_COLOR: '1' } });
    let out = '';
    let err = '';
    child.stdout.on('data', (d: Buffer) => (out += d.toString()));
    child.stderr.on('data', (d: Buffer) => (err += d.toString()));
    child.once('error', reject);
    child.once('close', (code) => {
      if (code !== 0) return reject(new Error(err.trim().split('\n').slice(-5).join('\n') || `vpnhop ${args[0]} exited with ${code}`));
      try {
        resolve(JSON.parse(out.trim().split('\n').pop() ?? 'null'));
      } catch {
        resolve({ output: out.trim() });
      }
    });
  });
}

type ToolResult = { content: { type: 'text'; text: string }[]; isError?: boolean };

async function respond(work: () => Promise<unknown>): Promise<ToolResult> {
  try {
    return { content: [{ type: 'text', text: JSON.stringify(await work(), null, 2) }] };
  } catch (error) {
    return { content: [{ type: 'text', text: (error as Error).message }], isError: true };
  }
}

const profileName = z.string().min(1).describe('Profile name from list_profiles.');

export function createServer(tunnels: Tunnels, loadConfig: () => Config, onRefresh?: () => Promise<unknown>, keyhop?: Keyhop): McpServer {
  const server = new McpServer(
    { name: 'vpnhop', version: VERSION },
    {
      instructions:
        'vpnhop reaches APIs that sit behind a VPN without connecting this machine to it. Each profile runs ' +
        'its VPN (OpenVPN, WireGuard, OpenConnect/AnyConnect/GlobalProtect/Pulse/Fortinet/F5, IPsec IKEv2) ' +
        'inside its own Docker container. Call list_profiles, then http_request with a profile: it connects ' +
        'on demand, resolves DNS inside the tunnel, and stops after the profile is idle. Profiles are ' +
        'saved encrypted in keyhop (save_profile takes a file path; the user confirms with Touch ID). VPN ' +
        'credentials are never shown. Some profiles only allow certain hosts (allowHosts). For a Keyhop plan, ' +
        'call session_profile and copy its profileHash and secretNames into the vpn_http step in Keyhop open_session. ' +
        'Browser mode: expose serves a tunnel on a local port for the user\'s own apps, open_app starts a browser through it, ' +
        'exposed lists ports and stop_exposing closes them.',
    }
  );

  server.registerTool(
    'session_profile',
    {
      title: 'Prepare a VPN profile for a Keyhop plan',
      description:
        'Returns the profile fingerprint and secret names for a vpn_http step in Keyhop open_session. ' +
        'It does not start the VPN, unlock the vault or return secret values.',
      inputSchema: { profile: profileName },
      annotations: { readOnlyHint: true },
    },
    ({ profile }) => respond(async () => sessionProfile(loadConfig(), profile))
  );

  server.registerTool(
    'list_profiles',
    {
      title: 'List VPN profiles',
      description: 'Configured VPN profiles with their type, description, allowed hosts and whether each tunnel is up.',
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    () =>
      respond(async () => {
        const config = loadConfig();
        return { config: config.path, profiles: await tunnels.status() };
      })
  );

  server.registerTool(
    'connect',
    {
      title: 'Connect a VPN profile',
      description:
        'Starts the tunnel for a profile and waits until it is up (http_request also does this on demand). ' +
        'Reuses a running tunnel. On failure the error includes the redacted VPN client log.',
      inputSchema: { profile: profileName },
      annotations: { openWorldHint: true, idempotentHint: true },
    },
    ({ profile }) => respond(() => tunnels.connect(profile))
  );

  server.registerTool(
    'disconnect',
    {
      title: 'Disconnect a VPN profile',
      description: 'Stops and removes the tunnel container for a profile.',
      inputSchema: { profile: profileName },
      annotations: { destructiveHint: false, idempotentHint: true },
    },
    ({ profile }) => respond(() => tunnels.disconnect(profile))
  );

  server.registerTool(
    'status',
    {
      title: 'Tunnel status',
      description: 'State of one or all tunnels, optionally with the last lines of the (redacted) VPN client log.',
      inputSchema: {
        profile: profileName.optional(),
        logs: z.boolean().default(false).describe('Include the recent client log for tunnels this server started.'),
      },
      annotations: { readOnlyHint: true },
    },
    ({ profile, logs }) => respond(() => tunnels.status(profile, { logs }))
  );

  server.registerTool(
    'http_request',
    {
      title: 'HTTP request through a VPN',
      description:
        'Sends an HTTP(S) request from inside the profile\'s tunnel (connecting first if needed) and returns ' +
        'status, headers and body. Text bodies come back as utf8, binary as base64; bodies over maxBodyBytes ' +
        'are truncated. Redirects are not followed unless followRedirects is set.',
      inputSchema: RequestInput,
      annotations: { openWorldHint: true, destructiveHint: true },
    },
    (input) => respond(() => tunnels.request(input))
  );

  if (keyhop) {
    server.registerTool(
      'save_profile',
      {
        title: 'Save a VPN profile',
        description:
          'Saves a VPN profile from a file on this machine (.ovpn or WireGuard .conf) into the encrypted keyhop ' +
          'vault; the user confirms with Touch ID. Referenced cert/key files and an auth-user-pass file are ' +
          'inlined. You never see the contents. Profiles that need a password not in the file, or ' +
          'OpenConnect/IPsec profiles, must be added by the user in a terminal: vpnhop add.',
        inputSchema: {
          name: z.string().regex(PROFILE_NAME).describe('Profile name: lowercase letters, digits, - and _.'),
          file: z.string().min(1).describe('Absolute path to the .ovpn or WireGuard .conf file.'),
          type: z.enum(['openvpn', 'wireguard']).optional(),
          description: z.string().max(200).optional(),
          allowHosts: z.array(z.string()).optional().describe('Hosts http_request may reach through this profile.'),
        },
        annotations: { destructiveHint: false, openWorldHint: false },
      },
      (input) => respond(() => saveProfile(keyhop, input))
    );
    server.registerTool(
      'remove_profile',
      {
        title: 'Remove a VPN profile',
        description: 'Deletes a saved profile and its keyhop secrets (the user confirms with Touch ID), and stops its tunnel.',
        inputSchema: { profile: profileName },
        annotations: { destructiveHint: true, idempotentHint: true },
      },
      ({ profile }) =>
        respond(async () => {
          await tunnels.disconnect(profile).catch(() => {});
          return removeProfile(keyhop, loadConfig(), profile);
        })
    );
  }

  server.registerTool(
    'expose',
    {
      title: 'Expose a VPN on a local port (browser mode)',
      description:
        'Serves a profile\'s tunnel on 127.0.0.1 (default port 1080) as a SOCKS5 and HTTP proxy, so apps the user ' +
        'chooses can use the VPN. Hosts in allowHosts go through the VPN; others go direct (route "split") or are ' +
        'refused (route "all"). The port closes itself when idle, when apps it opened quit, or after forMinutes.',
      inputSchema: {
        profile: profileName,
        port: z.number().int().min(1024).max(65535).optional(),
        route: z.enum(['split', 'all']).optional(),
        forMinutes: z.number().int().min(1).max(24 * 60).optional().describe('Hard time limit.'),
      },
      annotations: { openWorldHint: true, idempotentHint: true },
    },
    ({ profile, port, route, forMinutes }) =>
      respond(() =>
        cli([
          'expose', profile, '--json',
          ...(port ? ['--port', String(port)] : []),
          ...(route ? [`--${route}`] : []),
          ...(forMinutes ? ['--for', `${forMinutes}m`] : []),
        ])
      )
  );

  server.registerTool(
    'exposed',
    {
      title: 'List exposed VPNs (browser mode)',
      description: 'Ports currently serving a tunnel, with their VPN, route, time limit, apps vpnhop opened, and the local processes connected.',
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    () => respond(() => cli(['exposed', '--json']))
  );

  server.registerTool(
    'stop_exposing',
    {
      title: 'Stop exposing a VPN (browser mode)',
      description: 'Closes the local port for one profile (or all). Apps using it lose VPN access; the tunnel itself stays until its lease runs out.',
      inputSchema: { profile: profileName.optional().describe('Omit to stop every exposed port.') },
      annotations: { destructiveHint: false, idempotentHint: true },
    },
    ({ profile }) => respond(() => cli(['stop', ...(profile ? [profile] : []), '--yes', '--json']))
  );

  server.registerTool(
    'open_app',
    {
      title: 'Open an app through the VPN (browser mode)',
      description:
        'Launches a desktop app (a browser app profile such as one from vpnhop apps, or chrome, edge, brave, firefox) ' +
        'through the exposed port, exposing it first if needed. Only apps that open a window: command-line tools are ' +
        'not run from here.',
      inputSchema: {
        app: z.string().regex(PROFILE_NAME).describe('App profile or known app name.'),
        profile: profileName.optional().describe('VPN profile; defaults to the app\'s own or browserMode.defaultVpn.'),
      },
      annotations: { openWorldHint: true },
    },
    ({ app, profile }) =>
      respond(async () => {
        const config = loadConfig();
        const resolved = resolveApp(config, app, { PATH: '' });
        const adapter = loadAdapters(config).get(resolved.profile.adapter);
        if (!adapter?.adapter.gui) throw new Error(`"${app}" isn't a desktop app (adapter ${resolved.profile.adapter}); open it from a terminal with vpnhop open ${app}`);
        return cli(['open', app, '--json', ...(profile ? ['--vpn', profile] : [])]);
      })
  );

  if (onRefresh)
    server.registerTool(
      'refresh',
      {
        title: 'Refresh vpnhop',
        description:
          'Recycles running vpnhop servers (cached secrets dropped), stops outdated or orphaned ones, and ' +
          'removes stopped, orphaned or outdated tunnel containers and old runtime images. Healthy tunnels ' +
          'stay up. Use after updating vpnhop or editing profiles; disconnect a stuck tunnel instead.',
        inputSchema: {},
        annotations: { destructiveHint: false, idempotentHint: true },
      },
      () => respond(onRefresh)
    );

  return server;
}
