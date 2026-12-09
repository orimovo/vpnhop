// Code synced from orimovo/standards@768f452e34d9 cli/ts/clikit by cli/sync.sh. DO NOT EDIT.

/**
 * The orimovo CLI standard's TypeScript kit (orimovo/standards cli/ts/clikit), a port of cli/go/clikit:
 * colour tokens, marks, spinners, the half-block logo, the menu header, the about screen,
 * and full-screen menus on the alternate screen. Follows cli/STANDARD.md.
 */
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';

export type RGB = [number, number, number];
const hex = (s: string): RGB => [0, 2, 4].map((i) => parseInt(s.replace('#', '').slice(i, i + 2), 16)) as RGB;

/** The standard's colour tokens (cli/palette.json). Use a token for its meaning. */
export const Palette = {
  accent: hex('22e0f2'),
  select: hex('7c3cff'),
  ok: hex('7ee0a1'),
  warn: hex('ffd166'),
  danger: hex('ff6f59'),
  muted: hex('6b73a3'),
  strong: hex('ffffff'),
};

/**
 * Product colours: each tool draws accent (progress, things you can type) and select (the
 * highlighted row) from its own brand, as listed under "brand" in cli/palette.json.
 * The status tokens (ok, warn, danger, muted, strong) stay the same across tools.
 */
export type Brand = { accent: string; select: string };
export function useBrand(b: Brand): void {
  Palette.accent = hex(b.accent);
  Palette.select = hex(b.select);
}

export type ColorLevel = 0 | 256 | 16777216;

export type Profile = {
  color: ColorLevel;
  unicode: boolean;
  /** stdout is a terminal: redraw lines in place. */
  tty: boolean;
  /** stdin and stdout are terminals: menus and prompts. */
  interactive: boolean;
  width: number;
  out: NodeJS.WriteStream;
};

/** Reads --plain / --no-color out of args and inspects the terminal and environment. */
export function detect(args: string[] = [], env: NodeJS.ProcessEnv = process.env, out: NodeJS.WriteStream = process.stdout): Profile {
  const take = (flag: string) => {
    const i = args.indexOf(flag);
    if (i >= 0) args.splice(i, 1);
    return i >= 0;
  };
  const plain = take('--plain');
  const noColor = take('--no-color');
  const outTTY = !!out.isTTY;
  const inTTY = !!process.stdin.isTTY;
  let color: ColorLevel = 256;
  const force = env.FORCE_COLOR ?? '';
  if (env.NO_COLOR) color = 0;
  else if (!outTTY && (force === '' || force === '0')) color = 0;
  else if (outTTY && env.TERM === 'dumb') color = 0;
  else if (['truecolor', '24bit'].includes((env.COLORTERM ?? '').toLowerCase()) || force === '3') color = 16777216;
  else if (['iTerm.app', 'WezTerm', 'vscode', 'ghostty'].includes(env.TERM_PROGRAM ?? '')) color = 16777216;
  if (plain || noColor) color = 0;
  const locale = env.LC_ALL || env.LC_CTYPE || env.LANG;
  const unicode = locale ? /UTF-?8/i.test(locale) : env.TERM !== 'linux';
  return { color, unicode, tty: outTTY && !plain, interactive: outTTY && inTTY && !plain, width: out.columns || 80, out };
}

function xterm256([r, g, b]: RGB): number {
  const steps = [0, 95, 135, 175, 215, 255];
  const near = (v: number) => steps.reduce((bi, s, i) => (Math.abs(v - s) < Math.abs(v - steps[bi]!) ? i : bi), 0);
  const [ri, gi, bi] = [near(r), near(g), near(b)];
  const dist = (x: number, y: number, z: number) => (r - x) ** 2 + (g - y) ** 2 + (b - z) ** 2;
  const cube = 16 + 36 * ri + 6 * gi + bi;
  const gIdx = Math.min(23, Math.max(0, Math.floor(((r + g + b) / 3 - 8) / 10)));
  const gv = 8 + gIdx * 10;
  return dist(gv, gv, gv) < dist(steps[ri]!, steps[gi]!, steps[bi]!) ? 232 + gIdx : cube;
}

const RESET = '\x1b[0m';
const fg = (p: Profile, c: RGB) => (p.color === 16777216 ? `\x1b[38;2;${c.join(';')}m` : p.color ? `\x1b[38;5;${xterm256(c)}m` : '');
const bg = (p: Profile, c: RGB) => (p.color === 16777216 ? `\x1b[48;2;${c.join(';')}m` : p.color ? `\x1b[48;5;${xterm256(c)}m` : '');

