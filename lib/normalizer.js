// lib/normalizer.js — Normalizer Interface + Implementations
//
// INormalizer defines the contract for all normalization engines.
// LocalNormalizer implements it using compromise.js (offline NLP).
// AINormalizer sends words to an AI provider (OpenAI, Gemini, Anthropic or a
// local Ollama server) in batches (one request per chunk of words, not one per
// word) using an editable system prompt.
//
// Usage:
//   const normalizer = getNormalizer(settings);
//   const { canonical, pos } = await normalizer.normalize('playing');
//   // → { canonical: 'to play', pos: 'verb' }
//
// The result is always a SUGGESTION — the user confirms or overrides in the dashboard.

// ── Base class / Interface ─────────────────────────────────────────────────────

class INormalizer {
  /**
   * Normalizes a raw English word or phrase into its canonical learning form.
   *
   * @param {string} word        — raw input, e.g. "playing", "awesome", "can't help telling"
   * @param {string} [pos]       — optional hint: 'verb'|'adj'|'adv'|'noun'|'phrase'|''
   * @param {string} [translation] — optional translation (e.g. Ukrainian), used as a POS
   *                                 tiebreaker when the English word is morphologically ambiguous
   * @returns {Promise<{ canonical: string, pos: string }>}
   *   canonical — suggested canonical form, e.g. "to play", "(adj) awesome"
   *   pos       — detected or confirmed POS tag
   */
  // eslint-disable-next-line no-unused-vars
  async normalize(word, pos = '', translation = '') {
    throw new Error('INormalizer.normalize() must be implemented by a subclass');
  }

  /**
   * Normalizes many words. The default runs normalize() one by one; engines
   * that can do better (e.g. one API request per chunk) override it.
   *
   * @param {Array<{ word: string, pos?: string, translation?: string }>} items
   * @param {(done: number, total: number) => void} [onProgress]
   * @returns {Promise<Array<{ canonical: string, pos: string, translation?: string }>>}
   *   results in the same order as `items`. `translation` is present only when
   *   the engine suggests a new translation.
   */
  async normalizeBatch(items, onProgress) {
    const results = [];
    for (const it of items) {
      results.push(await this.normalize(it.word, it.pos || '', it.translation || ''));
      if (onProgress) onProgress(results.length, items.length);
    }
    return results;
  }
}

// ── LocalNormalizer ────────────────────────────────────────────────────────────

/**
 * Implements INormalizer using compromise.js (bundled offline NLP library).
 * compromise.js must be loaded before this script (via <script> or importScripts).
 */
class LocalNormalizer extends INormalizer {

  /**
   * Object pronouns that are replaced with 'sth' in phrases.
   * @type {Set<string>}
   */
  static OBJ_PRONOUNS = new Set([
    'it', 'him', 'her', 'them', 'something', 'someone',
    'anything', 'everything', 'sb', 'sth',
  ]);

  /**
   * @param {Function} nlpFn — the compromise `nlp` function (default: global `nlp`)
   */
  constructor(nlpFn) {
    super();
    // In the extension context, compromise.js is loaded as a script tag / importScripts
    // and exposes itself as a global. Allow injection for testing.
    this._nlp = nlpFn || (typeof nlp !== 'undefined' ? nlp : null);
  }

  async normalize(word, pos = '', translation = '') {
    const input = (word || '').trim();
    if (!input) return { canonical: '', pos: '' };

    // If the user already provided a POS hint, use a targeted pipeline
    if (pos) {
      return this._normalizeWithHint(input, pos);
    }

    const words = input.split(/\s+/);
    const isPhrase = words.length > 1;

    // ── Phrase handling ──────────────────────────────────────────────────────
    if (isPhrase) {
      return this._normalizePhrase(input, words);
    }

    // ── Single-word NLP detection ────────────────────────────────────────────
    return this._normalizeSingleWord(input, (translation || '').trim());
  }

  // ── Private helpers ────────────────────────────────────────────────────────

