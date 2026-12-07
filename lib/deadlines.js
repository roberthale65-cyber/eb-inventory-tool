// Deadline watch (2026-12-07): the outside services the server depends on, and when each of
// them stops working as it does today. claude-sonnet-4-5 was retired on 2026-11-30 and AI
// listing broke with no warning, though Anthropic had announced it months ahead. This reads the
// providers' own published dates and status so the next one is caught WARN_DAYS early.
// GET /health/deadlines serves the result; the weekly "Deadline watch" GitHub Action opens an
// issue for anything soon, past or uncheckable, and nothing is updated without approval.
//
// Each item: { key, service, what, status, deadline, days_left, detail, fix }
//   status: ok | soon (within WARN_DAYS) | past (deadline passed, or already retired)
//           | unknown (the check itself failed: a page changed or a service didn't answer)
const WARN_DAYS = 60;
const DAY_MS = 24 * 60 * 60 * 1000;
const MONTHS = ['january','february','march','april','may','june','july','august','september','october','november','december'];

// "October 8, 2027" or "July 29,2028" -> "2027-10-08" (no time zones involved)
function isoDate(text) {
  const m = /([A-Za-z]+)\s+(\d{1,2}),\s*(\d{4})/.exec(text || '');
  const mon = m && MONTHS.indexOf(m[1].toLowerCase());
  if (!m || mon < 0) return null;
  return `${m[3]}-${String(mon + 1).padStart(2, '0')}-${m[2].padStart(2, '0')}`;
}
function daysUntil(iso, now) {
  return Math.round((Date.parse(iso + 'T00:00:00Z') - Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate())) / DAY_MS);
}
function byDate(item, now) {
  if (!item.deadline) return item;
  item.days_left = daysUntil(item.deadline, now);
  if (item.days_left < 0) item.status = 'past';
  else if (item.days_left <= WARN_DAYS) item.status = 'soon';
  return item;
}
const pageText = html => String(html || '').replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ');
async function getText(fetch, url) {
  const r = await fetch(url, { headers: { 'user-agent': 'Mozilla/5.0 (deadline-watch)' } });
  if (!r.ok) throw new Error(`${url} answered HTTP ${r.status}`);
  return r.text();
}

// Claude models: Anthropic's deprecation page lists every model as
// "<model id> <Active|Deprecated|Retired> <deprecated date|N/A> <retirement date | Not sooner than date>".
async function checkClaude(fetch, models, now) {
  const url = 'https://platform.claude.com/docs/en/about-claude/model-deprecations';
  const text = pageText(await getText(fetch, url));
  const DATE = '[A-Z][a-z]+ \\d{1,2},\\s*\\d{4}';
  const row = new RegExp(`(claude-[a-z0-9-]+)\\s+(Active|Deprecated|Retired)\\s+(N/A|${DATE})\\s+(Not sooner than\\s+)?(${DATE})`, 'g');
  const rows = [];
  for (let m; (m = row.exec(text));) rows.push({ id: m[1], state: m[2], notBefore: !!m[4], date: isoDate(m[5]) });
  if (!rows.length) throw new Error('Anthropic changed the layout of its deprecation page; this check needs updating');
  return [...new Set(models)].map(model => {
    const item = { key: 'claude:' + model, service: 'Claude', what: model, status: 'ok', deadline: null, days_left: null, source: url,
      fix: 'Change the model name in lib/claude.js (or set CLAUDE_MODEL / CLAUDE_FAST_MODEL on Render), then test AI listing.' };
    // The page may list the dated snapshot (claude-haiku-4-5-20251001) for the alias we use.
    const r = rows.find(x => x.id === model) || rows.find(x => x.id.startsWith(model + '-20'));
    if (!r) return Object.assign(item, { status: 'unknown', detail: `${model} is not on Anthropic's deprecation page` });
    if (r.state === 'Active') return Object.assign(item, { detail: `Active. Anthropic will not retire it before ${r.date}.` });
    Object.assign(item, { deadline: r.date, detail: r.state === 'Retired' ? `Retired on ${r.date}: every call to it fails.` : `Deprecated: Anthropic retires it on ${r.date}, after which every call to it fails.` });
    byDate(item, now);
    if (item.status === 'ok') item.status = 'soon'; // deprecated or retired always gets an issue, however far off
    return item;
  });
}

