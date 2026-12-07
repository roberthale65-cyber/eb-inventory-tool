// Weekly Deadline watch (run by .github/workflows/deadline-watch.yml, 2026-12-07).
// Reads GET /health/deadlines from the server and keeps one GitHub issue per item that needs
// attention: a Claude model being retired, the Shopify or Meta API version running out, Node.js
// losing security support, or a check that can no longer run. GitHub emails the repo owner.
// Nothing is updated automatically: the issue asks for approval, then the update is built as a
// PR and tested. When an item is back to OK (the update shipped), its issue is closed.
//
// Env: SERVER_URL, GITHUB_TOKEN, GITHUB_REPOSITORY (owner/name), APP_KEY (only if the passcode
// is on), DRY_RUN=1 to print what would change without touching GitHub.
const SERVER = (process.env.SERVER_URL || 'https://eb-shopify-server.onrender.com').replace(/\/$/, '');
const REPO = process.env.GITHUB_REPOSITORY;
const TOKEN = process.env.GITHUB_TOKEN;
const DRY = process.env.DRY_RUN === '1';
const LABEL = 'deadline-watch';

const STATUS_WORDS = { soon: 'Coming up', past: 'Deadline passed', unknown: "Can't check" };

async function gh(method, path, body) {
  if (DRY && method !== 'GET') { console.log(`[dry run] ${method} ${path}`, body ? JSON.stringify(body).slice(0, 300) : ''); return {}; }
  const r = await fetch('https://api.github.com' + path, {
    method,
    headers: Object.assign({ accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28', 'content-type': 'application/json' }, TOKEN ? { authorization: 'Bearer ' + TOKEN } : {}),
    body: body ? JSON.stringify(body) : undefined
  });
  if (!r.ok && !(method === 'POST' && path.endsWith('/labels') && r.status === 422)) throw new Error(`GitHub ${method} ${path}: HTTP ${r.status} ${(await r.text()).slice(0, 200)}`);
  return r.status === 204 ? {} : r.json();
}

function title(item) {
  return (item.status === 'unknown' ? "Deadline watch can't check" : 'Deadline') + `: ${item.service} - ${item.what}`;
}
function body(item, checkedAt) {
  const when = item.deadline ? `**${item.deadline}**` + (item.days_left != null ? (item.days_left < 0 ? ` (${-item.days_left} days ago)` : ` (in ${item.days_left} days)`) : '') : 'not known';
  return [
    `<!-- deadline-key: ${item.key} -->`,
    `<!-- deadline-status: ${item.status} -->`,
    `**${STATUS_WORDS[item.status] || item.status}:** ${item.service}, ${item.what}`,
    '',
    `- **Deadline:** ${when}`,
    `- **What's happening:** ${item.detail || ''}`,
    `- **The fix:** ${item.fix || ''}`,
    item.source ? `- **Source:** ${item.source}` : '',
    '',
    '### To approve the update',
    "Reply **approved** here, or tell Claude in the EB inventory tool session. The update is then built as a pull request and tested before you merge it. Nothing changes on its own.",
    '',
    `_Checked ${checkedAt} by the weekly Deadline watch (scripts/deadline-watch.js, reading ${SERVER}/health/deadlines). This issue closes itself once the check reports OK._`
  ].filter(l => l !== null).join('\n');
}
const keyOf = issue => ((issue.body || '').match(/<!-- deadline-key: (.+?) -->/) || [])[1];
const statusOf = issue => ((issue.body || '').match(/<!-- deadline-status: (.+?) -->/) || [])[1];

async function main() {
  if (!REPO || (!TOKEN && !DRY)) throw new Error('GITHUB_REPOSITORY and GITHUB_TOKEN are required');
  let report, serverOk = true;
  try {
    const r = await fetch(SERVER + '/health/deadlines?fresh=1', { headers: process.env.APP_KEY ? { 'x-app-key': process.env.APP_KEY } : {}, signal: AbortSignal.timeout(120000) });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    report = await r.json();
  } catch (e) {
    serverOk = false;
    report = { checked_at: new Date().toISOString(), items: [{ key: 'watch:server', service: 'Deadline watch', what: 'server check', status: 'unknown', deadline: null, days_left: null,
      detail: `${SERVER}/health/deadlines did not answer (${e.message}).`, fix: 'Check the server is up (its /health page) and that the latest code is deployed on Render.' }] };
  }
  console.log(`${report.items.length} items checked, ${report.items.filter(i => i.status !== 'ok').length} need attention`);
  report.items.forEach(i => console.log(`  ${i.status.padEnd(7)} ${i.service} - ${i.what}${i.deadline ? ' (' + i.deadline + ')' : ''}`));

  await gh('POST', `/repos/${REPO}/labels`, { name: LABEL, color: 'd93f0b', description: 'An outside service deadline the Deadline watch found' });
  const open = (await gh('GET', `/repos/${REPO}/issues?labels=${LABEL}&state=open&per_page=100`)) || [];
  const byKey = new Map((Array.isArray(open) ? open : []).filter(i => !i.pull_request && keyOf(i)).map(i => [keyOf(i), i]));

  for (const item of report.items.filter(i => i.status !== 'ok')) {
    const existing = byKey.get(item.key), text = body(item, report.checked_at);
    if (!existing) {
      await gh('POST', `/repos/${REPO}/issues`, { title: title(item), body: text, labels: [LABEL] });
      console.log('opened: ' + title(item));
      continue;
    }
    const was = statusOf(existing);
    await gh('PATCH', `/repos/${REPO}/issues/${existing.number}`, { title: title(item), body: text });
    if (was && was !== item.status) await gh('POST', `/repos/${REPO}/issues/${existing.number}/comments`, { body: `Status changed: ${STATUS_WORDS[was] || was} → **${STATUS_WORDS[item.status] || item.status}**. ${item.detail || ''}` });
    console.log('updated: ' + title(item));
  }

  // An open issue whose item is now OK, or no longer watched (the model or version was changed),
  // is done. Only trusted when the server answered: a failed check proves nothing.
  if (serverOk) {
    const now = new Map(report.items.map(i => [i.key, i]));
    for (const [key, issue] of byKey) {
      const item = now.get(key);
      if (item && item.status !== 'ok') continue;
      const why = item ? `The check now reports OK: ${item.detail || ''}`
        : key === 'watch:server' ? 'The server answered this week.' : 'The server no longer uses this (the update shipped).';
      await gh('POST', `/repos/${REPO}/issues/${issue.number}/comments`, { body: why + ' Closing.' });
      await gh('PATCH', `/repos/${REPO}/issues/${issue.number}`, { state: 'closed', state_reason: 'completed' });
      console.log('closed: ' + issue.title);
    }
  }
}

main().catch(e => { console.error(e); process.exit(1); });