  /**
   * Normalizes a single word using compromise POS detection.
   *
   * When the word is ambiguous — i.e. compromise tags it as a verb but it also
   * qualifies as a noun (e.g. "bank", "bear", "fly") — the translation is used
   * as a tiebreaker via `_inferPosFromTranslation()`.
   *
   * Explicit priority when NOT ambiguous: verb → adverb → adjective → noun → fallback
   * (adverb before adjective because many -ly words are both)
   *
   * @param {string} word
   * @param {string} [translation] — translated form, used as POS tiebreaker
   * @returns {{ canonical: string, pos: string }}
   */
  _normalizeSingleWord(word, translation = '') {
    if (!this._nlp) {
      // compromise not loaded — return as-is
      return { canonical: word, pos: '' };
    }

    const doc = this._nlp(word);

    const isVerb = doc.verbs().length > 0;
    const isNoun = doc.nouns().length > 0;
    const isAdv  = doc.adverbs().length > 0;
    const isAdj  = doc.adjectives().length > 0;

    // ── Ambiguity resolution ─────────────────────────────────────────────────
    // Many common English words are both verbs and nouns (bank, bear, fly, hit,
    // run, etc.). When compromise tags a word as a verb but it is also a noun,
    // use the translation as a tiebreaker before blindly applying verb rules.
    if (isVerb && isNoun && translation) {
      const hinted = this._inferPosFromTranslation(translation);
      if (hinted === 'noun') {
        return this._nounResult(doc, word);
      }
      if (hinted === 'adj') {
        return { canonical: `(adj) ${word}`, pos: 'adj' };
      }
      if (hinted === 'adv') {
        return { canonical: `(adv) ${word}`, pos: 'adv' };
      }
      // hinted === 'verb' or null → fall through to normal priority order below
    }

    // ── Normal priority order ────────────────────────────────────────────────

    // Verb check
    if (isVerb) {
      const base = doc.verbs().toInfinitive().out('text') || word;
      return { canonical: `to ${base}`, pos: 'verb' };
    }

    // Adverb check (before adjective — -ly words get misclassified as adj sometimes)
    if (isAdv) {
      return { canonical: `(adv) ${word}`, pos: 'adv' };
    }

    // Adjective check
    if (isAdj) {
      return { canonical: `(adj) ${word}`, pos: 'adj' };
    }

    // Noun check
    if (isNoun) {
      return this._nounResult(doc, word);
    }

    // Fallback: return as-is, no POS detected
    return { canonical: word, pos: '' };
  }

  /**
   * Builds the canonical form for a noun: "a <noun>", "an <noun>" or "(unc) <noun>".
   * Countability comes from compromise's `Uncountable` tag (lexicon-based, so
   * not exhaustive — the user can still override in the dashboard).
   *
   * @param {object|null} doc  — compromise doc for `word` (null if nlp unavailable)
   * @param {string} word
   * @returns {{ canonical: string, pos: string }}
   */
  _nounResult(doc, word) {
    let singular = word;
    let uncountable = false;
    if (doc) {
      singular = doc.nouns().toSingular().out('text') || word;
      uncountable = doc.has('#Uncountable');
    }
    if (uncountable) return { canonical: `(unc) ${singular}`, pos: 'noun' };
    return { canonical: `${this._indefiniteArticle(singular)} ${singular}`, pos: 'noun' };
  }

  /**
   * Chooses "a" or "an" by the first *sound* of the word (heuristic).
   * @param {string} word
   * @returns {'a'|'an'}
   */
  _indefiniteArticle(word) {
    const w = word.trim().toLowerCase();
    // Vowel letter, but consonant sound: university, user, one, European…
    if (/^(uni(?!n)|use|usu|uti|eu|one|once|ubiq|uran|urin)/.test(w)) return 'a';
    // Silent h: hour, honest, honor, heir
    if (/^(hour|honest|honou?r|heir)/.test(w)) return 'an';
    return /^[aeiou]/.test(w) ? 'an' : 'a';
  }

