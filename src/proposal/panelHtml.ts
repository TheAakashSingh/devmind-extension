// Proposal panel: plan, estimate, quote, tasks with build buttons, change requests and client updates.
export function proposalHtml(cspSource: string): string {
  const nonce = Array.from({ length: 24 }, () => 'abcdefghijklmnopqrstuvwxyz0123456789'[Math.floor(Math.random() * 36)]).join('');
  return `<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8"/>
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${cspSource} data:; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';"/>
<meta name="viewport" content="width=device-width, initial-scale=1.0"/>
<style>
:root{--bg:#171717;--card:#1f1f1f;--card2:#242424;--line:#2e2e2e;--text:#ececec;--dim:#9b9b9b;--blue:#4b8cf7;--green:#4ade80;--amber:#f5b041;--red:#f87171}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--text);font:13.5px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",Inter,sans-serif}
.wrap{max-width:1080px;margin:0 auto;padding:28px 28px 60px}
h1{font-size:24px;margin:0;letter-spacing:-.01em;font-weight:650}h2{font-size:15px;margin:0 0 10px;font-weight:600}
.meta{color:var(--dim);font-size:12.5px;margin-top:4px}
.top{display:flex;gap:16px;align-items:flex-start;justify-content:space-between;flex-wrap:wrap}
.actions{display:flex;gap:8px;flex-wrap:wrap}
button{font:inherit;font-size:12.5px;border-radius:999px;padding:7px 14px;border:1px solid var(--line);background:var(--card2);color:var(--text);cursor:pointer;white-space:nowrap}
button:hover{background:#2c2c2c}button:focus-visible,input:focus-visible{outline:2px solid var(--blue);outline-offset:2px}
button.pri{background:var(--text);color:#141414;border-color:var(--text);font-weight:600}button.pri:hover{background:#fff}
button.sm{padding:3px 10px;font-size:11.5px}
.summary{margin:18px 0 22px;color:#d4d4d4;max-width:80ch}
.stats{display:grid;grid-template-columns:repeat(4,1fr);gap:10px}
.stat{background:var(--card);border:1px solid var(--line);border-radius:14px;padding:14px 16px}
.stat b{display:block;font-size:20px;font-weight:650;letter-spacing:-.01em}.stat span{color:var(--dim);font-size:12px}
.stat.price{border-color:#2f4f86;background:#18213a}
.bar{height:6px;background:#2a2a2a;border-radius:99px;margin:14px 0 6px;overflow:hidden}.bar i{display:block;height:100%;background:var(--blue);border-radius:99px}
.rates{display:flex;gap:16px;flex-wrap:wrap;align-items:center;color:var(--dim);font-size:12.5px;margin:12px 0 0}
.rates label{display:flex;gap:8px;align-items:center}
input{font:inherit;background:#141414;color:var(--text);border:1px solid var(--line);border-radius:8px;padding:5px 9px;width:110px}
input.wide{width:220px}
.card{background:var(--card);border:1px solid var(--line);border-radius:16px;padding:18px;margin-top:16px}
.card.hl{border-color:#2f4f86}
.mod-h{display:flex;justify-content:space-between;gap:12px;align-items:baseline}
.mod-h span{color:var(--dim);font-size:12.5px;white-space:nowrap}
.mod-s{color:var(--dim);margin:2px 0 10px}
table{width:100%;border-collapse:collapse}
td,th{padding:8px 8px;border-top:1px solid var(--line);text-align:left;vertical-align:middle}
th{color:var(--dim);font-weight:500;font-size:12px;border-top:0}
td.st{width:26px}td.id{width:46px;color:var(--dim);font-family:ui-monospace,Menlo,monospace;font-size:12px}td.h{width:90px;text-align:right;white-space:nowrap}td.role{width:120px;color:var(--dim)}td.b{width:70px;text-align:right}
tr.done td.t{color:var(--dim);text-decoration:line-through}
tr.removed{opacity:.45}tr.removed td.t{text-decoration:line-through}
.dot{width:14px;height:14px;border-radius:50%;border:1.5px solid #555;display:inline-block;vertical-align:middle}
.dot.ok{background:var(--green);border-color:var(--green)}
.tag{font-size:11px;border-radius:999px;padding:1px 8px;border:1px solid #2f4f86;color:#9cc0ff;margin-left:6px}
.story{color:#cfcfcf;font-size:12.5px;margin:12px 0 2px}
.cols{display:grid;grid-template-columns:repeat(3,1fr);gap:16px}
ul{margin:6px 0 0;padding-left:18px}li{margin:3px 0}
.impact{font-size:12px;padding:2px 10px;border-radius:999px;border:1px solid var(--line);margin-left:8px}
.impact.small{color:var(--green)}.impact.medium{color:var(--amber)}.impact.large{color:var(--red)}
.row{display:flex;gap:8px;margin-top:14px;flex-wrap:wrap}
.head{font-size:16px;font-weight:600;margin:4px 0 8px}
.empty{color:var(--dim)}
@media (max-width:760px){.stats{grid-template-columns:1fr 1fr}.cols{grid-template-columns:1fr}}
</style></head><body><div class="wrap" id="app"><p class="empty">Loading plan…</p></div>
<script nonce="${nonce}">
const vscode = acquireVsCodeApi();
const $ = s => document.querySelector(s);
const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));
const send = (type, extra) => vscode.postMessage(Object.assign({ type }, extra || {}));
const money = (n, cur) => { try { return new Intl.NumberFormat(cur === 'INR' ? 'en-IN' : 'en-US', { style: 'currency', currency: cur || 'INR', maximumFractionDigits: 0 }).format(n); } catch (e) { return (cur || '') + ' ' + Math.round(n); } };
const h1 = n => (Math.round(n * 10) / 10).toString();
let S = null;
window.addEventListener('message', e => { if (e.data && e.data.type === 'state') { S = e.data; render(); } });
send('ready');
function render() {
  const p = S.plan, done = new Set(S.done), st = S.settings;
  const all = []; p.modules.forEach(m => m.stories.forEach(s => s.tasks.forEach(t => all.push({ m, s, t }))));
  const live = all.filter(x => !x.t.removed);
  let low = 0, high = 0, dLow = 0, dHigh = 0;
  live.forEach(x => { low += x.t.hoursLow; high += x.t.hoursHigh; if (done.has(x.t.id)) { dLow += x.t.hoursLow; dHigh += x.t.hoursHigh; } });
  const hpd = st.hoursPerDay || 8, rate = st.dayRate || 0;
  const doneCount = live.filter(x => done.has(x.t.id)).length;
  const pct = high ? Math.round((dHigh / high) * 100) : 0;
  let html = '';
  html += '<div class="top"><div><h1>' + esc(p.title) + '</h1><div class="meta">' + [p.clientName && ('For ' + esc(p.clientName)), p.source && ('From ' + esc(p.source)), p.createdAt && ('Planned ' + esc(p.createdAt))].filter(Boolean).join(' · ') + '</div></div>';
  html += '<div class="actions"><button class="pri" data-a="export">Export proposal (Word)</button><button data-a="buildNext">Build next task</button><button data-a="change">Change request</button><button data-a="report">Client update</button><button data-a="openTasks">Open tasks.md</button></div></div>';
  if (p.summary) html += '<p class="summary">' + esc(p.summary) + '</p>';
  html += '<div class="stats">';
  html += '<div class="stat"><b>' + doneCount + ' / ' + live.length + '</b><span>Tasks done</span></div>';
  html += '<div class="stat"><b>' + h1(low) + '–' + h1(high) + ' h</b><span>Effort, low to high</span></div>';
  html += '<div class="stat"><b>' + h1(low / hpd) + '–' + h1(high / hpd) + '</b><span>Developer-days (' + hpd + ' h a day)</span></div>';
  html += '<div class="stat price"><b>' + (rate ? money(low / hpd * rate, st.currency) + '–' + money(high / hpd * rate, st.currency) : 'Set a day rate') + '</b><span>' + (rate ? 'Price at ' + money(rate, st.currency) + ' a day' : 'Add your day rate below') + '</span></div>';
  html += '</div><div class="bar"><i style="width:' + pct + '%"></i></div><div class="meta">' + pct + '% of the estimated work is done</div>';
  html += '<div class="rates"><label>Day rate (' + esc(st.currency) + ') <input id="rate" type="number" min="0" step="100" value="' + (rate || '') + '" placeholder="4000"/></label><label>Hours a day <input id="hpd" type="number" min="1" max="24" value="' + hpd + '"/></label><label>Company name <input id="co" class="wide" value="' + esc(st.companyName) + '" placeholder="Shown on the proposal"/></label></div>';

  if (S.change) {
    const c = S.change;
    html += '<div class="card hl"><h2>Change request<span class="impact ' + esc(c.impact) + '">' + esc(c.impact) + ' impact</span></h2><p class="empty">“' + esc(c.ask) + '”</p><p>' + esc(c.summary) + '</p>';
    const addLow = (c.newTasks || []).reduce((a, t) => a + t.hoursLow, 0), addHigh = (c.newTasks || []).reduce((a, t) => a + t.hoursHigh, 0);
    if ((c.newTasks || []).length) html += '<div class="story">New tasks: +' + h1(addLow) + '–' + h1(addHigh) + ' h' + (rate ? ' (' + money(addLow / hpd * rate, st.currency) + '–' + money(addHigh / hpd * rate, st.currency) + ')' : '') + '</div><ul>' + c.newTasks.map(t => '<li>' + esc(t.title) + ' · ' + esc(t.role) + ' · ' + t.hoursLow + '–' + t.hoursHigh + ' h</li>').join('') + '</ul>';
    if ((c.changedTasks || []).length) html += '<div class="story">Changed tasks</div><ul>' + c.changedTasks.map(t => '<li>' + esc(t.id) + ': ' + esc(t.reason) + ' → ' + t.hoursLow + '–' + t.hoursHigh + ' h</li>').join('') + '</ul>';
    if ((c.removedTaskIds || []).length) html += '<div class="story">No longer needed: ' + c.removedTaskIds.map(esc).join(', ') + '</div>';
    if ((c.questions || []).length) html += '<div class="story">Ask the client</div><ul>' + c.questions.map(q => '<li>' + esc(q) + '</li>').join('') + '</ul>';
    html += '<div class="row"><button class="pri" data-a="applyChange">Add to plan</button><button data-a="discardChange">Discard</button></div></div>';
  }
  if (S.report) {
    const r = S.report;
    html += '<div class="card hl"><h2>Client update · ' + esc(S.reportPeriod) + '</h2><div class="head">' + esc(r.headline) + '</div><div class="cols">';
    [['Completed', r.completed], ['In progress', r.inProgress], ['Next week', r.nextWeek], ['Need from the client', r.needFromClient], ['Risks', r.risks]].forEach(([t, items]) => { if (items && items.length) html += '<div><div class="story">' + t + '</div><ul>' + items.map(i => '<li>' + esc(i) + '</li>').join('') + '</ul></div>'; });
    html += '</div><div class="row"><button class="pri" data-a="exportReport">Export as Word</button></div></div>';
  }
  p.modules.forEach(m => {
    const ts = m.stories.flatMap(s => s.tasks).filter(t => !t.removed);
    const ml = ts.reduce((a, t) => a + t.hoursLow, 0), mh = ts.reduce((a, t) => a + t.hoursHigh, 0);
    html += '<div class="card"><div class="mod-h"><h2>' + esc(m.name) + '</h2><span>' + ts.length + ' tasks · ' + h1(ml) + '–' + h1(mh) + ' h</span></div>' + (m.summary ? '<div class="mod-s">' + esc(m.summary) + '</div>' : '');
    m.stories.forEach(s => {
      html += '<div class="story">' + esc(s.title) + '</div><table>';
      s.tasks.forEach(t => {
        const ok = done.has(t.id);
        html += '<tr class="' + (t.removed ? 'removed' : ok ? 'done' : '') + '"><td class="st"><span class="dot ' + (ok ? 'ok' : '') + '" title="' + (ok ? 'Done' : 'Not done') + '"></span></td><td class="id">' + esc(t.id) + '</td><td class="t">' + esc(t.title) + (t.added ? '<span class="tag">added ' + esc(t.added) + '</span>' : '') + '</td><td class="role">' + esc(t.role) + '</td><td class="h">' + t.hoursLow + '–' + t.hoursHigh + ' h</td><td class="b">' + (!t.removed && !ok ? '<button class="sm" data-a="build" data-id="' + esc(t.id) + '">Build</button>' : '') + '</td></tr>';
      });
      html += '</table>';
    });
    html += '</div>';
  });
  const list = (t, items) => items && items.length ? '<div><h2>' + t + '</h2><ul>' + items.map(i => '<li>' + esc(i) + '</li>').join('') + '</ul></div>' : '';
  const extra = list('Questions for the client', p.openQuestions) + list('Assumptions', p.assumptions) + list('Not included', p.outOfScope);
  if (extra) html += '<div class="card"><div class="cols">' + extra + '</div></div>';
  if ((p.changes || []).length) html += '<div class="card"><h2>Change history</h2><table><tr><th>Date</th><th>Change</th><th style="text-align:right">Hours</th></tr>' + p.changes.slice().reverse().map(c => '<tr><td style="width:110px">' + esc(c.date) + '</td><td>' + esc(c.summary || c.ask) + '</td><td class="h">' + (c.deltaLow >= 0 ? '+' : '') + h1(c.deltaLow) + ' to ' + (c.deltaHigh >= 0 ? '+' : '') + h1(c.deltaHigh) + '</td></tr>').join('') + '</table></div>';
  $('#app').innerHTML = html;
}
document.addEventListener('click', e => { const b = e.target.closest('[data-a]'); if (b) send(b.dataset.a, { id: b.dataset.id }); });
document.addEventListener('change', e => {
  if (e.target.id === 'rate') send('settings', { dayRate: Number(e.target.value || 0) });
  if (e.target.id === 'hpd') send('settings', { hoursPerDay: Number(e.target.value || 8) });
  if (e.target.id === 'co') send('settings', { companyName: e.target.value });
});
</script></body></html>`;
}