export const paint = (p: Profile, c: RGB, s: string) => (p.color && s ? fg(p, c) + s + RESET : s);
export const bold = (p: Profile, s: string) => (p.color && s ? `\x1b[1m${s}${RESET}` : s);
export const muted = (p: Profile, s: string) => paint(p, Palette.muted, s);
export const accent = (p: Profile, s: string) => paint(p, Palette.accent, s);
export const highlight = (p: Profile, s: string) => (p.color ? bg(p, Palette.select) + fg(p, Palette.strong) + s + RESET : s);

export type MarkKind = 'ok' | 'warn' | 'fail' | 'wait' | 'item' | 'pick';
export function mark(p: Profile, kind: MarkKind): string {
  const u = { ok: '✓', warn: '!', fail: '✗', wait: '…', item: '•', pick: '›' }[kind];
  const a = { ok: '+', warn: '!', fail: 'x', wait: '...', item: '*', pick: '>' }[kind];
  const c = { ok: Palette.ok, warn: Palette.warn, fail: Palette.danger, wait: Palette.muted, item: Palette.muted, pick: Palette.accent }[kind];
  return paint(p, c, p.unicode ? u : a);
}

/** Columns a string takes on screen, ignoring escape sequences. */
export const visibleWidth = (s: string) => [...s.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '')].length;
export const pad = (s: string, n: number) => s + ' '.repeat(Math.max(0, n - visibleWidth(s)));

/** Prints one line, indented two spaces. */
export const line = (p: Profile, s = ''): void => void p.out.write(s ? `  ${s}\n` : '\n');

/** A wait without a total: spinner with its reason on a terminal, the reason once otherwise. */
export function spinner(p: Profile, reason: string) {
  const frames = p.unicode ? '⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏' : '|/-\\';
  let i = 0;
  const draw = () => p.out.write(`\r\x1b[2K  ${accent(p, frames[i++ % frames.length]!)} ${reason}${muted(p, p.unicode ? '…' : '...')}`);
  let timer: NodeJS.Timeout | undefined;
  if (p.tty) {
    draw();
    timer = setInterval(draw, 80);
  } else p.out.write(`  ${reason}...\n`);
  const end = (kind: MarkKind, text: string) => {
    if (timer) clearInterval(timer);
    timer = undefined;
    p.out.write(`${p.tty ? '\r\x1b[2K' : ''}  ${mark(p, kind)} ${text}\n`);
  };
  return { done: (text: string) => end('ok', text), warn: (text: string) => end('warn', text), fail: (text: string) => end('fail', text) };
}

type Grid = { name: string; width: number; height: number; rows: string[] };
const logoCache = new Map<string, Grid | null>();
function loadLogo(name: string, width: number): Grid | null {
  const key = `${name}-${width}`;
  if (!logoCache.has(key)) {
    // ./logos in a synced copy; ../../logos in orimovo/standards itself.
    let grid: Grid | null = null;
    for (const dir of ['./logos/', '../../logos/']) {
      try {
        grid = JSON.parse(readFileSync(new URL(`${dir}${key}.json`, import.meta.url), 'utf8')) as Grid;
        break;
      } catch {}
    }
    logoCache.set(key, grid);
  }
  return logoCache.get(key)!;
}

/** A logo from cli/logos drawn with half blocks, two pixel rows per line. Empty without colour or UTF-8. */
export function logoLines(p: Profile, name: string, width: number): string[] {
  const g = loadLogo(name, width);
  if (!g || !p.color || !p.unicode) return [];
  const px = g.rows.map((r) => r.split(' ').map((c) => (c === '-' ? null : hex(c))));
  const out: string[] = [];
  for (let y = 0; y < g.height; y += 2) {
    let s = '';
    for (let x = 0; x < g.width; x++) {
      const t = px[y]![x] ?? null;
      const u = px[y + 1]![x] ?? null;
      if (!t && !u) s += ' ';
      else if (t && u && t.join() === u.join()) s += fg(p, t) + '█' + RESET;
      else if (t && u) s += fg(p, t) + bg(p, u) + '▀' + RESET;
      else if (t) s += fg(p, t) + '▀' + RESET;
      else s += fg(p, u!) + '▄' + RESET;
    }
    out.push(s.replace(/ +$/, ''));
  }
  return out;
}

/** Puts text to the right of art, vertically centred, gap spaces between. */
export function beside(art: string[], width: number, gap: number, text: string[]): string[] {
  if (!art.length) return text;
  const top = Math.max(0, Math.floor((art.length - text.length) / 2));
  return Array.from({ length: Math.max(art.length, text.length) }, (_, i) => {
    const a = art[i] ?? '';
    const t = text[i - top] ?? '';
    return t ? a + ' '.repeat(Math.max(0, width - visibleWidth(a)) + gap) + t : a;
  });
}

