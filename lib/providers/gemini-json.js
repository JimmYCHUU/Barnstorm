// Gemini as a reader, not a painter: pictures and a question in, an answer back as JSON that follows a schema.
// Used to check photos for number plates, VINs and watermarks (lib/vision/inspect.js).
import { readSecrets } from '../secrets.js';
import { UserError } from '../errors.js';

const API = 'https://generativelanguage.googleapis.com/v1beta';
const TIMEOUT_MS = 90000;

const pause = (ms) => new Promise((r) => setTimeout(r, ms));

// A refusal for quota: either the key's project gets none of this model at all ("limit: 0", usually no billing, and waiting
// never helps), or a real per-minute limit, with Google's own "try again in N s".
function quota(body) {
  const said = JSON.stringify(body?.error?.details || []) + (body?.error?.message || '');
  const delay = body?.error?.details?.find((d) => d.retryDelay)?.retryDelay;
  return { noBilling: /limit: 0\b/i.test(said), wait: delay ? parseFloat(delay) : null };
}

function explain(status, body, model) {
  const reason = body?.error?.details?.find((d) => d.reason)?.reason || body?.error?.status || '';
  if (reason === 'API_KEY_INVALID' || status === 401 || status === 403) return 'Google says the Gemini key is not valid, or it may not use this model. Check the key in Settings.';
  if (status === 404) return `Google does not know the model "${model}". Change "gemini.model" in config/privacy.json.`;
  if (status === 429 && quota(body).noBilling) {
    return `The Google project this key belongs to may not use ${model} (its quota is 0, usually because billing is not turned on), so Google refuses every photo check. `
      + "Turn on billing for that project (aistudio.google.com, API keys, the key's project, Set up billing).";
  }
  if (status === 429) return `Gemini is over its rate limit right now${quota(body).wait ? ` (Google says wait ${Math.ceil(quota(body).wait)} seconds)` : ''}.`;
  return `Gemini answered HTTP ${status}${body?.error?.message ? `: ${body.error.message}` : ''}.`;
}

// A per-minute limit, or Google being briefly overloaded, is worth waiting out; nothing else is.
const worthWaiting = (status, body) => (status === 429 && !quota(body).noBilling) || status === 500 || status === 503;

// One question: { model, prompt, images:[{buffer, mime}], schema, temperature } → { data, usage }.
// deps: fetchFn, sleep, meter (its take('gemini') runs before every request and throws when a budget is spent).
export async function generateJson({ model, prompt, images = [], schema, temperature = 0 }, deps = {}) {
  const key = readSecrets().gemini?.apiKey;
  if (!key) throw new UserError('Add a Gemini API key in Settings → Connections to check photos for number plates.');
  const fetchFn = deps.fetchFn || fetch, sleep = deps.sleep || pause;
  const body = JSON.stringify({
    contents: [{ role: 'user', parts: [{ text: prompt }, ...images.map((i) => ({ inlineData: { mimeType: i.mime, data: i.buffer.toString('base64') } }))] }],
    generationConfig: { responseMimeType: 'application/json', responseSchema: schema, temperature },
  });
  const ask = async () => {
    await deps.meter?.take('gemini');
    try {
      return await fetchFn(`${API}/models/${encodeURIComponent(model)}:generateContent`, {
        method: 'POST', headers: { 'x-goog-api-key': key, 'content-type': 'application/json' }, signal: AbortSignal.timeout(deps.timeoutMs || TIMEOUT_MS), body,
      });
    } catch (e) {
      if (e.name === 'TimeoutError') throw new UserError(`Gemini did not answer within ${Math.round((deps.timeoutMs || TIMEOUT_MS) / 1000)} seconds.`);
      throw new UserError(`Could not reach Gemini: ${e.message}`);
    }
  };
  let res, json;
  // Waited out up to twice, at most a minute each; a project without billing or a bad key fails at once.
  for (let tries = 0; ; tries++) {
    res = await ask();
    json = await res.json().catch(() => null);
    if (res.ok || !worthWaiting(res.status, json) || tries === 2) break;
    await sleep(Math.min(quota(json).wait ?? 10, 60) * 1000);
  }
  if (!res.ok) throw new UserError(explain(res.status, json, model));
  const cand = json?.candidates?.[0];
  const text = cand?.content?.parts?.filter((p) => typeof p.text === 'string' && !p.thought).map((p) => p.text).join('');
  if (!text) {
    const why = json?.promptFeedback?.blockReason || cand?.finishReason;
    throw new UserError(`Gemini sent back no answer${why ? ` (${why})` : ''}.`);
  }
  let data;
  try { data = JSON.parse(text); } catch { throw new UserError('Gemini sent back an answer that is not valid JSON.'); }
  const u = json.usageMetadata || {};
  return { data, usage: { promptTokens: u.promptTokenCount || 0, outputTokens: (u.candidatesTokenCount || 0) + (u.thoughtsTokenCount || 0), totalTokens: u.totalTokenCount || 0 } };
}
