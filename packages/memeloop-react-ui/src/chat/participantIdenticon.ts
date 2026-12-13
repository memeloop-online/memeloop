/** Stable mirrored 5x5 icon, rendered as native primitives on both platforms. */
export function createParticipantIdenticon(seed: string, dark = false): { color: string; background: string; cells: readonly boolean[] } {
  let hash = 2166136261;
  for (const character of seed) {
    hash ^= character.codePointAt(0) ?? 0;
    hash = Math.imul(hash, 16777619);
  }
  const hue = (hash >>> 0) % 360;
  const cells: boolean[] = [];
  for (let row = 0; row < 5; row += 1) {
    hash ^= hash << 13;
    hash ^= hash >>> 17;
    hash ^= hash << 5;
    const left = [0, 1, 2].map(column => Boolean((hash >>> column) & 1));
    cells.push(left[0], left[1], left[2], left[1], left[0]);
  }
  if (!cells.some(Boolean)) cells[12] = true;
  return { color: 'hsl(' + String(hue) + (dark ? ', 60%, 70%)' : ', 60%, 38%)'), background: 'hsl(' + String(hue) + (dark ? ', 25%, 20%)' : ', 35%, 92%)'), cells };
}