export type Product = { name: string; version: string; tagline?: string; logo?: string };

/** The menu header: small logo, name and version, a status line, and the Part of Orimovo line. */
export function headerLines(p: Profile, prod: Product, status: string, compact = false): string[] {
  const title = `${bold(p, prod.name)} ${muted(p, prod.version)}`;
  if (compact) return [`  ${title}${status ? `  ${status}` : ''}`];
  const text = [title, ...(status ? [status] : [])];
  const art = prod.logo ? logoLines(p, prod.logo, 14) : [];
  if (!art.length) return [...text, muted(p, 'Part of Orimovo')].map((t) => `  ${t}`);
  return beside(art, 14, 3, [...text, '', `${muted(p, 'Part of ')}${bold(p, 'Orimovo')}`]).map((l) => `  ${l}`);
}

/** The about screen: large logo, name and version, tagline, facts, then the small Orimovo credit. */
export function about(p: Profile, prod: Product, facts: [string, string][]): void {
  const art = prod.logo ? logoLines(p, prod.logo, 24) : [];
  if (art.length) {
    line(p);
    for (const l of art) line(p, l);
  }
  line(p);
  line(p, `${bold(p, prod.name)} ${accent(p, prod.version)}`);
  if (prod.tagline) line(p, prod.tagline);
  const w = Math.max(0, ...facts.map(([k]) => k.length));
  if (facts.length) line(p);
  for (const [k, v] of facts) line(p, `${muted(p, pad(k, w))}  ${v}`);
  line(p);
  const credit = [`${muted(p, 'Part of ')}${bold(p, 'Orimovo')}`, muted(p, 'github.com/orimovo')];
  for (const l of beside(logoLines(p, 'orimovo', 10), 10, 3, credit)) line(p, l);
}

/** Asks yes/no. `def` is what Enter means. Needs an interactive profile. */
export async function confirm(p: Profile, question: string, def: boolean): Promise<boolean> {
  const { createInterface } = await import('node:readline/promises');
  const rl = createInterface({ input: process.stdin, output: p.out });
  try {
    const a = (await rl.question(`  ${question} ${muted(p, def ? '[Y/n]' : '[y/N]')} `)).trim().toLowerCase();
    return a ? a === 'y' || a === 'yes' : def;
  } finally {
    rl.close();
  }
}

export type Item = { label: string; hint?: string; command: string };

/** True inside a full-screen view a menu opened, so live views draw into it. */
export const inScreen = () => process.env.ORIMOVO_IN_SCREEN === '1';

/**
 * A full-screen view on the alternate screen: header at the top, footer on the last row,
 * redrawn in place and on resize. Quitting always restores the terminal.
 */
export class Screen {
  readonly p: Profile;
  #open = false;
  #onKey: ((key: string) => void) | undefined;
  #redraw: (() => void) | undefined;
  readonly #stdin = process.stdin;
  readonly #data = (d: Buffer) => this.#onKey?.(d.toString('utf8'));
  readonly #resize = () => this.#redraw?.();

  constructor(p: Profile) {
    this.p = p;
  }

