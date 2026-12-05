/**
 * Turns a route rule's pattern into real paths to call, e.g.
 *   /^\/users\/[^/]+\/(suspend|unsuspend)\/?$/  ->  /users/<id>/suspend, /users/<id>/unsuspend
 * Handles what the rule tables use: (a|b) alternatives, optional groups (...)?,
 * [^/]+ path parts and a trailing \/?. Every sample is checked to really match
 * its pattern, so a pattern this can't read fails loudly instead of testing nothing.
 */
const SAMPLE_ID = '00000000-0000-4000-8000-0000000000a1';

function expand(source) {
  // Innermost group first: "(...)" optionally followed by "?".
  const m = source.match(/\(([^()]*)\)(\?)?/);
  if (!m) return [source];
  const options = m[1].split('|');
  if (m[2]) options.push('');
  const before = source.slice(0, m.index);
  const after = source.slice(m.index + m[0].length);
  return options.flatMap((option) => expand(before + option + after));
}

function samplePaths(pattern) {
  let source = pattern.source.replace(/^\^/, '').replace(/\$$/, '');
  source = source.replace(/\\\/\?$/, ''); // optional trailing slash
  const paths = expand(source).map((s) => s.replace(/\[\^\/\]\+/g, SAMPLE_ID).replace(/\\\//g, '/'));
  for (const p of paths) {
    if (!pattern.test(p)) throw new Error(`Sample "${p}" doesn't match ${pattern}`);
    if (/[\\[\]()|?^$*+]/.test(p)) throw new Error(`Couldn't make a clean path from ${pattern}: "${p}"`);
  }
  return [...new Set(paths)];
}

module.exports = { samplePaths, SAMPLE_ID };
