// lib/storage.js — Storage Service
//
// Single access point for all extension data stored in chrome.storage.local.
// No other module should call chrome.storage directly.
//
// Storage keys (prefixed to avoid collisions):
//   voc_words    → Word[]
//   voc_groups   → Group[]
//   voc_settings → Settings
//
// ─── Type Definitions ────────────────────────────────────────────────────────
//
// @typedef {Object} Word
// @property {string}      id          — UUID
// @property {string}      word        — raw source text as typed/saved
// @property {string}      translation — raw translation as saved
// @property {string}      langFrom    — source language code, e.g. "en"
// @property {string}      langTo      — target language code, e.g. "uk"
// @property {string}      canonical   — normalized form (empty until normalized)
// @property {string}      pos         — 'verb'|'adj'|'adv'|'noun'|'phrase'|''
// @property {string}      status      — 'raw'|'normalized'|'grouped'|'exported'
// @property {string|null} groupId     — foreign key to Group.id
// @property {string}      savedAt     — ISO 8601 datetime string
// @property {string}      notes       — free-form user notes
//
// @typedef {Object} Group
// @property {string}      id          — UUID
// @property {string}      name        — display name, e.g. "Set 1"
// @property {string}      createdAt   — ISO 8601 datetime
// @property {string|null} exportedAt  — ISO 8601 datetime or null
//
// @typedef {Object} Settings
// @property {number} groupSize          — words per Quizlet set (default 50)
// @property {string} exportTermSep      — separator between term and definition (default '\t')
// @property {string} exportRowSep       — separator between rows (default '\n')
// @property {string} normalizerEngine   — 'local' | 'ai' (legacy 'openai' is read as 'ai')
// @property {string} dedupeEngine       — 'local' | 'openai'
// @property {string} aiProvider         — 'openai' | 'gemini' | 'anthropic' | 'ollama'
// @property {string} openaiApiKey       — per-provider keys and models, stored locally,
// @property {string} openaiModel          used only when normalizerEngine = 'ai'
// @property {string} geminiApiKey
// @property {string} geminiModel
// @property {string} anthropicApiKey
// @property {string} anthropicModel
// @property {string} ollamaUrl          — local Ollama server (no key)
// @property {string} ollamaModel
// @property {string} normalizationPrompt — AI normalizer system prompt; '' = bundled default
//                                         (lib/prompts/normalization-prompt.md)
//
// ─────────────────────────────────────────────────────────────────────────────

const KEYS = {
  WORDS:    'voc_words',
  GROUPS:   'voc_groups',
  SETTINGS: 'voc_settings',
};

/** Default settings — merged with stored values on every getSettings() call */
const DEFAULT_SETTINGS = {
  groupSize:        50,
  exportTermSep:    '\t',
  exportRowSep:     '\n',
  normalizerEngine: 'local',
  dedupeEngine:     'local',
  aiProvider:       'openai',
  openaiApiKey:     '',
  openaiModel:      'gpt-4.1-mini',
  geminiApiKey:     '',
  geminiModel:      'gemini-2.5-flash',
  anthropicApiKey:  '',
  anthropicModel:   'claude-opus-5-5',
  ollamaUrl:        'http://localhost:11434',
  ollamaModel:      'gpt-oss:20b',
  normalizationPrompt: '',
};

// ─── Low-level chrome.storage helpers ────────────────────────────────────────

/**
 * Reads one or more keys from chrome.storage.local.
 * @param {string|string[]} keys
 * @returns {Promise<Object>}
 */
function chromeGet(keys) {
  return new Promise((resolve, reject) => {
    chrome.storage.local.get(keys, result => {
      if (chrome.runtime.lastError) {
        reject(new Error(chrome.runtime.lastError.message));
      } else {
        resolve(result);
      }
    });
  });
}

/**
 * Writes an object of key→value pairs to chrome.storage.local.
 * @param {Object} items
 * @returns {Promise<void>}
 */
function chromeSet(items) {
  return new Promise((resolve, reject) => {
    chrome.storage.local.set(items, () => {
      if (chrome.runtime.lastError) {
        reject(new Error(chrome.runtime.lastError.message));
      } else {
        resolve();
      }
    });
  });
}