  /**
   * Infers the likely POS of the *English* source word by inspecting morphological
   * patterns in the translation (Ukrainian / Russian).
   *
   * This is a heuristic, not a full morphological parser. It covers the most
   * common endings well enough to break verb-vs-noun ambiguity for typical
   * vocabulary words.
   *
   * Returns: 'noun' | 'verb' | 'adj' | 'adv' | null
   *   null means the translation gives no useful signal.
   *
   * @param {string} translation
   * @returns {string|null}
   */
  _inferPosFromTranslation(translation) {
    if (!translation) return null;

    const t = translation.trim().toLowerCase();

    // ── Multi-word: likely a phrase — no POS hint ────────────────────────────
    if (/\s/.test(t)) return null;

    // ── Adverb endings (uk/ru) ───────────────────────────────────────────────
    // -но, -ньо, -ко, -ше, -же  (e.g. швидко, добре, краще)
    if (/но$|ньо$|ко$|ше$|же$/.test(t)) return 'adv';

    // ── Adjective endings (uk/ru) ────────────────────────────────────────────
    // -ий, -ій, -ій, -ый, -ой, -ій, -а (short adj), -е (neuter short)
    // nominative long form: -ний/-ній/-дній/-зній + gender
    if (/ний$|ній$|дній$|зній$|ський$|зький$|цький$/.test(t)) return 'adj';
    if (/[ьь]?(ий|ій|ый|ой)$/.test(t)) return 'adj';
    // Participial / adjectival forms ending in -ний are already above

    // ── Verb endings (uk/ru infinitive) ─────────────────────────────────────
    // Ukrainian: -ти, -ться, -ти, -тись
    // Russian:   -ть, -ться, -чь
    if (/ти$|тись$|тися$|ть$|ться$|чь$/.test(t)) return 'verb';

    // ── Noun endings (uk/ru) — broad but reliable ────────────────────────────
    // Masculine: ending in consonant, -ь, -й
    // Feminine:  -а, -я, -ість, -ість, -ість
    // Neuter:    -о, -е, -я, -ення, -ання
    // The key insight: if it's NOT a verb/adj/adv and ends in a typical noun
    // pattern, call it a noun.
    if (/ість$|ість$|ення$|ання$|ство$|ство$/.test(t)) return 'noun';
    if (/[аяоеє]$/.test(t)) return 'noun';   // neuter / feminine
    if (/ь$/.test(t)) return 'noun';           // soft-sign masculine/feminine noun
    if (/й$/.test(t)) return null;             // could be adj short form — no signal

    // Ends in a hard consonant → likely masculine noun (банк, ліс, стіл…)
    if (/[бвгґджзклмнпрстфхцчшщ]$/i.test(t)) return 'noun';

    return null;
  }

  /**
   * Normalizes a multi-word phrase by applying pattern-based rules.
   *
   * Rules (in order):
   *   1. Last word ends in -ing → replace with Ving  ("can't help telling" → "can't help Ving")
   *   2. Last word is an object pronoun → replace with sth  ("can't stand it" → "can't stand sth")
   *   3. Otherwise return as-is with pos='phrase'
   *
   * @param {string} phrase
   * @param {string[]} words  — pre-split array
   * @returns {{ canonical: string, pos: string }}
   */
  _normalizePhrase(phrase, words) {
    const lastWord = words[words.length - 1];
    const lastLower = lastWord.toLowerCase().replace(/[.,!?;:]$/, '');

    if (lastWord.endsWith('ing')) {
      const canonical = [...words.slice(0, -1), 'Ving'].join(' ');
      return { canonical, pos: 'phrase' };
    }

    if (LocalNormalizer.OBJ_PRONOUNS.has(lastLower)) {
      const canonical = [...words.slice(0, -1), 'sth'].join(' ');
      return { canonical, pos: 'phrase' };
    }

    return { canonical: phrase, pos: 'phrase' };
  }

  /**
   * Normalizes using an explicit POS hint (bypasses auto-detection).
   * Used when the user sets POS manually in the dashboard and re-normalizes.
   *
   * @param {string} word
   * @param {string} pos
   * @returns {{ canonical: string, pos: string }}
   */
  _normalizeWithHint(word, pos) {
    switch (pos) {
      case 'verb': {
        let base = word;
        if (this._nlp) {
          const inf = this._nlp(word).verbs().toInfinitive().out('text');
          if (inf) base = inf;
        }
        return { canonical: `to ${base}`, pos: 'verb' };
      }
      case 'adj':
        return { canonical: `(adj) ${word}`, pos: 'adj' };
      case 'adv':
        return { canonical: `(adv) ${word}`, pos: 'adv' };
      case 'noun': {
        return this._nounResult(this._nlp ? this._nlp(word) : null, word);
      }
      case 'phrase': {
        const words = word.split(/\s+/);
        return this._normalizePhrase(word, words);
      }
      default:
        return { canonical: word, pos };
    }
  }
}

