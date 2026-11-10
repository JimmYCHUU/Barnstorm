// Optional caption polish with Claude (the studio's "Polish the chosen caption with Claude" button; the autopilot never
// calls it). Facts are protected: the rewrite is refused if it adds a number, drops the link or a hashtag, or uses a banned
// phrase, and the post's QA runs again afterwards. One plain request to the Messages API, so Barnstorm needs no SDK package
// (Jim, 10 Nov 2026: no dependencies Barnstorm can do without).
import { readSecrets } from '../secrets.js';
import { rulesConfig, checkCopy } from '../text/rules.js';
import { UserError } from '../errors.js';

const MODEL = 'claude-opus-5-5';
const numbers = (s) => new Set((String(s).match(/\d[\d,.]*\d|\d/g) || []).map((n) => n.replace(/[.,]$/, '')));
const links = (s) => String(s).match(/\b[a-z0-9-]+\.(?:ie|uk|us|mt|cy|com)\S*/gi) || [];
const tags = (s) => String(s).match(/#\w+/g) || [];

function systemPrompt(market) {
  const never = rulesConfig().never.map((n) => n.phrase).join('; ');
  return [
    `You polish Facebook and Instagram captions for ${market.brand}, which sells Japanese used cars to buyers in ${market.country} from Japan.`,
    `Make the caption warmer and livelier, in ${market.spelling === 'us' ? 'American' : 'British'} English, keeping its structure, line breaks and emojis.`,
    'Keep every number, date, day name, price, link and hashtag exactly as written, and add no new facts or claims.',
    `Never use these words or phrases: ${never}.`,
    'Reply with the caption only.',
  ].join('\n');
}

const API = 'https://api.anthropic.com/v1/messages';

// What a failed request means for the person pressing the button.
function explain(status, body) {
  if (status === 401 || status === 403) return 'Anthropic says the API key is not valid. Check it in Settings → Connections.';
  if (status === 429 || status === 529) return 'Claude is busy or rate-limited right now. Try the polish again in a minute.';
  return `Claude answered HTTP ${status}${body?.error?.message ? `: ${body.error.message}` : ''}. The original is kept.`;
}

// deps: { fetchFn, apiKey } for tests; otherwise fetch and the key in Settings (or ANTHROPIC_API_KEY).
export async function polishCaption(text, { market }, deps = {}) {
  const key = deps.apiKey || readSecrets().anthropic?.apiKey;
  if (!key) throw new UserError('Add an Anthropic API key in Settings to use caption polish.');
  let res;
  try {
    res = await (deps.fetchFn || fetch)(API, {
      method: 'POST',
      headers: {
        'x-api-key': key, 'anthropic-version': '2026-10-21', 'content-type': 'application/json',
        // On a policy decline the API re-runs the request on the routed fallback model within the same call.
        'anthropic-beta': 'server-side-fallback-2026-07-01',
      },
      body: JSON.stringify({
        model: MODEL,
        max_tokens: 8000,
        output_config: { effort: 'low' },
        fallbacks: 'default',
        system: systemPrompt(market),
        messages: [{ role: 'user', content: `Polish this caption:\n\n${text}` }],
      }),
      signal: AbortSignal.timeout(120000),
    });
  } catch (e) {
    throw new UserError(`Could not reach Claude (${e.message}). The original is kept.`);
  }
  const response = await res.json().catch(() => null);
  if (!res.ok) throw new UserError(explain(res.status, response));
  if (response?.stop_reason === 'refusal') throw new UserError('Claude declined to rewrite this caption; the original is kept.');
  const out = (response?.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('').trim();
  if (!out) throw new UserError('Claude returned an empty caption; the original is kept.');

  const before = numbers(text);
  const added = [...numbers(out)].filter((n) => !before.has(n));
  if (added.length) throw new UserError(`The rewrite added a number (${added.join(', ')}) that is not in the original; the original is kept.`);
  const lostLinks = links(text).filter((l) => !out.includes(l));
  if (lostLinks.length) throw new UserError(`The rewrite dropped the link ${lostLinks[0]}; the original is kept.`);
  const lostTags = tags(text).filter((t) => !out.includes(t));
  if (lostTags.length) throw new UserError(`The rewrite dropped ${lostTags.join(' ')}; the original is kept.`);
  const banned = checkCopy(out, market).filter((r) => r.severity === 'error');
  if (banned.length) throw new UserError(`The rewrite used "${banned[0].phrase}"; the original is kept.`);
  return out;
}