  open(): void {
    if (this.#open) return;
    this.#open = true;
    // Inside a menu's view the alternate screen is already on; leaving it is the menu's job.
    this.p.out.write(inScreen() ? '\x1b[?25l' : '\x1b[?1049h\x1b[?25l');
    this.#stdin.setRawMode?.(true);
    this.#stdin.resume();
    this.#stdin.on('data', this.#data);
    this.p.out.on('resize', this.#resize);
    process.once('exit', () => this.close());
  }

  close(): void {
    if (!this.#open) return;
    this.#open = false;
    this.#stdin.off('data', this.#data);
    this.p.out.off('resize', this.#resize);
    this.#stdin.setRawMode?.(false);
    this.#stdin.pause();
    this.p.out.write(inScreen() ? '\x1b[H\x1b[2J\x1b[?25h' : '\x1b[?25h\x1b[?1049l');
  }

  #size() {
    return { w: this.p.out.columns || 80, h: this.p.out.rows || 24 };
  }

  /** Draws top lines from the first row and bottom lines ending on the last row. */
  draw(top: string[], bottom: string[]): void {
    const { h } = this.#size();
    let s = '\x1b[H\x1b[2J';
    top.slice(0, h - bottom.length).forEach((l, i) => (s += `\x1b[${i + 1};1H${l}`));
    bottom.forEach((l, i) => (s += `\x1b[${h - bottom.length + i + 1};1H${l}`));
    this.p.out.write(s);
  }

  /**
   * Shows a menu. Arrows or j/k move, Enter opens, 1-9 jump, / filters, q or Esc quits.
   * Resolves with the chosen index, or -1 when the person quit.
   */
  menu(header: (compact: boolean) => string[], title: string, items: Item[]): Promise<number> {
    const p = this.p;
    let cur = 0;
    let filter: string | null = null;
    const visible = () => items.map((it, i) => ({ it, i })).filter(({ it }) => filter === null || it.label.toLowerCase().includes(filter.toLowerCase()));
    const render = () => {
      const { h } = this.#size();
      let top = header(false);
      if (top.length + items.length + 6 > h) top = header(true);
      const rows = visible();
      cur = Math.min(cur, Math.max(0, rows.length - 1));
      const room = Math.max(1, h - top.length - 5);
      const start = Math.max(0, Math.min(cur - room + 1, rows.length - room));
      const lw = Math.max(...items.map((it) => it.label.length)) + 2;
      const body = rows.slice(start, start + room).map(({ it }, k) => {
        const n = start + k;
        return n === cur ? `  ${highlight(p, ` ${p.unicode ? '›' : '>'} ${pad(it.label, lw)}`)} ${muted(p, it.hint ?? '')}` : `     ${pad(it.label, lw)} ${muted(p, it.hint ?? '')}`;
      });
      const head = `  ${bold(p, title)}${filter !== null ? `   ${muted(p, 'filter:')} ${accent(p, filter)}` : ''}`;
      const keys = muted(p, `${p.unicode ? '↑↓' : 'up/down'} move  enter open  1-9 jump  / filter  q quit`);
      const command = rows[cur] ? `   ${accent(p, rows[cur]!.it.command)}` : '';
      this.draw([...top, '', head, '', ...body], [`  ${keys}${command}`]);
    };
    return new Promise((resolve) => {
      const done = (i: number) => {
        this.#onKey = undefined;
        this.#redraw = undefined;
        resolve(i);
      };
      this.#redraw = render;
      this.#onKey = (k) => {
        const rows = visible();
        if (k === '\x03') return done(-1);
        if (filter !== null) {
          if (k === '\x1b') filter = null;
          else if (k === '\x7f') filter = filter.slice(0, -1);
          else if (k === '\r') return rows[cur] ? done(rows[cur]!.i) : undefined;
          else if (k === '\x1b[A') cur = Math.max(0, cur - 1);
          else if (k === '\x1b[B') cur = Math.min(rows.length - 1, cur + 1);
          else if (k.length === 1 && k >= ' ') {
            filter += k;
            cur = 0;
          }
          return render();
        }
        if (k === '\x1b[A' || k === 'k') cur = Math.max(0, cur - 1);
        else if (k === '\x1b[B' || k === 'j') cur = Math.min(rows.length - 1, cur + 1);
        else if (k === '\r') return rows[cur] ? done(rows[cur]!.i) : undefined;
        else if (/^[1-9]$/.test(k) && Number(k) <= rows.length) return done(rows[Number(k) - 1]!.i);
        else if (k === '/') filter = '';
        else if (k === 'q' || k === '\x1b') return done(-1);
        render();
      };
      render();
    });
  }

  /**
   * Runs a command as its own process inside the view (Ctrl-C stops it, not the menu), then waits:
   * resolves true for "back to the menu", false for quit.
   */
  run(header: string[], argv: string[], label: string, env: NodeJS.ProcessEnv = {}): Promise<boolean> {
    const p = this.p;
    this.#stdin.off('data', this.#data);
    this.#stdin.setRawMode?.(false);
    // Stop reading too: a flowing stdin with no listener still takes keys from the terminal
    // and drops them, so the command would only get every other key press.
    this.#stdin.pause();
    p.out.write('\x1b[H\x1b[2J' + header.join('\n') + '\n\n' + muted(p, `  $ ${label}`) + '\n\n\x1b[?25h');
    return new Promise((resolve) => {
      const child = spawn(argv[0]!, argv.slice(1), { stdio: 'inherit', env: { ...process.env, ORIMOVO_IN_SCREEN: '1', ...env } });
      const ignore = () => {};
      process.on('SIGINT', ignore);
      child.on('exit', () => {
        process.off('SIGINT', ignore);
        p.out.write('\x1b[?25l');
        this.#stdin.setRawMode?.(true);
        this.#stdin.on('data', this.#data);
        this.#stdin.resume();
        const { h } = this.#size();
        p.out.write(`\x1b[${h};1H\x1b[2K  ${muted(p, 'enter back to the menu   q quit')}`);
        this.#onKey = (k) => {
          if (k === '\r' || k === '\x1b' || k === '\x7f') {
            this.#onKey = undefined;
            resolve(true);
          } else if (k === 'q' || k === '\x03') {
            this.#onKey = undefined;
            resolve(false);
          }
        };
      });
    });
  }
}