// ── AI normalization ───────────────────────────────────────────────────────────

/** Path of the bundled default system prompt, relative to the extension root. */
const DEFAULT_NORMALIZATION_PROMPT_PATH = 'lib/prompts/normalization-prompt.md';

let _defaultPromptCache = null;

/**
 * Loads the bundled default normalization prompt (cached after the first call).
 * Works from extension pages (dashboard), which may fetch their own files.
 * @returns {Promise<string>}
 */
async function loadDefaultNormalizationPrompt() {
  if (_defaultPromptCache !== null) return _defaultPromptCache;
  const ext = typeof browser !== 'undefined' && browser.runtime ? browser
            : typeof chrome  !== 'undefined' && chrome.runtime  ? chrome : null;
  const url = ext ? ext.runtime.getURL(DEFAULT_NORMALIZATION_PROMPT_PATH)
                  : '../' + DEFAULT_NORMALIZATION_PROMPT_PATH;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Cannot load default prompt (${res.status})`);
  _defaultPromptCache = (await res.text()).trim();
  return _defaultPromptCache;
}

const AI_POS_VALUES = ['verb', 'adj', 'adv', 'noun', 'phrase', ''];

/** JSON Schema of the reply: { items: [{ id, canonical, translation, pos }] } */
const AI_RESULT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['items'],
  properties: {
    items: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['id', 'canonical', 'translation', 'pos'],
        properties: {
          id:          { type: 'integer' },
          canonical:   { type: 'string' },
          translation: { type: 'string' },
          pos:         { type: 'string', enum: AI_POS_VALUES },
        },
      },
    },
  },
};

/** Appended to the user's prompt; describes the batch input and reply format. */
const AI_FORMAT_INSTRUCTIONS = [
  '## Input and output format',
  'The user message is a JSON object {"items": [...]}. Each item has:',
  '- "id": integer, echo it back unchanged',
  '- "word": the English word or phrase',
  '- "translation": its translation (may be empty)',
  '- "pos": a part-of-speech hint, one of verb|adj|adv|noun|phrase, or "" if unknown',
  '',
  'Apply the rules above to every item independently and reply with only a JSON object ' +
  '{"items": [...]} holding one result per item, in any order, with:',
  '- "id": the item id',
  '- "canonical": the normalized English form. Never empty: if no rule applies, copy the word',
  '- "translation": the translation, rewritten only when a rule says so; otherwise copy it unchanged',
  '- "pos": verb|adj|adv|noun|phrase, or "" if none fits',
  'Where the rules show a result as `<english> - <translation>`, put the English part ' +
  'in "canonical" and the part after " - " in "translation".',
  'Never skip an item, never merge items.',
].join('\n');

/**
 * POSTs JSON and returns the parsed reply; throws with the provider's message.
 * @param {string} label — provider name for error messages
 */
async function postJson(label, url, headers, body) {
  let res;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(body),
    });
  } catch (err) {
    throw new Error(`${label} request failed: ${err.message}`);
  }
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    const e = data && data.error;
    const msg = (e && (e.message || (typeof e === 'string' ? e : ''))) || res.statusText;
    throw new Error(`${label} ${res.status}: ${msg}`);
  }
  return data;
}

// ── Providers ──────────────────────────────────────────────────────────────────
// Each provider sends one request: complete(systemPrompt, userText) → reply text
// (a JSON string that should match AI_RESULT_SCHEMA).

/** OpenAI Chat Completions with Structured Outputs. */
class OpenAIProvider {
  static LABEL = 'OpenAI';
  static DEFAULT_MODEL = 'gpt-4.1-mini';
  static NEEDS_KEY = true;

  constructor({ apiKey, model }) {
    this.apiKey = apiKey;
    this.model  = model || OpenAIProvider.DEFAULT_MODEL;
  }

  async complete(system, user) {
    const data = await postJson('OpenAI', 'https://api.openai.com/v1/chat/completions',
      { Authorization: `Bearer ${this.apiKey}` },
      {
        model: this.model,
        messages: [
          { role: 'system', content: system },
          { role: 'user',   content: user },
        ],
        response_format: {
          type: 'json_schema',
          json_schema: { name: 'normalized_words', strict: true, schema: AI_RESULT_SCHEMA },
        },
      });
    const msg = data && data.choices && data.choices[0] && data.choices[0].message;
    if (!msg || msg.refusal) throw new Error(`OpenAI refused: ${(msg && msg.refusal) || 'empty response'}`);
    return msg.content;
  }
}

/** Google Gemini generateContent with a response schema. */
class GeminiProvider {
  static LABEL = 'Gemini';
  static DEFAULT_MODEL = 'gemini-2.5-flash';
  static NEEDS_KEY = true;

  /** Gemini's responseSchema is an OpenAPI subset: no additionalProperties. */
  static SCHEMA = {
    type: 'OBJECT',
    required: ['items'],
    properties: {
      items: {
        type: 'ARRAY',
        items: {
          type: 'OBJECT',
          required: ['id', 'canonical', 'translation', 'pos'],
          properties: {
            id:          { type: 'INTEGER' },
            canonical:   { type: 'STRING' },
            translation: { type: 'STRING' },
            pos:         { type: 'STRING' },
          },
        },
      },
    },
  };

  constructor({ apiKey, model }) {
    this.apiKey = apiKey;
    this.model  = model || GeminiProvider.DEFAULT_MODEL;
  }

  async complete(system, user) {
    const url = 'https://generativelanguage.googleapis.com/v1beta/models/' +
                `${encodeURIComponent(this.model)}:generateContent`;
    const data = await postJson('Gemini', url, { 'x-goog-api-key': this.apiKey }, {
      systemInstruction: { parts: [{ text: system }] },
      contents: [{ role: 'user', parts: [{ text: user }] }],
      generationConfig: {
        responseMimeType: 'application/json',
        responseSchema: GeminiProvider.SCHEMA,
      },
    });
    const cand = data && data.candidates && data.candidates[0];
    const parts = cand && cand.content && cand.content.parts;
    if (!parts || !parts.length) {
      const why = (cand && cand.finishReason) ||
                  (data && data.promptFeedback && data.promptFeedback.blockReason) || 'empty response';
      throw new Error(`Gemini returned no text (${why})`);
    }
    return parts.map(p => p.text || '').join('');
  }
}

/**
 * Anthropic Messages API (raw fetch: the extension has no bundler, so the
 * official SDK cannot be loaded here) with structured JSON output.
 */
class AnthropicProvider {
  static LABEL = 'Anthropic';
  static DEFAULT_MODEL = 'claude-opus-5-5';
  static NEEDS_KEY = true;
  /** Models that accept server-side refusal fallbacks (fallbacks: "default"). */
  static FALLBACK_MODELS = new Set([
    'claude-fable-5-2', 'claude-fable-5-1', 'claude-opus-5-5', 'claude-opus-5', 'claude-sonnet-5-5',
  ]);

  constructor({ apiKey, model }) {
    this.apiKey = apiKey;
    this.model  = model || AnthropicProvider.DEFAULT_MODEL;
  }

  async complete(system, user) {
    const headers = {
      'x-api-key': this.apiKey,
      'anthropic-version': '2026-10-21',
      // Required for calls made directly from a browser (CORS).
      'anthropic-dangerous-direct-browser-access': 'true',
    };
    const body = {
      model: this.model,
      max_tokens: 16000,
      system,
      messages: [{ role: 'user', content: user }],
      output_config: { format: { type: 'json_schema', schema: AI_RESULT_SCHEMA } },
    };
    if (AnthropicProvider.FALLBACK_MODELS.has(this.model)) {
      // On a safety decline, let the API re-run the request on a fallback model.
      headers['anthropic-beta'] = 'server-side-fallback-2026-07-01';
      body.fallbacks = 'default';
    }
    const data = await postJson('Anthropic', 'https://api.anthropic.com/v1/messages', headers, body);
    if (data.stop_reason === 'refusal') throw new Error('Anthropic declined the request');
    if (data.stop_reason === 'max_tokens') throw new Error('Anthropic reply was cut off (max_tokens)');
    const text = (data.content || []).filter(b => b.type === 'text').map(b => b.text).join('');
    if (!text) throw new Error('Anthropic returned an empty response');
    return text;
  }
}

/** Local Ollama server (/api/chat) with a JSON-schema "format". */
class OllamaProvider {
  static LABEL = 'Ollama';
  static DEFAULT_MODEL = 'gpt-oss:20b';
  static DEFAULT_URL = 'http://localhost:11434';
  static NEEDS_KEY = false;

  constructor({ model, baseUrl }) {
    this.model   = model || OllamaProvider.DEFAULT_MODEL;
    this.baseUrl = (baseUrl || OllamaProvider.DEFAULT_URL).replace(/\/+$/, '');
  }

  async complete(system, user) {
    let data;
    try {
      data = await postJson('Ollama', `${this.baseUrl}/api/chat`, {}, {
        model: this.model,
        stream: false,
        format: AI_RESULT_SCHEMA,
        options: { temperature: 0 },
        messages: [
          { role: 'system', content: system },
          { role: 'user',   content: user },
        ],
      });
    } catch (err) {
      if (/Ollama 403/.test(err.message) || /request failed/.test(err.message)) {
        throw new Error(await this._diagnose(err));
      }
      throw err;
    }
    const text = data && data.message && data.message.content;
    if (!text) throw new Error('Ollama returned an empty response');
    return text;
  }
}

/**
 * Ollama-specific error text. Ollama rejects browser origins it does not know
 * (chrome-extension://, moz-extension://) with 403 and no CORS headers, which
 * the browser reports as a generic network error. A no-cors probe tells that
 * case apart from "server not running".
 */
OllamaProvider.prototype._diagnose = async function (err) {
  const origin = typeof location !== 'undefined' && location.origin ? location.origin : 'this extension';
  const originsHelp = 'Allow the extension in Ollama: set OLLAMA_ORIGINS="chrome-extension://*,moz-extension://*" ' +
                      'for the Ollama server and restart it (see README → AI normalization).';
  if (/Ollama 403/.test(err.message)) return `Ollama refused ${origin} (403). ${originsHelp}`;
  try {
    await fetch(`${this.baseUrl}/api/version`, { mode: 'no-cors' });
    return `Ollama at ${this.baseUrl} is running but blocks requests from ${origin} (CORS). ${originsHelp}`;
  } catch (_) {
    return `Cannot reach Ollama at ${this.baseUrl}. Is it running? (${err.message})`;
  }
};

/** Provider id → class. Ids are stored in settings.aiProvider. */
const AI_PROVIDERS = {
  openai:    OpenAIProvider,
  gemini:    GeminiProvider,
  anthropic: AnthropicProvider,
  ollama:    OllamaProvider,
};

/**
 * AI-based normalization with any provider from AI_PROVIDERS.
 *
 * Words are sent in chunks: one request carries the system prompt once plus up
 * to BATCH_SIZE words as a JSON array, so N words cost ceil(N / BATCH_SIZE)
 * requests instead of N.
 *
 * The system prompt (user-editable in Settings) holds the normalization rules.
 * A fixed format block is appended to it, and the reply is constrained with a
 * JSON schema where the provider supports it, so editing the rules cannot
 * break parsing.
 *
 * Unlike LocalNormalizer, the prompt may also rewrite the translation (e.g.
 * past → present, irregular verb forms), so results carry `translation`.
 */
class AINormalizer extends INormalizer {
  static BATCH_SIZE = 25;

  /**
   * @param {string} providerId — key of AI_PROVIDERS
   * @param {{ apiKey?: string, model?: string, baseUrl?: string }} providerOpts
   * @param {string} [systemPrompt] — '' → the bundled default prompt is used
   */
  constructor(providerId, providerOpts = {}, systemPrompt = '') {
    super();
    const Provider = AI_PROVIDERS[providerId];
    if (!Provider) throw new Error(`Unknown AI provider: ${providerId}`);
    this._Provider     = Provider;
    this._apiKey       = (providerOpts.apiKey || '').trim();
    this._provider     = new Provider({
      apiKey:  this._apiKey,
      model:   (providerOpts.model || '').trim(),
      baseUrl: (providerOpts.baseUrl || '').trim(),
    });
    this._systemPrompt = (systemPrompt || '').trim();
    // Used for single words the model leaves empty (small local models do).
    this._fallback = new LocalNormalizer();
  }

  async normalize(word, pos = '', translation = '') {
    const [result] = await this.normalizeBatch([{ word, pos, translation }]);
    return result;
  }

  async normalizeBatch(items, onProgress) {
    if (this._Provider.NEEDS_KEY && !this._apiKey) {
      // REQ-12: no key → no calls. Fail loudly instead of silently using another engine.
      throw new Error(`${this._Provider.LABEL} API key is not set (Settings → AI Provider)`);
    }
    const rules = this._systemPrompt || await loadDefaultNormalizationPrompt();
    const systemPrompt = `${rules}\n\n${AI_FORMAT_INSTRUCTIONS}`;

    const results = new Array(items.length);
    const size = AINormalizer.BATCH_SIZE;
    let done = 0;
    for (let start = 0; start < items.length; start += size) {
      const chunk = items.slice(start, start + size);
      const chunkResults = await this._requestChunk(systemPrompt, chunk);
      chunkResults.forEach((r, i) => { results[start + i] = r; });
      done += chunk.length;
      if (onProgress) onProgress(done, items.length);
    }
    return results;
  }

  /**
   * Sends one chunk of words in a single request.
   * @returns {Promise<Array<{ canonical: string, pos: string, translation: string }>>}
   *   aligned with `chunk`
   */
  async _requestChunk(systemPrompt, chunk) {
    const label = this._Provider.LABEL;
    const payload = {
      items: chunk.map((it, i) => ({
        id:          i,
        word:        (it.word || '').trim(),
        translation: (it.translation || '').trim(),
        pos:         it.pos || '',
      })),
    };

    const text = await this._provider.complete(systemPrompt, JSON.stringify(payload));

    let parsed;
    try {
      // Tolerate a ```json fence from providers without strict JSON mode.
      parsed = JSON.parse(String(text).trim().replace(/^```(?:json)?\s*|\s*```$/g, ''));
    } catch (_) {
      throw new Error(`${label} returned invalid JSON`);
    }

    const byId = new Map((parsed.items || []).map(r => [Number(r.id), r]));
    const results = [];
    for (const it of payload.items) {
      const r = byId.get(it.id);
      if (!r || !String(r.canonical || '').trim()) {
        // The model skipped this word or left it empty — normalize it offline
        // instead of failing the whole batch.
        console.warn(`[Vocabular] ${label} returned no result for "${it.word}", using local normalizer`);
        results.push(await this._fallback.normalize(it.word, it.pos, it.translation));
        continue;
      }
      const pos = AI_POS_VALUES.includes(r.pos) ? r.pos : '';
      let canonical   = String(r.canonical).trim();
      let translation = String(r.translation || '').trim();
      // Some models put "english - translation" into canonical; split it.
      const dash = canonical.indexOf(' - ');
      if (dash > 0) {
        translation = translation || canonical.slice(dash + 3).trim();
        canonical   = canonical.slice(0, dash).trim();
      }
      results.push({
        canonical,
        pos:         pos || it.pos || '',
        translation: translation || it.translation,
      });
    }
    if (!results.some((r, i) => byId.has(payload.items[i].id) && String(byId.get(payload.items[i].id).canonical || '').trim())) {
      throw new Error(`${label} returned no usable results — try a larger model`);
    }
    return results;
  }
}

// ── Factory ────────────────────────────────────────────────────────────────────

/**
 * Returns the correct normalizer implementation based on settings.
 *
 * normalizerEngine: 'local' | 'ai' ('openai' from older versions means 'ai').
 * For 'ai', settings.aiProvider picks the provider, and its key / model / URL
 * come from `<provider>ApiKey`, `<provider>Model` and `ollamaUrl`.
 *
 * @param {Object} settings
 * @param {Function} [nlpFn] — optional compromise function override (for testing)
 * @returns {INormalizer}
 */
function getNormalizer(settings, nlpFn) {
  const s = settings || {};
  const engine = s.normalizerEngine || 'local';
  if (engine === 'ai' || engine === 'openai') {
    const provider = AI_PROVIDERS[s.aiProvider] ? s.aiProvider : 'openai';
    return new AINormalizer(provider, {
      apiKey:  s[`${provider}ApiKey`],
      model:   s[`${provider}Model`],
      baseUrl: provider === 'ollama' ? s.ollamaUrl : '',
    }, s.normalizationPrompt);
  }
  return new LocalNormalizer(nlpFn);
}
