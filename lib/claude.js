// Claude models and request/reply helpers shared by every Claude call (2026-12-07).
// claude-sonnet-4-5 was retired on 2026-11-30, and AI listing, receipt scan and the social cut all
// failed with "model not found". The model names now live here, so the next retirement is a
// one-line change, or a Render setting (CLAUDE_MODEL / CLAUDE_FAST_MODEL) with no code change.
//
// Sonnet 5.5 and Haiku 5.5 think before they answer, so the first block of a reply can be a
// thinking block, not the text: read the answer with claudeReplyText(), never content[0], and
// leave max_tokens room for the thinking. Low effort keeps the thinking short on these short,
// fixed-format jobs.
//
// Callers keep their own fetch (server.js wraps it with a time limit) and send
// { method: 'POST', headers: claudeHeaders(key, model), body: claudeBody({...}) }.
const CLAUDE_URL = 'https://api.anthropic.com/v1/messages';
const CLAUDE_MODEL = process.env.CLAUDE_MODEL || 'claude-sonnet-5-5';           // listings, receipts, video moments
const CLAUDE_FAST_MODEL = process.env.CLAUDE_FAST_MODEL || 'claude-haiku-5-5';  // spell-check, short SEO text, yes/no checks

// If the model's safety check declines a request (rare, but it can misfire on harmless input),
// Anthropic retries it on another model instead of failing. Only these models take the setting.
const FALLBACK_MODELS = new Set(['claude-sonnet-5-5', 'claude-opus-5-5']);

function claudeHeaders(apiKey, model) {
  const h = { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' };
  if (FALLBACK_MODELS.has(model)) h['anthropic-beta'] = 'server-side-fallback-2026-07-01';
  return h;
}

function claudeBody({ model, maxTokens, messages, effort = 'low' }) {
  const body = { model, max_tokens: maxTokens, output_config: { effort }, messages };
  if (FALLBACK_MODELS.has(model)) body.fallbacks = 'default';
  return JSON.stringify(body);
}

// The answer text, from the text blocks only. Empty when Claude declined or ran out of room.
function claudeReplyText(data) {
  return ((data && data.content) || []).filter(b => b.type === 'text').map(b => b.text).join('').trim();
}

module.exports = { CLAUDE_URL, CLAUDE_MODEL, CLAUDE_FAST_MODEL, claudeHeaders, claudeBody, claudeReplyText };
