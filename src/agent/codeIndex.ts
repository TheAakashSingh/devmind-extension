// A local search index over the project's code (BM25 over code-aware words).
// Lets the agent ask in plain words ("where do we send the OTP email") and get the most relevant
// pieces of code back, instead of grepping file by file. Built on first use, kept fresh as files change.

export interface Chunk { path: string; start: number; end: number; text: string; terms: Map<string, number>; len: number; defs: Set<string>; }
export interface Hit { path: string; start: number; end: number; score: number; snippet: string; }

const STOP = new Set(['the', 'a', 'an', 'and', 'or', 'of', 'to', 'in', 'on', 'for', 'is', 'it', 'this', 'that', 'with', 'as', 'be', 'by', 'at', 'from', 'where', 'how', 'what', 'which', 'do', 'does', 'we', 'i', 'my', 'our', 'are', 'there', 'when', 'code', 'file', 'files', 'function', 'const', 'let', 'var', 'return', 'import', 'export', 'new', 'if', 'else', 'true', 'false', 'null', 'undefined', 'def', 'self']);
const CHUNK_LINES = 60;
const OVERLAP = 12;

/** Splits identifiers into words: sendOtpEmail → send, otp, email, sendotpemail. */
export function tokens(text: string): string[] {
  const out: string[] = [];
  for (const raw of text.match(/[A-Za-z_][A-Za-z0-9_]*|\d{2,}/g) || []) {
    const parts = raw.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2').split(/[\s_]+/);
    const whole = raw.toLowerCase();
    if (whole.length > 1 && !STOP.has(whole)) out.push(whole);
    if (parts.length > 1) for (const p of parts) { const w = p.toLowerCase(); if (w.length > 1 && !STOP.has(w)) out.push(stem(w)); }
    else if (whole.length > 3) { const st = stem(whole); if (st !== whole) out.push(st); }
  }
  return out;
}

function stem(w: string): string {
  if (w.length > 5 && w.endsWith('ing')) return w.slice(0, -3);
  if (w.length > 4 && w.endsWith('ies')) return w.slice(0, -3) + 'y';
  if (w.length > 4 && w.endsWith('es') && !w.endsWith('ses')) return w.slice(0, -2);
  if (w.length > 3 && w.endsWith('s') && !w.endsWith('ss')) return w.slice(0, -1);
  if (w.length > 4 && w.endsWith('ed')) return w.slice(0, -2);
  return w;
}

const DEF_RE = /^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?(?:function\*?\s+([A-Za-z_$][\w$]*)|class\s+([A-Za-z_$][\w$]*)|(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=|def\s+([A-Za-z_]\w*)|func\s+(?:\([^)]*\)\s*)?([A-Za-z_]\w*)|(?:public|private|protected|static|\s)*[\w<>\[\],\s]+\s+([A-Za-z_]\w*)\s*\([^;]*\)\s*\{|interface\s+([A-Za-z_]\w*)|type\s+([A-Za-z_]\w*)\s*=|(?:router|app)\.(?:get|post|put|patch|delete)\(\s*['"`]([^'"`]+))/;

export class CodeIndex {
  private chunks = new Map<string, Chunk[]>();      // by path
  private df = new Map<string, number>();
  private total = 0;
  private totalLen = 0;

  get size() { return this.total; }
  get files() { return this.chunks.size; }

  setFile(path: string, content: string) {
    this.removeFile(path);
    const lines = content.split('\n');
    const list: Chunk[] = [];
    const pathTerms = tokens(path.replace(/\.[a-z0-9]+$/i, ''));
    for (let s = 0; s < lines.length; s += CHUNK_LINES - OVERLAP) {
      const e = Math.min(lines.length, s + CHUNK_LINES);
      const text = lines.slice(s, e).join('\n');
      const terms = new Map<string, number>();
      const add = (t: string, w: number) => terms.set(t, (terms.get(t) || 0) + w);
      const defs = new Set<string>();
      for (const line of lines.slice(s, e)) {
        const m = DEF_RE.exec(line);
        if (m) { const name = m.slice(1).find(Boolean); if (name) for (const t of tokens(name)) { defs.add(t); add(t, 3); } }
      }
      for (const t of tokens(text)) add(t, 1);
      for (const t of pathTerms) add(t, 2);
      let len = 0; for (const v of terms.values()) len += v;
      list.push({ path, start: s + 1, end: e, text, terms, len, defs });
      if (e >= lines.length) break;
    }
    for (const c of list) { for (const t of c.terms.keys()) this.df.set(t, (this.df.get(t) || 0) + 1); this.total++; this.totalLen += c.len; }
    this.chunks.set(path, list);
  }

  removeFile(path: string) {
    const old = this.chunks.get(path);
    if (!old) return;
    for (const c of old) {
      for (const t of c.terms.keys()) { const n = (this.df.get(t) || 1) - 1; if (n > 0) this.df.set(t, n); else this.df.delete(t); }
      this.total--; this.totalLen -= c.len;
    }
    this.chunks.delete(path);
  }

  search(query: string, limit = 8, pathFilter?: string): Hit[] {
    const q = [...new Set(tokens(query))];
    if (!q.length || !this.total) return [];
    const avg = this.totalLen / this.total;
    const k1 = 1.2, b = 0.75;
    const scored: Array<{ c: Chunk; score: number }> = [];
    for (const [path, list] of this.chunks) {
      if (pathFilter && !path.includes(pathFilter)) continue;
      for (const c of list) {
        let score = 0, matched = 0;
        for (const t of q) {
          const tf = c.terms.get(t); if (!tf) continue;
          matched++;
          const idf = Math.log(1 + (this.total - (this.df.get(t) || 0) + 0.5) / ((this.df.get(t) || 0) + 0.5));
          score += idf * (tf * (k1 + 1)) / (tf + k1 * (1 - b + b * c.len / avg));
          if (c.defs.has(t)) score += idf * 0.6;
        }
        if (!matched) continue;
        score *= 0.5 + 0.5 * (matched / q.length);           // prefer chunks that match more of the question
        if (/(^|\/)(test|tests|__tests__|spec)\b|\.(test|spec)\./.test(path)) score *= 0.85;
        if (/\.(md|json|lock|ya?ml)$/.test(path)) score *= 0.7;
        scored.push({ c, score });
      }
    }
    scored.sort((a, b2) => b2.score - a.score);
    // At most two pieces per file, so results cover more of the project.
    const perFile = new Map<string, number>(); const out: Hit[] = [];
    for (const { c, score } of scored) {
      const n = perFile.get(c.path) || 0; if (n >= 2) continue;
      perFile.set(c.path, n + 1);
      out.push({ path: c.path, start: c.start, end: c.end, score: Math.round(score * 100) / 100, snippet: focus(c, q) });
      if (out.length >= limit) break;
    }
    return out;
  }
}

/** The most relevant ~24 lines of a chunk. */
function focus(c: Chunk, q: string[]): { toString(): string } & string {
  const lines = c.text.split('\n');
  if (lines.length <= 24) return lines.map((l, i) => `${String(c.start + i).padStart(5)}| ${l}`).join('\n') as any;
  let best = 0, bestScore = -1;
  const qs = new Set(q);
  const lineScore = lines.map((l) => tokens(l).filter((t) => qs.has(t)).length);
  for (let i = 0; i + 24 <= lines.length; i++) {
    let s = 0; for (let j = i; j < i + 24; j++) s += lineScore[j];
    if (s > bestScore) { bestScore = s; best = i; }
  }
  return lines.slice(best, best + 24).map((l, i) => `${String(c.start + best + i).padStart(5)}| ${l}`).join('\n') as any;
}
