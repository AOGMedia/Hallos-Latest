/**
 * The free AI services AI players can ask, in the order they are tried.
 *
 * A "lane" is one model at one provider. Free allowances are counted per model
 * (Groq) or per account (the others), so each lane has its own daily cap and
 * per-minute pace. The caps sit a little under what the providers publish
 * (December 2026); if a provider lowers them, its 429 replies teach the chain
 * to stop early anyway (see chain.js).
 *
 * Every provider speaks the OpenAI chat-completions format. Keys only ever come
 * from the server's environment. Model lists can be replaced without a deploy:
 *
 *   GROQ_MODELS=openai/gpt-oss-120b@100,llama-3.3-70b-versatile@100
 *
 * (comma separated; "@n" is the daily cap, default 50). Overridden models are
 * sent without any extra model options.
 */
const PROVIDERS = [
  {
    key: 'groq',
    label: 'Groq',
    url: () => 'https://api.groq.com/openai/v1/chat/completions',
    apiKey: () => process.env.GROQ_API_KEY,
    modelsEnv: 'GROQ_MODELS',
    jsonMode: true,
    models: [
      { id: 'openai/gpt-oss-120b', perDay: 90, perMinute: 8, extra: { reasoning_effort: 'low' } },
      { id: 'llama-3.3-70b-versatile', perDay: 90, perMinute: 8 },
      { id: 'qwen/qwen3-32b', perDay: 90, perMinute: 8, extra: { reasoning_effort: 'none' } },
      { id: 'meta-llama/llama-4-scout-17b-16e-instruct', perDay: 90, perMinute: 8 },
      { id: 'openai/gpt-oss-20b', perDay: 90, perMinute: 8, extra: { reasoning_effort: 'low' } },
    ],
  },
  {
    key: 'gemini',
    label: 'Gemini',
    url: () => 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions',
    apiKey: () => process.env.GEMINI_API_KEY,
    modelsEnv: 'GEMINI_MODELS',
    jsonMode: true,
    models: [
      // "-latest" names follow Google's current model, so they survive renames.
      { id: 'gemini-flash-lite-latest', perDay: 450, perMinute: 12, extra: { reasoning_effort: 'low' } },
      { id: 'gemini-flash-latest', perDay: 18, perMinute: 4, extra: { reasoning_effort: 'low' } },
    ],
  },
  {
    key: 'openrouter',
    label: 'OpenRouter',
    url: () => 'https://openrouter.ai/api/v1/chat/completions',
    apiKey: () => process.env.OPENROUTER_API_KEY,
    modelsEnv: 'OPENROUTER_MODELS',
    jsonMode: false, // the free router picks a model; not all of them take JSON mode
    headers: { 'HTTP-Referer': 'https://hallos.net', 'X-Title': 'Hallos Quiz' },
    // The 50 free requests a day are shared by every free model, so one lane.
    models: [{ id: 'openrouter/free', perDay: 45, perMinute: 15 }],
  },
  {
    key: 'cloudflare',
    label: 'Cloudflare',
    url: () => `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(process.env.CLOUDFLARE_ACCOUNT_ID || '')}/ai/v1/chat/completions`,
    apiKey: () => (process.env.CLOUDFLARE_ACCOUNT_ID ? process.env.CLOUDFLARE_API_TOKEN : ''),
    modelsEnv: 'CLOUDFLARE_MODELS',
    jsonMode: false,
    // 10,000 free "neurons" a day; one batch of questions on this model uses roughly 120.
    models: [{ id: '@cf/meta/llama-3.3-70b-instruct-fp8-fast', perDay: 60, perMinute: 20 }],
  },
];

const DEFAULT_PER_DAY = 50;
const DEFAULT_PER_MINUTE = 10;

function modelsFromEnv(value) {
  return String(value || '')
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part) => {
      const at = part.lastIndexOf('@');
      const cap = at > 0 ? Number(part.slice(at + 1)) : NaN;
      const id = at > 0 && Number.isFinite(cap) ? part.slice(0, at) : part;
      return { id, perDay: Number.isFinite(cap) && cap > 0 ? Math.floor(cap) : DEFAULT_PER_DAY, perMinute: DEFAULT_PER_MINUTE };
    });
}

/** Every lane, configured or not, in the order they are tried. Read fresh each time (keys can change). */
function allLanes() {
  const lanes = [];
  for (const provider of PROVIDERS) {
    const fromEnv = modelsFromEnv(process.env[provider.modelsEnv]);
    const models = fromEnv.length ? fromEnv : provider.models;
    for (const model of models) {
      lanes.push({
        id: `${provider.key}:${model.id}`,
        provider: provider.key,
        label: provider.label,
        model: model.id,
        perDay: model.perDay,
        perMinute: model.perMinute,
        extra: model.extra || null,
        jsonMode: provider.jsonMode,
        headers: provider.headers || {},
        url: provider.url,
        apiKey: provider.apiKey,
        configured: Boolean(provider.apiKey()),
      });
    }
  }
  return lanes;
}

module.exports = { allLanes, modelsFromEnv, PROVIDERS };
