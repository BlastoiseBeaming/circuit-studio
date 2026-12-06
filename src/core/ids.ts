let counter = 0;

/** Short unique id. Time + counter + randomness keeps ids unique across sessions. */
export function uid(prefix = ''): string {
  counter = (counter + 1) % 1679616;
  const t = Date.now().toString(36).slice(-6);
  const c = counter.toString(36).padStart(4, '0');
  const r = Math.floor(Math.random() * 1296).toString(36).padStart(2, '0');
  return `${prefix}${t}${c}${r}`;
}
