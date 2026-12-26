// dashboard/tabs/settings.js — Settings Tab
//
// Features:
//   - Group size input
//   - Term separator (Tab / Comma / Dash)
//   - Row separator (New line / Semicolon)
//   - Normalizer engine selector (Local / OpenAI)
//   - Dedupe engine selector (OpenAI disabled with "coming soon")
//   - AI provider dropdown (OpenAI / Gemini / Anthropic / Local Ollama) with the
//     selected provider's API key (show/hide toggle), model and, for Ollama, server URL
//   - AI normalization system prompt (textarea; empty = bundled default)
//   - Auto-save on every change (debounced 500ms)
//   - Export full JSON backup
//   - Import JSON backup

/* global storage, vocDash, loadDefaultNormalizationPrompt */

const settingsTab = (function () {
  'use strict';

  let settings  = {};
  let saveTimer = null;
  let defaultPrompt = '';  // bundled lib/prompts/normalization-prompt.md

  /**
   * AI providers shown in the dropdown. `key` is the settings prefix:
   * `<key>ApiKey`, `<key>Model` (and `ollamaUrl`). Defaults live in storage.js.
   */
  const AI_PROVIDER_UI = [
    { key: 'openai',    label: 'OpenAI',         keyHint: 'platform.openai.com → API keys', keyPlaceholder: 'sk-…',
      modelHint: 'Must support Structured Outputs, e.g. gpt-4.1-mini.' },
    { key: 'gemini',    label: 'Gemini',         keyHint: 'aistudio.google.com → Get API key', keyPlaceholder: 'AIza…',
      modelHint: 'e.g. gemini-2.5-flash.' },
    { key: 'anthropic', label: 'Anthropic',      keyHint: 'platform.claude.com → API keys', keyPlaceholder: 'sk-ant-…',
      modelHint: 'e.g. claude-opus-5-5, or claude-haiku-5-5 for lower cost.' },
    { key: 'ollama',    label: 'Local (Ollama)', noKey: true,
      modelHint: 'A model you have pulled, e.g. gpt-oss:20b (accurate, slower), mistral or llama3.2:3b (fast, weak) (see ollama list). Use the full name with tag.' },
  ];

  // ── Init ───────────────────────────────────────────────────────────────────

  function init() {
    document.addEventListener('voc:tabactivate', e => {
      if (e.detail.tab === 'settings') reload();
    });
  }

  async function reload() {
    settings = await storage.getSettings();
    try {
      defaultPrompt = await loadDefaultNormalizationPrompt();
    } catch (err) {
      defaultPrompt = '';
      vocDash.toast('Could not load the default prompt: ' + err.message, 'error');
    }
    render();
  }

  // ── Render ─────────────────────────────────────────────────────────────────

  function render() {
    const root = document.getElementById('settings-root');
    if (!root) return;

    const s   = settings;
    const esc = vocDash.esc;

    const termSep = s.exportTermSep === '\t' ? 'tab'
                  : s.exportTermSep === ',' ? 'comma' : 'dash';
    const rowSep  = s.exportRowSep  === '\n' ? 'newline' : 'semicolon';

    root.innerHTML = `
      <div class="settings-layout">

        <!-- Grouping -->
        <section class="settings-section">
          <div class="settings-section-title">Grouping</div>

          <div class="settings-row">
            <label class="settings-label" for="set-group-size">
              Words per Quizlet set
              <span class="settings-hint">Words are auto-grouped in this batch size</span>
            </label>
            <input type="number" id="set-group-size" class="input settings-input-sm"
                   min="1" max="500" value="${esc(String(s.groupSize || 50))}">
          </div>
        </section>

        <!-- Export format -->
        <section class="settings-section">
          <div class="settings-section-title">Quizlet Export Format</div>

          <div class="settings-row">
            <label class="settings-label">
              Between term and definition
              <span class="settings-hint">Set the same in Quizlet's import dialog</span>
            </label>
            <div class="settings-radio-group">
              <label class="settings-radio">
                <input type="radio" name="term-sep" value="tab" ${termSep === 'tab' ? 'checked' : ''}> Tab
              </label>
              <label class="settings-radio">
                <input type="radio" name="term-sep" value="comma" ${termSep === 'comma' ? 'checked' : ''}> Comma
              </label>
              <label class="settings-radio">
                <input type="radio" name="term-sep" value="dash" ${termSep === 'dash' ? 'checked' : ''}> Dash
              </label>
            </div>
          </div>

          <div class="settings-row">
            <label class="settings-label">
              Between cards
              <span class="settings-hint">Set the same in Quizlet's import dialog</span>
            </label>
            <div class="settings-radio-group">
              <label class="settings-radio">
                <input type="radio" name="row-sep" value="newline" ${rowSep === 'newline' ? 'checked' : ''}> New line
              </label>
              <label class="settings-radio">
                <input type="radio" name="row-sep" value="semicolon" ${rowSep === 'semicolon' ? 'checked' : ''}> Semicolon
              </label>
            </div>
          </div>
        </section>

        <!-- Normalization engine -->
        <section class="settings-section">
          <div class="settings-section-title">Normalization Engine</div>

          <div class="settings-row">
            <label class="settings-label">
              Engine
              <span class="settings-hint">Controls how raw words are converted to canonical form</span>
            </label>
            <div class="settings-radio-group">
              <label class="settings-radio">
                <input type="radio" name="norm-engine" value="local"
                       ${s.normalizerEngine !== 'ai' ? 'checked' : ''}> Local (offline, compromise.js)
              </label>
              <label class="settings-radio">
                <input type="radio" name="norm-engine" value="ai"
                       ${s.normalizerEngine === 'ai' ? 'checked' : ''}> AI (provider below)
              </label>
            </div>
          </div>

          <div class="settings-row settings-row-block">
            <label class="settings-label" for="set-norm-prompt">
              AI normalization prompt
              <span class="settings-hint">
                System prompt with the normalization rules, used by the AI engine.
                Words are sent in batches; the reply format is added automatically,
                so describe only the rules here.
              </span>
            </label>
            <textarea id="set-norm-prompt" class="input settings-textarea"
                      rows="14" spellcheck="false">${esc(s.normalizationPrompt || defaultPrompt)}</textarea>
            <div class="settings-textarea-actions">
              <span id="norm-prompt-state" class="settings-hint"></span>
              <button id="btn-reset-prompt" class="btn btn-sm">↺ Reset to default</button>
            </div>
          </div>
        </section>

        <!-- Deduplication engine -->
        <section class="settings-section">
          <div class="settings-section-title">Duplicate Detection Engine</div>

          <div class="settings-row">
            <label class="settings-label">
              Engine
              <span class="settings-hint">Controls how duplicate words are detected</span>
            </label>
            <div class="settings-radio-group">
              <label class="settings-radio">
                <input type="radio" name="dedup-engine" value="local"
                       ${s.dedupeEngine !== 'openai' ? 'checked' : ''}> Local (Levenshtein distance)
              </label>
              <label class="settings-radio settings-radio-disabled">
                <input type="radio" name="dedup-engine" value="openai" disabled> OpenAI (semantic)
                <span class="settings-coming-soon">coming soon</span>
              </label>
            </div>
          </div>
        </section>

        <!-- AI provider -->
        <section class="settings-section" id="section-ai">
          <div class="settings-section-title">AI Provider</div>
          <div class="settings-row">
            <label class="settings-label" for="set-ai-provider">
              Provider
              <span class="settings-hint">
                Used when the AI normalization engine is selected above.
                Keys are stored locally and sent only to the selected provider.
              </span>
            </label>
            <select id="set-ai-provider" class="select settings-input-lg">
              ${AI_PROVIDER_UI.map(p => `
                <option value="${p.key}" ${p.key === currentProvider() ? 'selected' : ''}>${esc(p.label)}</option>`).join('')}
            </select>
          </div>
          <div id="ai-provider-fields"></div>
        </section>

        <!-- Data -->
        <section class="settings-section">
          <div class="settings-section-title">Data</div>

          <div class="settings-row">
            <label class="settings-label">
              Backup / Restore
              <span class="settings-hint">
                Export your full word list as JSON for backup or cross-browser transfer.
              </span>
            </label>
            <div style="display:flex;gap:8px;flex-wrap:wrap">
              <button id="btn-export-backup" class="btn">⬇ Export backup (.json)</button>
              <label class="btn" style="cursor:pointer" title="Import a previously exported JSON backup">
                ⬆ Import backup
                <input type="file" id="input-import" accept=".json" style="display:none">
              </label>
            </div>
          </div>

          <div class="settings-row settings-row-danger">
            <label class="settings-label">
              Danger zone
              <span class="settings-hint">These actions cannot be undone.</span>
            </label>
            <button id="btn-clear-all" class="btn btn-danger">🗑 Delete all data</button>
          </div>
        </section>

        <div id="settings-save-indicator" class="settings-save-indicator"></div>

      </div>`;

    bindSettingsEvents(root);
    renderProviderFields();
  }

  function currentProvider() {
    return AI_PROVIDER_UI.some(p => p.key === settings.aiProvider) ? settings.aiProvider : 'openai';
  }

  /** Renders the key / model / URL fields of the selected AI provider. */
  function renderProviderFields() {
    const box = document.getElementById('ai-provider-fields');
    if (!box) return;
    const esc = vocDash.esc;
    const p   = AI_PROVIDER_UI.find(x => x.key === currentProvider());
    const s   = settings;

    box.innerHTML = `
      ${p.noKey ? `
      <div class="settings-row">
        <label class="settings-label" for="set-ai-url">
          Server URL
          <span class="settings-hint">Ollama API address. Default: http://localhost:11434</span>
        </label>
        <input type="text" id="set-ai-url" class="input settings-input-lg"
               placeholder="http://localhost:11434" value="${esc(s.ollamaUrl || '')}">
      </div>` : `
      <div class="settings-row">
        <label class="settings-label" for="set-ai-key">
          ${esc(p.label)} API key
          <span class="settings-hint">${esc(p.keyHint)}</span>
        </label>
        <div style="display:flex;gap:6px;align-items:center">
          <input type="password" id="set-ai-key" class="input settings-input-lg"
                 placeholder="${esc(p.keyPlaceholder)}" value="${esc(s[p.key + 'ApiKey'] || '')}">
          <button id="btn-toggle-key" class="btn btn-sm" title="Show/hide key">👁</button>
        </div>
      </div>`}
      <div class="settings-row">
        <label class="settings-label" for="set-ai-model">
          Model
          <span class="settings-hint">${esc(p.modelHint)}</span>
        </label>
        <input type="text" id="set-ai-model" class="input settings-input-lg"
               value="${esc(s[p.key + 'Model'] || '')}">
      </div>`;

    box.querySelector('#set-ai-key')?.addEventListener('input', e => {
      scheduleSave({ [p.key + 'ApiKey']: e.target.value.trim() });
    });
    box.querySelector('#set-ai-model')?.addEventListener('input', e => {
      scheduleSave({ [p.key + 'Model']: e.target.value.trim() });
    });
    box.querySelector('#set-ai-url')?.addEventListener('input', e => {
      scheduleSave({ ollamaUrl: e.target.value.trim() });
    });
    box.querySelector('#btn-toggle-key')?.addEventListener('click', () => {
      const input = box.querySelector('#set-ai-key');
      if (input) input.type = input.type === 'password' ? 'text' : 'password';
    });
  }

  // ── Event binding ──────────────────────────────────────────────────────────

  function bindSettingsEvents(root) {
    // Group size
    root.querySelector('#set-group-size')?.addEventListener('input', e => {
      const v = parseInt(e.target.value);
      if (v >= 1 && v <= 500) scheduleSave({ groupSize: v });
    });

    // Term separator
    root.querySelectorAll('input[name="term-sep"]').forEach(r => {
      r.addEventListener('change', () => {
        const map = { tab: '\t', comma: ',', dash: '-' };
        scheduleSave({ exportTermSep: map[r.value] || '\t' });
      });
    });

    // Row separator
    root.querySelectorAll('input[name="row-sep"]').forEach(r => {
      r.addEventListener('change', () => {
        scheduleSave({ exportRowSep: r.value === 'semicolon' ? ';' : '\n' });
      });
    });

    // Normalizer engine
    root.querySelectorAll('input[name="norm-engine"]').forEach(r => {
      r.addEventListener('change', () => scheduleSave({ normalizerEngine: r.value }));
    });

    // Dedup engine
    root.querySelectorAll('input[name="dedup-engine"]').forEach(r => {
      r.addEventListener('change', () => scheduleSave({ dedupeEngine: r.value }));
    });

    // AI provider — switching re-renders that provider's own key/model/URL
    root.querySelector('#set-ai-provider')?.addEventListener('change', e => {
      scheduleSave({ aiProvider: e.target.value });
      renderProviderFields();
    });

    // AI normalization prompt — text equal to the default is stored as ''
    // so future updates of the bundled default reach the user.
    const promptInput = root.querySelector('#set-norm-prompt');
    const promptState = root.querySelector('#norm-prompt-state');
    const promptValue = text => (text.trim() === defaultPrompt.trim() ? '' : text);
    const showPromptState = () => {
      if (promptState) promptState.textContent = settings.normalizationPrompt ? 'Custom prompt' : 'Default prompt';
    };
    showPromptState();
    promptInput?.addEventListener('input', () => {
      scheduleSave({ normalizationPrompt: promptValue(promptInput.value) });
      showPromptState();
    });
    root.querySelector('#btn-reset-prompt')?.addEventListener('click', () => {
      if (settings.normalizationPrompt && !confirm('Replace your prompt with the default one?')) return;
      if (promptInput) promptInput.value = defaultPrompt;
      scheduleSave({ normalizationPrompt: '' });
      showPromptState();
    });

    // Export backup
    root.querySelector('#btn-export-backup')?.addEventListener('click', exportBackup);

    // Import backup
    root.querySelector('#input-import')?.addEventListener('change', e => {
      const file = e.target.files[0];
      if (file) importBackup(file);
      e.target.value = ''; // reset so same file can be re-imported
    });

    // Delete all
    root.querySelector('#btn-clear-all')?.addEventListener('click', clearAll);
  }

  // ── Auto-save ──────────────────────────────────────────────────────────────

  function scheduleSave(patch) {
    Object.assign(settings, patch);
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => persistSettings(), 500);
    showSaveIndicator('Saving…');
  }

  async function persistSettings() {
    try {
      const previous = await storage.getSettings();
      if (settings.groupSize !== previous.groupSize) {
        const groups = await storage.getGroups();
        if (groups.some(g => !g.exportedAt) &&
            !confirm(
              `Change group size from ${previous.groupSize} to ${settings.groupSize}?\n\n` +
              'All words outside exported groups will be regrouped by date. ' +
              'Words you moved between groups manually will be reset. ' +
              'Exported groups are not affected.')) {
          // Declined — keep the old size
          settings.groupSize = previous.groupSize;
          const input = document.getElementById('set-group-size');
          if (input) input.value = String(previous.groupSize);
          showSaveIndicator('');
          return;
        }
      }
      settings = await storage.saveSettings(settings);
      if (settings.groupSize !== previous.groupSize) {
        // Group size changed — re-partition existing (non-exported) groups
        const r = await storage.regroupWords(settings.groupSize);
        showSaveIndicator(`Saved ✓ — regrouped ${r.words} words into ${r.groups} groups`, 'success');
        return;
      }
      showSaveIndicator('Saved ✓', 'success');
    } catch (err) {
      showSaveIndicator('Save failed', 'error');
    }
  }

  function showSaveIndicator(msg, type = '') {
    const el = document.getElementById('settings-save-indicator');
    if (!el) return;
    el.textContent = msg;
    el.className = `settings-save-indicator ${type}`;
    if (type === 'success') {
      setTimeout(() => { el.textContent = ''; el.className = 'settings-save-indicator'; }, 2000);
    }
  }

  // ── Export backup ──────────────────────────────────────────────────────────

  async function exportBackup() {
    try {
      const data = await storage.exportAll();
      const json = JSON.stringify(data, null, 2);
      const blob = new Blob([json], { type: 'application/json;charset=utf-8' });
      const url  = URL.createObjectURL(blob);
      const date = new Date().toISOString().slice(0, 10);
      const a    = document.createElement('a');
      a.href     = url;
      a.download = `vocabular-backup-${date}.json`;
      a.style.display = 'none';
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      setTimeout(() => URL.revokeObjectURL(url), 10000);
      vocDash.toast('Backup downloaded.', 'success');
    } catch (err) {
      vocDash.toast('Backup failed: ' + err.message, 'error');
    }
  }

  // ── Import backup ──────────────────────────────────────────────────────────

  async function importBackup(file) {
    try {
      const text = await file.text();
      const data = JSON.parse(text);
      if (!data.words || !Array.isArray(data.words)) {
        throw new Error('Invalid backup file — missing words array.');
      }
      if (!confirm(`This will replace ALL current data with ${data.words.length} words from the backup. Continue?`)) return;
      await storage.importAll(data);
      settings = await storage.getSettings();
      vocDash.toast(`Imported ${data.words.length} words.`, 'success');
      render();
    } catch (err) {
      vocDash.toast('Import failed: ' + err.message, 'error');
    }
  }

  // ── Clear all data ─────────────────────────────────────────────────────────

  async function clearAll() {
    if (!confirm('Delete ALL saved words, groups, and settings? This cannot be undone.')) return;
    if (!confirm('Are you sure? This will permanently delete everything.')) return;
    try {
      await storage.importAll({ words: [], groups: [], settings: {} });
      settings = await storage.getSettings();
      vocDash.toast('All data deleted.', 'success');
      render();
    } catch (err) {
      vocDash.toast('Clear failed: ' + err.message, 'error');
    }
  }

  // ── Public API ─────────────────────────────────────────────────────────────

  return { init };

})();