// ─── Storage Service ──────────────────────────────────────────────────────────

const storage = {

  // ── Words ──────────────────────────────────────────────────────────────────

  /**
   * Returns all saved words, ordered by savedAt ascending (oldest first).
   * @returns {Promise<Word[]>}
   */
  async getWords() {
    const result = await chromeGet(KEYS.WORDS);
    const words = result[KEYS.WORDS] || [];
    return words.slice().sort((a, b) => a.savedAt.localeCompare(b.savedAt));
  },

  /**
   * Saves a new word entry. Generates id and savedAt automatically.
   * @param {{ word: string, translation: string, langFrom: string, langTo: string }} payload
   * @returns {Promise<Word>}
   */
  async saveWord(payload) {
    const result = await chromeGet(KEYS.WORDS);
    const words = result[KEYS.WORDS] || [];

    /** @type {Word} */
    const newWord = {
      id:          generateUUID(),
      word:        (payload.word || '').trim(),
      translation: (payload.translation || '').trim(),
      langFrom:    payload.langFrom || 'en',
      langTo:      payload.langTo   || 'ua',
      canonical:   '',
      pos:         payload.pos      || '',
      status:      'raw',
      groupId:     null,
      savedAt:     new Date().toISOString(),
      notes:       '',
    };

    words.push(newWord);
    await chromeSet({ [KEYS.WORDS]: words });
    return newWord;
  },

  /**
   * Applies a partial update to a word by id.
   * @param {string} id
   * @param {Partial<Word>} patch
   * @returns {Promise<Word>}
   */
  async updateWord(id, patch) {
    const result = await chromeGet(KEYS.WORDS);
    const words = result[KEYS.WORDS] || [];
    const idx = words.findIndex(w => w.id === id);
    if (idx === -1) throw new Error(`Word not found: ${id}`);

    // Prevent accidental id overwrite (savedAt is user-editable from the dashboard)
    const { id: _id, ...safePatch } = patch;
    words[idx] = { ...words[idx], ...safePatch };
    await chromeSet({ [KEYS.WORDS]: words });
    return words[idx];
  },

  /**
   * Applies partial updates to many words in a single storage write.
   * Unknown ids are skipped.
   * @param {Array<{ id: string, patch: Partial<Word> }>} updates
   * @returns {Promise<Word[]>} the updated words (only those found)
   */
  async updateWords(updates) {
    const result = await chromeGet(KEYS.WORDS);
    const words = result[KEYS.WORDS] || [];
    const byId = new Map(words.map((w, i) => [w.id, i]));
    const updated = [];
    for (const { id, patch } of updates) {
      const idx = byId.get(id);
      if (idx === undefined) continue;
      const { id: _id, ...safePatch } = patch;
      words[idx] = { ...words[idx], ...safePatch };
      updated.push(words[idx]);
    }
    await chromeSet({ [KEYS.WORDS]: words });
    return updated;
  },

  /**
   * Deletes a word by id.
   * @param {string} id
   * @returns {Promise<void>}
   */
  async deleteWord(id) {
    const result = await chromeGet(KEYS.WORDS);
    const words = (result[KEYS.WORDS] || []).filter(w => w.id !== id);
    await chromeSet({ [KEYS.WORDS]: words });
  },

  /**
   * Deletes multiple words by their ids in a single storage write.
   * @param {string[]} ids
   * @returns {Promise<void>}
   */
  async deleteWords(ids) {
    if (!ids || ids.length === 0) return;
    const set = new Set(ids);
    const result = await chromeGet(KEYS.WORDS);
    const words = (result[KEYS.WORDS] || []).filter(w => !set.has(w.id));
    await chromeSet({ [KEYS.WORDS]: words });
  },

  /**
   * Returns true if an entry with the same (word, translation, langFrom, langTo)
   * already exists. One English word can have many valid translations, so
   * translation is part of the uniqueness key.
   * @param {string} word
   * @param {string} translation
   * @param {string} langFrom
   * @param {string} langTo
   * @returns {Promise<boolean>}
   */
  async isDuplicate(word, translation, langFrom, langTo) {
    const result = await chromeGet(KEYS.WORDS);
    const words = result[KEYS.WORDS] || [];
    const needleWord  = word.trim().toLowerCase();
    const needleTrans = translation.trim().toLowerCase();
    return words.some(
      w => w.word.toLowerCase()        === needleWord  &&
           w.translation.toLowerCase() === needleTrans &&
           w.langFrom === langFrom &&
           w.langTo   === langTo
    );
  },

  // ── Groups ─────────────────────────────────────────────────────────────────

  /**
   * Returns all groups, ordered by createdAt ascending.
   * @returns {Promise<Group[]>}
   */
  async getGroups() {
    const result = await chromeGet(KEYS.GROUPS);
    const groups = result[KEYS.GROUPS] || [];
    return groups.slice().sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  },

  /**
   * Creates and persists a new group.
   * @param {{ name: string }} payload
   * @returns {Promise<Group>}
   */
  async saveGroup(payload) {
    const result = await chromeGet(KEYS.GROUPS);
    const groups = result[KEYS.GROUPS] || [];

    /** @type {Group} */
    const newGroup = {
      id:         generateUUID(),
      name:       payload.name || 'Set',
      createdAt:  new Date().toISOString(),
      exportedAt: null,
    };

    groups.push(newGroup);
    await chromeSet({ [KEYS.GROUPS]: groups });
    return newGroup;
  },

  /**
   * Applies a partial update to a group by id.
   * @param {string} id
   * @param {Partial<Group>} patch
   * @returns {Promise<Group>}
   */
  async updateGroup(id, patch) {
    const result = await chromeGet(KEYS.GROUPS);
    const groups = result[KEYS.GROUPS] || [];
    const idx = groups.findIndex(g => g.id === id);
    if (idx === -1) throw new Error(`Group not found: ${id}`);

    const { id: _id, createdAt: _ca, ...safePatch } = patch;
    groups[idx] = { ...groups[idx], ...safePatch };
    await chromeSet({ [KEYS.GROUPS]: groups });
    return groups[idx];
  },

  /**
   * Deletes a group by id. Does NOT delete its words — they become ungrouped.
   * @param {string} id
   * @returns {Promise<void>}
   */
  async deleteGroup(id) {
    // Unassign words that belonged to this group
    const wordsResult = await chromeGet(KEYS.WORDS);
    const words = wordsResult[KEYS.WORDS] || [];
    const updatedWords = words.map(w =>
      w.groupId === id ? { ...w, groupId: null, status: w.status === 'grouped' ? 'normalized' : w.status } : w
    );

    const groupsResult = await chromeGet(KEYS.GROUPS);
    const groups = (groupsResult[KEYS.GROUPS] || []).filter(g => g.id !== id);

    await chromeSet({ [KEYS.WORDS]: updatedWords, [KEYS.GROUPS]: groups });
  },

  /**
   * Re-partitions all words that are NOT in an exported group into groups of
   * `groupSize` (oldest first). Exported groups are left untouched.
   *
   * Existing non-exported groups are reused in order (keeping their id and
   * name); extra groups are created as needed and surplus ones are removed.
   * Manual drag-and-drop assignments in those groups are not preserved.
   *
   * @param {number} groupSize
   * @returns {Promise<{ groups: number, words: number }>}
   */
  async regroupWords(groupSize) {
    const size = Math.max(1, parseInt(groupSize) || 1);
    const wordsResult  = await chromeGet(KEYS.WORDS);
    const groupsResult = await chromeGet(KEYS.GROUPS);
    const words  = wordsResult[KEYS.WORDS]   || [];
    const groups = groupsResult[KEYS.GROUPS] || [];

    const exportedIds = new Set(groups.filter(g => g.exportedAt).map(g => g.id));
    const reusable = groups
      .filter(g => !g.exportedAt)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));

    const pool = words
      .filter(w => !exportedIds.has(w.groupId))
      .sort((a, b) => a.savedAt.localeCompare(b.savedAt));

    const usedNames = new Set(groups.map(g => g.name));
    let nameCounter = 0;
    const nextName = () => {
      do { nameCounter++; } while (usedNames.has(`Set ${nameCounter}`));
      usedNames.add(`Set ${nameCounter}`);
      return `Set ${nameCounter}`;
    };

    const keptGroups = groups.filter(g => g.exportedAt);
    const assignment = new Map(); // wordId → groupId
    let chunkCount = 0;

    for (let i = 0; i < pool.length; i += size) {
      let group = reusable[chunkCount];
      if (!group) {
        group = {
          id:         generateUUID(),
          name:       nextName(),
          createdAt:  new Date(Date.now() + chunkCount).toISOString(),
          exportedAt: null,
        };
      }
      keptGroups.push(group);
      pool.slice(i, i + size).forEach(w => assignment.set(w.id, group.id));
      chunkCount++;
    }

    const updatedWords = words.map(w => {
      if (!assignment.has(w.id)) return w;
      const keepStatus = w.status === 'raw' || w.status === 'exported';
      return { ...w, groupId: assignment.get(w.id), status: keepStatus ? w.status : 'grouped' };
    });

    await chromeSet({ [KEYS.WORDS]: updatedWords, [KEYS.GROUPS]: keptGroups });
    return { groups: chunkCount, words: pool.length };
  },

  // ── Settings ───────────────────────────────────────────────────────────────

  /**
   * Returns settings merged with defaults. Missing keys are always filled in.
   * @returns {Promise<Settings>}
   */
  async getSettings() {
    const result = await chromeGet(KEYS.SETTINGS);
    const s = { ...DEFAULT_SETTINGS, ...(result[KEYS.SETTINGS] || {}) };
    // Older versions stored the AI engine as 'openai'
    if (s.normalizerEngine === 'openai') s.normalizerEngine = 'ai';
    return s;
  },

  /**
   * Merges a patch into stored settings and persists.
   * @param {Partial<Settings>} patch
   * @returns {Promise<Settings>}
   */
  async saveSettings(patch) {
    const current = await this.getSettings();
    const updated = { ...current, ...patch };
    await chromeSet({ [KEYS.SETTINGS]: updated });
    return updated;
  },

  // ── Backup / Restore ───────────────────────────────────────────────────────

  /**
   * Exports the complete storage as a plain object (for JSON backup).
   * @returns {Promise<{ words: Word[], groups: Group[], settings: Settings }>}
   */
  async exportAll() {
    const [words, groups, settings] = await Promise.all([
      this.getWords(),
      this.getGroups(),
      this.getSettings(),
    ]);
    return {
      version:   '1',
      exportedAt: new Date().toISOString(),
      words,
      groups,
      settings,
    };
  },

  /**
   * Restores from a previously exported JSON backup.
   * Completely replaces current data.
   * @param {{ words: Word[], groups: Group[], settings: Settings }} data
   * @returns {Promise<void>}
   */
  async importAll(data) {
    if (!data || typeof data !== 'object') {
      throw new Error('Invalid backup data');
    }
    const words    = Array.isArray(data.words)    ? data.words    : [];
    const groups   = Array.isArray(data.groups)   ? data.groups   : [];
    const settings = (data.settings && typeof data.settings === 'object')
      ? { ...DEFAULT_SETTINGS, ...data.settings }
      : DEFAULT_SETTINGS;

    await chromeSet({
      [KEYS.WORDS]:    words,
      [KEYS.GROUPS]:   groups,
      [KEYS.SETTINGS]: settings,
    });
  },

  // ── Utilities ──────────────────────────────────────────────────────────────

  /**
   * Returns aggregate stats used by the popup.
   * @returns {Promise<{ total: number, pendingNormalization: number }>}
   */
  async getStats() {
    const words = await this.getWords();
    return {
      total:                words.length,
      pendingNormalization: words.filter(w => w.status === 'raw').length,
    };
  },

  /**
   * Returns the N most recently saved words.
   * @param {number} [n=5]
   * @returns {Promise<Word[]>}
   */
  async getRecentWords(n = 5) {
    const words = await this.getWords();
    // getWords() returns oldest-first, so reverse for "most recent"
    return words.slice().reverse().slice(0, n);
  },
};
