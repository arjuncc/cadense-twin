/** Startup banner, in the style of Cadence's launcher (scripts/launcher.ps1). */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

// Figlet "standard" letters, five rows each.
const GLYPHS = {
  C: ['  ____ ', ' / ___|', '| |    ', '| |___ ', ' \\____|'],
  a: ['       ', '  __ _ ', ' / _` |', '| (_| |', ' \\__,_|'],
  d: ['     _ ', '  __| |', ' / _` |', '| (_| |', ' \\__,_|'],
  e: ['      ', '  ___ ', ' / _ \\', '|  __/', ' \\___|'],
  n: ['       ', ' _ __  ', "| '_ \\ ", '| | | |', '|_| |_|'],
  c: ['      ', '  ___ ', ' / __|', '| (__ ', ' \\___|'],
  '-': ['     ', '     ', ' ___ ', '|___|', '     '],
  t: [' _    ', '| |_  ', '| __| ', '| |_  ', ' \\__| '],
  w: ['          ', '__      __', '\\ \\ /\\ / /', ' \\ V  V / ', '  \\_/\\_/  '],
  i: [' _ ', '(_)', '| |', '| |', '|_|'],
};
const LEFT = ['    //  ', '   //   ', '  <<    ', '   \\\\   ', '    \\\\  '];
const RIGHT = ['   \\\\', '    \\\\', '     >>', '    //', '   //'];

function art(word) {
  const glyphs = [...word].map((ch) => {
    const g = GLYPHS[ch];
    const w = Math.max(...g.map((r) => r.length));
    return g.map((r) => r.padEnd(w));
  });
  const rows = LEFT.map((l, i) => l + glyphs.map((g) => g[i]).join(' ') + RIGHT[i]);
  const width = Math.max(...rows.map((r) => r.length));
  return ['', ...rows, '  ' + '='.repeat(width - 2)];
}

function version() {
  let v = '0.0.0';
  try {
    v = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
  } catch {}
  try {
    const git = (...a) => execFileSync('git', a, { cwd: new URL('..', import.meta.url), stdio: ['ignore', 'pipe', 'ignore'], timeout: 2000 }).toString().trim();
    return `v${v}, ${git('rev-parse', '--abbrev-ref', 'HEAD')} @ ${git('rev-parse', '--short', 'HEAD')}`;
  } catch {
    return `v${v}`; // no git (e.g. in the Docker image)
  }
}

export function printBanner(out = process.stdout) {
  const color = out.isTTY && !process.env.NO_COLOR;
  const paint = (code, s) => (color ? `\x1b[${code}m${s}\x1b[0m` : s);
  const left = '  :: Cadence twin ::';
  out.write(
    art('Cadence-twin').join('\n') + '\n' +
      paint(32, left) + paint(90, ' '.repeat(Math.max(2, 30 - left.length)) + `(${version()})`) + '\n\n',
  );
}