// Shopify Admin API: each quarterly version is supported for at least 12 months. Shopify says
// whether ours still is; the 12-month mark is the estimate to warn on. An unsupported version is
// quietly served as the oldest supported one, which can change how calls behave.
async function checkShopify(shopifyGraphql, version, now) {
  const data = await shopifyGraphql('{ publicApiVersions { handle supported } }');
  const list = (data && data.data && data.data.publicApiVersions) || [];
  if (!list.length) throw new Error('Shopify did not list its API versions' + (data && data.errors ? ': ' + JSON.stringify(data.errors).slice(0, 200) : ''));
  const stable = list.filter(v => /^\d{4}-\d{2}$/.test(v.handle) && v.supported).map(v => v.handle).sort();
  const ours = list.find(v => v.handle === version);
  const [y, mo] = version.split('-').map(Number);
  const item = { key: 'shopify:' + version, service: 'Shopify', what: 'Admin API ' + version, status: 'ok',
    deadline: `${y + 1}-${String(mo).padStart(2, '0')}-01`, days_left: null, source: 'Shopify publicApiVersions',
    fix: `Move SHOPIFY_API_VERSION in server.js to ${stable[stable.length - 1] || 'the newest version'}, read Shopify's release notes for the versions in between, then test listing and publishing.` };
  byDate(item, now);
  if (!ours || !ours.supported) return Object.assign(item, { status: 'past', detail: `Shopify no longer supports ${version}. Newest stable: ${stable[stable.length - 1] || '?'}.` });
  item.detail = `Supported. Support usually ends 12 months after release, about ${item.deadline} (Shopify's exact date is in its developer emails). Newest stable: ${stable[stable.length - 1]}.`;
  return item;
}

// Facebook and Instagram (Meta Graph API): Meta's versions page lists
// "v23.0 May 29, 2025 October 8, 2027" for each version.
async function checkMeta(fetch, version, now) {
  const url = 'https://developers.facebook.com/docs/graph-api/changelog/versions';
  const text = pageText(await getText(fetch, url));
  const DATE = '[A-Z][a-z]+ \\d{1,2},\\s*\\d{4}';
  const row = new RegExp(`(v\\d+\\.\\d+)\\s+(${DATE})\\s+(${DATE}|TBD)`, 'g');
  const rows = [];
  for (let m; (m = row.exec(text));) rows.push({ v: m[1], expires: isoDate(m[3]) });
  if (!rows.length) throw new Error('Meta changed the layout of its Graph API versions page; this check needs updating');
  const item = { key: 'meta:' + version, service: 'Facebook & Instagram', what: 'Graph API ' + version, status: 'ok', deadline: null, days_left: null, source: url,
    fix: `Set META_GRAPH_VERSION on Render (or the default in server.js) to ${rows[0].v}, read Meta's changelog for the versions in between, then test a Facebook and an Instagram post.` };
  const r = rows.find(x => x.v === version);
  if (!r) return Object.assign(item, { status: 'unknown', detail: `${version} is not on Meta's versions page` });
  if (!r.expires) return Object.assign(item, { detail: `No expiry date set yet. Newest: ${rows[0].v}.` });
  Object.assign(item, { deadline: r.expires, detail: `Meta stops serving ${version} on ${r.expires}; calls then run on a newer version. Newest: ${rows[0].v}.` });
  return byDate(item, now);
}

// Node.js on Render: end of security support for the major version the server runs on.
async function checkNode(fetch, nodeVersion, now) {
  const major = 'v' + String(nodeVersion).replace(/^v/, '').split('.')[0];
  const schedule = JSON.parse(await getText(fetch, 'https://raw.githubusercontent.com/nodejs/Release/main/schedule.json'));
  const s = schedule[major];
  const item = { key: 'node:' + major, service: 'Node.js (Render)', what: 'Node ' + nodeVersion, status: 'ok', deadline: s ? s.end : null, days_left: null,
    source: 'nodejs/Release schedule.json', fix: 'Set NODE_VERSION on Render (or "engines" in package.json) to the current LTS release, then redeploy and run the health check.' };
  if (!s) return Object.assign(item, { status: 'unknown', detail: `${major} is not in the Node.js release schedule` });
  item.detail = `Security fixes end on ${s.end}.`;
  return byDate(item, now);
}

async function checkDeadlines({ fetch, shopifyGraphql, claudeModels, shopifyVersion, metaVersion, nodeVersion = process.version, now = new Date() }) {
  const failed = (key, service, what, e) => ({ key, service, what, status: 'unknown', deadline: null, days_left: null, detail: 'Could not check: ' + e.message, fix: 'Look at lib/deadlines.js: the provider may have changed its page or API.' });
  const results = await Promise.all([
    checkClaude(fetch, claudeModels, now).catch(e => [failed('claude:check', 'Claude', 'model deprecations', e)]),
    checkShopify(shopifyGraphql, shopifyVersion, now).catch(e => failed('shopify:' + shopifyVersion, 'Shopify', 'Admin API ' + shopifyVersion, e)),
    checkMeta(fetch, metaVersion, now).catch(e => failed('meta:' + metaVersion, 'Facebook & Instagram', 'Graph API ' + metaVersion, e)),
    checkNode(fetch, nodeVersion, now).catch(e => failed('node:check', 'Node.js (Render)', 'Node ' + nodeVersion, e))
  ]);
  const items = results.flat();
  return { checked_at: now.toISOString(), warn_days: WARN_DAYS, attention: items.filter(i => i.status !== 'ok').length, items };
}

module.exports = { checkDeadlines, WARN_DAYS, isoDate };
