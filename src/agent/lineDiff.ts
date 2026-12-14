// Minimal line diff used for inline editor highlights and +/- counts.
export interface LineDiff {
  added: number[];                                  // 0-based line numbers in the new text
  removed: Array<{ atNewLine: number; lines: string[] }>; // removed blocks, anchored before a new line
}

function split(t: string) {
  const l = t ? t.split(/\r?\n/) : [];
  if (l.length && l[l.length - 1] === '') l.pop();
  return l;
}

export function diffLines(oldText: string, newText: string): LineDiff {
  const a = split(oldText), b = split(newText);
  let s = 0;
  while (s < a.length && s < b.length && a[s] === b[s]) s++;
  let ea = a.length, eb = b.length;
  while (ea > s && eb > s && a[ea - 1] === b[eb - 1]) { ea--; eb--; }
  const xa = a.slice(s, ea), xb = b.slice(s, eb);
  const out: LineDiff = { added: [], removed: [] };
  if (!xa.length && !xb.length) return out;
  if (xa.length * xb.length > 2_500_000) {
    for (let j = 0; j < xb.length; j++) out.added.push(s + j);
    if (xa.length) out.removed.push({ atNewLine: s, lines: xa });
    return out;
  }
  // LCS table (rows = old, cols = new)
  const n = xa.length, m = xb.length;
  const dp: Uint32Array[] = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i][j] = xa[i] === xb[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  let i = 0, j = 0;
  let pending: string[] = [];
  const flush = () => { if (pending.length) { out.removed.push({ atNewLine: s + j, lines: pending }); pending = []; } };
  while (i < n || j < m) {
    if (i < n && j < m && xa[i] === xb[j]) { flush(); i++; j++; }
    else if (j < m && (i >= n || dp[i][j + 1] >= dp[i + 1][j])) { out.added.push(s + j); j++; }
    else { pending.push(xa[i]); i++; }
  }
  flush();
  return out;
}
