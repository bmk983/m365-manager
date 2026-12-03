// M365 Manager · Skript-Editor (Monaco)
(() => {
  'use strict';

  const host = window.chrome && window.chrome.webview;
  const post = msg => host && host.postMessage(msg);

  // ---------------------------------------------------------------- Anfragen an die App
  const pending = new Map();
  let requestCounter = 0;
  function request(msg, timeoutMs = 15000) {
    return new Promise(resolve => {
      const id = ++requestCounter;
      const timer = setTimeout(() => { pending.delete(id); resolve(null); }, timeoutMs);
      pending.set(id, data => { clearTimeout(timer); resolve(data); });
      post({ ...msg, id });
    });
  }

  // ---------------------------------------------------------------- Zustand
  let editor = null;
  let tabs = [];
  let active = null;
  let profileId = 'default';
  let untitledCounter = 1;
  let tabCounter = 0;
  const $ = id => document.getElementById(id);

  const WELCOME = [
    '# Neues Skript',
    '# F5 = alles ausführen · F8 = Auswahl bzw. aktuelle Zeile · Strg+Leertaste = Vorschläge',
    '# Läuft im aktiven Terminal dieses Profils – inklusive bestehender Verbindungen (Graph, Exchange, …).',
    '',
    ''
  ].join('\n');

  // Deutsche Texte kommen aus vs/nls/lang/de.js (per <script> geladen, setzt globale Variablen).
  require.config({ paths: { vs: 'vs' } });
  require(['vs/editor/editor.main'], start);

  // ---------------------------------------------------------------- PowerShell-Sprache
  function registerPowerShell() {
    monaco.languages.register({ id: 'ps', extensions: ['.ps1', '.psm1', '.psd1'], aliases: ['PowerShell'] });

    monaco.languages.setLanguageConfiguration('ps', {
      wordPattern: /(-?\d*\.\d\w*)|([^\s`~!@#%^&*()=+\[{\]}\\|;'",.<>\/?]+)/g,
      comments: { lineComment: '#', blockComment: ['<#', '#>'] },
      brackets: [['{', '}'], ['[', ']'], ['(', ')']],
      autoClosingPairs: [
        { open: '{', close: '}' }, { open: '[', close: ']' }, { open: '(', close: ')' },
        { open: '"', close: '"', notIn: ['string'] }, { open: "'", close: "'", notIn: ['string', 'comment'] },
        { open: '<#', close: '#>', notIn: ['string'] }
      ],
      surroundingPairs: [{ open: '{', close: '}' }, { open: '[', close: ']' }, { open: '(', close: ')' }, { open: '"', close: '"' }, { open: "'", close: "'" }],
      folding: { markers: { start: /^\s*#region\b/, end: /^\s*#endregion\b/ } }
    });

    const variable = /\$(?:\{[^}]*\}|(?:global|script|local|private|using|env|function|variable|alias):[\w?]+|[\w?]+|[$^_])/;

    monaco.languages.setMonarchTokensProvider('ps', {
      ignoreCase: true,
      tokenPostfix: '.ps',
      keywords: ['begin', 'break', 'catch', 'class', 'continue', 'data', 'default', 'do', 'dynamicparam', 'else', 'elseif', 'end', 'enum',
        'exit', 'filter', 'finally', 'for', 'foreach', 'from', 'function', 'hidden', 'if', 'in', 'param', 'process', 'return', 'static',
        'switch', 'throw', 'trap', 'try', 'until', 'using', 'while', 'workflow', 'parallel', 'sequence', 'configuration', 'clean'],
      constants: ['$true', '$false', '$null'],
      wordOperators: /-(?:[ci]?(?:eq|ne|gt|ge|lt|le|like|notlike|match|notmatch|contains|notcontains|in|notin|replace|split))|-(?:join|is|isnot|as|and|or|not|xor|band|bor|bxor|bnot|shl|shr|f)\b/,
      variable,
      tokenizer: {
        root: [
          [/\s+/, ''],
          [/<#/, 'comment', '@blockComment'],
          [/#.*$/, 'comment'],
          [/@"\s*$/, 'string', '@hereDouble'],
          [/@'\s*$/, 'string', '@hereSingle'],
          [/"/, 'string', '@double'],
          [/'/, 'string', '@single'],
          [/\$(?:true|false|null)\b/, 'constant'],
          [/@variable/, 'variable'],
          [/\[(?=[a-z_])[\w.`]+(?:\[\])?\]/, 'type'],
          [/@wordOperators(?![\w-])/, 'operator.word'],
          [/-[a-z_][\w-]*:?/, 'parameter'],
          [/[a-z][a-z]*-[a-z][\w.]*/, 'cmdlet'],
          [/[a-z_][\w]*/, { cases: { '@keywords': 'keyword', '@default': 'identifier' } }],
          [/0x[0-9a-f]+/, 'number'],
          [/\d+(?:\.\d+)?(?:e[-+]?\d+)?(?:kb|mb|gb|tb|pb)?/, 'number'],
          [/[{}()\[\]]/, '@brackets'],
          [/[|;,]/, 'delimiter'],
          [/[=+*\/%!<>&.:-]/, 'operator']
        ],
        blockComment: [
          [/#>/, 'comment', '@pop'],
          [/\.(?:synopsis|description|parameter|example|notes|outputs|inputs|link)\b/, 'comment.doc'],
          [/[^#.]+/, 'comment'],
          [/[#.]/, 'comment']
        ],
        double: [
          [/`./, 'string.escape'],
          [/""/, 'string'],
          [/\$\(/, 'variable'],
          [/@variable/, 'variable'],
          [/"/, 'string', '@pop'],
          [/[^"`$]+/, 'string'],
          [/./, 'string']
        ],
        single: [
          [/''/, 'string'],
          [/'/, 'string', '@pop'],
          [/[^']+/, 'string']
        ],
        hereDouble: [
          [/^"@/, 'string', '@pop'],
          [/`./, 'string.escape'],
          [/@variable/, 'variable'],
          [/[^$`]+/, 'string'],
          [/./, 'string']
        ],
        hereSingle: [
          [/^'@/, 'string', '@pop'],
          [/.+$/, 'string']
        ]
      }
    });

    // Farben angelehnt an VS Code (Dark+/Light+)
    monaco.editor.defineTheme('m365-dark', {
      base: 'vs-dark', inherit: true,
      rules: [
        { token: 'comment', foreground: '6A9955' }, { token: 'comment.doc', foreground: '6A9955', fontStyle: 'bold' },
        { token: 'string', foreground: 'CE9178' }, { token: 'string.escape', foreground: 'D7BA7D' },
        { token: 'variable', foreground: '9CDCFE' }, { token: 'constant', foreground: '569CD6' },
        { token: 'cmdlet', foreground: 'DCDCAA' }, { token: 'parameter', foreground: 'A0A8B8' },
        { token: 'keyword', foreground: 'C586C0' }, { token: 'operator.word', foreground: 'C586C0' },
        { token: 'type', foreground: '4EC9B0' }, { token: 'number', foreground: 'B5CEA8' },
        { token: 'operator', foreground: 'D4D4D4' }, { token: 'identifier', foreground: 'D4D4D4' }
      ],
      colors: {
        'editor.background': '#1c1c1f', 'editorGutter.background': '#1c1c1f', 'minimap.background': '#1c1c1f',
        'editor.lineHighlightBackground': '#25252b', 'editorLineNumber.foreground': '#5a5a63', 'editorLineNumber.activeForeground': '#c8c8cf'
      }
    });
    monaco.editor.defineTheme('m365-light', {
      base: 'vs', inherit: true,
      rules: [
        { token: 'comment', foreground: '008000' }, { token: 'comment.doc', foreground: '008000', fontStyle: 'bold' },
        { token: 'string', foreground: 'A31515' }, { token: 'string.escape', foreground: 'EE0000' },
        { token: 'variable', foreground: '001080' }, { token: 'constant', foreground: '0000FF' },
        { token: 'cmdlet', foreground: '795E26' }, { token: 'parameter', foreground: '5A5A5A' },
        { token: 'keyword', foreground: 'AF00DB' }, { token: 'operator.word', foreground: 'AF00DB' },
        { token: 'type', foreground: '267F99' }, { token: 'number', foreground: '098658' }
      ],
      colors: { 'editor.background': '#fbfbfc', 'editorGutter.background': '#fbfbfc', 'minimap.background': '#fbfbfc' }
    });

    // IntelliSense: Vorschläge kommen von PowerShell selbst (TabExpansion2), wie beim Tab im Terminal.
    const kinds = monaco.languages.CompletionItemKind;
    const kindOf = k => ({
      Command: kinds.Function, Parameter: kinds.Property, Variable: kinds.Variable, Property: kinds.Field, Method: kinds.Method,
      Type: kinds.Class, ParameterValue: kinds.EnumMember, ProviderContainer: kinds.Folder, ProviderItem: kinds.File,
      Keyword: kinds.Keyword, DynamicKeyword: kinds.Keyword, Namespace: kinds.Module, History: kinds.Text
    })[k] ?? kinds.Text;

    monaco.languages.registerCompletionItemProvider('ps', {
      triggerCharacters: ['-', '$', '.', ':', '\\', '[', '/'],
      async provideCompletionItems(model, position, context, token) {
        const res = await request({ t: 'complete', code: model.getValue(), offset: model.getOffsetAt(position) }, 30000);
        if (res && res.status === 'loading') {
          // Modul wird gerade geladen – Hinweis zeigen und gleich noch einmal nachfragen
          hint('IntelliSense lädt Module …');
          const at = model.getOffsetAt(position);
          setTimeout(() => {
            if (editor.getModel() === model && model.getOffsetAt(editor.getPosition()) === at)
              editor.trigger('intellisense', 'editor.action.triggerSuggest', {});
          }, 1500);
        } else if (res && res.status === 'unavailable') {
          hint('IntelliSense nicht verfügbar – PowerShell ist noch nicht eingerichtet (siehe Startfenster).');
        }
        if (!res || !Array.isArray(res.items) || token.isCancellationRequested) return { suggestions: [] };
        const start = model.getPositionAt(res.i);
        const end = model.getPositionAt(res.i + res.n);
        const range = new monaco.Range(start.lineNumber, start.column, end.lineNumber, end.column);
        return {
          // Immer neu fragen statt alte Listen unscharf weiterzufiltern (sonst "get-recip" -> Get-Recovery…)
          incomplete: true,
          suggestions: res.items.map((x, idx) => ({
            label: x.l || x.t,
            insertText: x.t,
            filterText: x.t,
            kind: kindOf(x.k),
            detail: x.k === 'Command' ? 'Cmdlet / Funktion' : x.k,
            documentation: x.d && x.d.trim() !== (x.l || x.t) ? { value: '```powershell\n' + x.d.trim() + '\n```' } : undefined,
            range,
            sortText: String(idx).padStart(5, '0')
          }))
        };
      }
    });
  }

  // ---------------------------------------------------------------- Tabs
  const isDirty = tab => tab.model.getAlternativeVersionId() !== tab.savedVersion;

  function createTab({ path = null, name = null, content = WELCOME, dirty = false } = {}) {
    const tab = {
      id: ++tabCounter,
      path,
      name: name || ('Unbenannt-' + untitledCounter++ + '.ps1'),
      model: monaco.editor.createModel(content, 'ps'),
      viewState: null,
      savedVersion: 0
    };
    tab.savedVersion = dirty ? -1 : tab.model.getAlternativeVersionId();
    tab.model.onDidChangeContent(() => { renderTabs(); scheduleSessionSave(); });
    tabs.push(tab);
    activate(tab);
    return tab;
  }

  function activate(tab) {
    if (active && active !== tab) active.viewState = editor.saveViewState();
    active = tab;
    editor.setModel(tab.model);
    if (tab.viewState) editor.restoreViewState(tab.viewState);
    renderTabs();
    updateStatus();
    editor.focus();
    scheduleSessionSave();
  }

  function closeTab(tab) {
    if (isDirty(tab) && !confirm('„' + tab.name + '“ hat ungespeicherte Änderungen. Trotzdem schließen?')) return;
    const index = tabs.indexOf(tab);
    tabs.splice(index, 1);
    tab.model.dispose();
    if (tabs.length === 0) { active = null; createTab(); return; }
    if (active === tab) { active = null; activate(tabs[Math.min(index, tabs.length - 1)]); }
    renderTabs();
    scheduleSessionSave();
  }

  function renderTabs() {
    const el = $('tabs');
    el.innerHTML = '';
    for (const tab of tabs) {
      const t = document.createElement('div');
      t.className = 'tab' + (tab === active ? ' active' : '') + (isDirty(tab) ? ' dirty' : '');
      t.title = tab.path || tab.name;
      const name = document.createElement('span');
      name.className = 'name';
      name.textContent = tab.name;
      const close = document.createElement('span');
      close.className = 'close';
      close.title = 'Schließen (Strg+W)';
      close.addEventListener('click', e => { e.stopPropagation(); closeTab(tab); });
      t.append(name, close);
      t.addEventListener('mousedown', e => { if (e.button === 1) { e.preventDefault(); closeTab(tab); } });
      t.addEventListener('click', () => { if (!tabDrag.suppressClick) activate(tab); });
      t._tab = tab;
      el.append(t);
    }
    el.querySelector('.tab.active')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    post({ t: 'dirty', count: tabs.filter(isDirty).length });
  }

  // Tableiste wie im integrierten Browser: Mausrad scrollt waagerecht, Tabs per Ziehen verschieben.
  const tabDrag = { el: null, startX: 0, pointerId: null, dragging: false, suppressClick: false, scrollTimer: null };

  function initTabStrip() {
    const strip = $('tabs');
    strip.addEventListener('wheel', e => {
      const d = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
      if (!d) return;
      strip.scrollLeft += d;
      e.preventDefault();
    }, { passive: false });

    strip.addEventListener('pointerdown', e => {
      const t = e.target.closest('.tab');
      if (e.button !== 0 || !t || e.target.closest('.close')) return;
      Object.assign(tabDrag, { el: t, startX: e.clientX, pointerId: e.pointerId, dragging: false });
    });

    strip.addEventListener('pointermove', e => {
      if (!tabDrag.el || e.pointerId !== tabDrag.pointerId) return;
      if (!tabDrag.dragging) {
        if (Math.abs(e.clientX - tabDrag.startX) < 5) return;
        tabDrag.dragging = true;
        strip.setPointerCapture(e.pointerId);
        tabDrag.el.classList.add('dragging');
        strip.classList.add('reordering');
      }
      moveDraggedTab(strip, e.clientX);
      autoScrollTabs(strip, e.clientX);
    });

    const end = e => {
      if (!tabDrag.el || (e && e.pointerId !== tabDrag.pointerId)) return;
      const wasDragging = tabDrag.dragging;
      clearInterval(tabDrag.scrollTimer);
      tabDrag.el.classList.remove('dragging');
      strip.classList.remove('reordering');
      Object.assign(tabDrag, { el: null, pointerId: null, dragging: false, scrollTimer: null });
      if (!wasDragging) return;
      // Der Klick nach dem Loslassen soll den Tab nicht zusätzlich aktivieren.
      tabDrag.suppressClick = true;
      setTimeout(() => { tabDrag.suppressClick = false; }, 0);
      tabs = [...strip.querySelectorAll('.tab')].map(x => x._tab);
      renderTabs();
      scheduleSessionSave();
    };
    strip.addEventListener('pointerup', end);
    strip.addEventListener('pointercancel', end);
    strip.addEventListener('lostpointercapture', end);
  }

  function moveDraggedTab(strip, x) {
    const dragged = tabDrag.el;
    for (const other of strip.querySelectorAll('.tab')) {
      if (other === dragged) continue;
      const r = other.getBoundingClientRect();
      const mid = r.left + r.width / 2;
      const before = dragged.compareDocumentPosition(other) & Node.DOCUMENT_POSITION_PRECEDING;
      if (before && x < mid) { strip.insertBefore(dragged, other); return; }
      if (!before && x > mid) { strip.insertBefore(dragged, other.nextSibling); }
    }
  }

  function autoScrollTabs(strip, x) {
    clearInterval(tabDrag.scrollTimer);
    const r = strip.getBoundingClientRect();
    const dir = x < r.left + 30 ? -1 : x > r.right - 30 ? 1 : 0;
    if (!dir) return;
    tabDrag.scrollTimer = setInterval(() => {
      strip.scrollLeft += dir * 12;
      if (tabDrag.el) moveDraggedTab(strip, x);
    }, 30);
  }

  function updateStatus() {
    if (!active) return;
    const p = editor.getPosition() || { lineNumber: 1, column: 1 };
    $('stPos').textContent = 'Z ' + p.lineNumber + ', Sp ' + p.column;
    $('stFile').textContent = active.path || active.name + ' (nicht gespeichert)';
  }

  let hintTimer = 0;
  function hint(text) {
    $('stHint').textContent = text;
    clearTimeout(hintTimer);
    hintTimer = setTimeout(() => { $('stHint').textContent = ''; }, 4000);
  }

  // ---------------------------------------------------------------- Dateien
  async function save(tab, saveAs = false) {
    const res = await request({ t: 'save', path: saveAs ? null : tab.path, name: tab.name, content: tab.model.getValue() }, 10 * 60 * 1000);
    if (!res || !res.ok) { if (res && res.error) hint('Speichern fehlgeschlagen: ' + res.error); return false; }
    tab.path = res.path;
    tab.name = res.name;
    rememberRecent(res.path);
    tab.savedVersion = tab.model.getAlternativeVersionId();
    renderTabs();
    updateStatus();
    scheduleSessionSave();
    hint('Gespeichert');
    return true;
  }

  function openFile(path, name, content) {
    rememberRecent(path);
    const existing = tabs.find(t => t.path && t.path.toLowerCase() === path.toLowerCase());
    if (existing) { activate(existing); return; }
    // Unveränderten, leeren Willkommens-Tab ersetzen
    const replace = tabs.length === 1 && !tabs[0].path && !isDirty(tabs[0]) && tabs[0].model.getValue() === WELCOME ? tabs[0] : null;
    createTab({ path, name, content });
    if (replace) { tabs.splice(tabs.indexOf(replace), 1); replace.model.dispose(); renderTabs(); }
  }

  // ---------------------------------------------------------------- "Befehle laden"
  const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
  function showPanel(title, html) {
    $('panelTitle').textContent = title;
    $('panelBody').innerHTML = html;
    $('panel').classList.remove('wide');
    $('panel').hidden = false;
  }
  function openPanel(title, node, wide) {
    $('panelTitle').textContent = title;
    $('panelBody').replaceChildren(node);
    $('panel').classList.toggle('wide', !!wide);
    $('panel').hidden = false;
  }
  function closePanel() { $('panel').hidden = true; if (editor) editor.focus(); }
  function smallButton(text, onClick) {
    const b = document.createElement('button');
    b.textContent = text;
    b.addEventListener('click', e => { e.stopPropagation(); onClick(); });
    return b;
  }
  function itemEl(title, desc, onClick, extra = []) {
    const el = document.createElement('div');
    el.className = 'item';
    const txt = document.createElement('div');
    txt.className = 'txt';
    const t = document.createElement('div'); t.className = 't'; t.textContent = title;
    const d = document.createElement('div'); d.className = 'd'; d.textContent = desc || '';
    txt.append(t, d);
    el.append(txt, ...extra.map(([label, fn]) => smallButton(label, fn)));
    el.title = desc || title;
    el.addEventListener('click', onClick);
    return el;
  }

  async function loadAll() {
    const btn = $('btnLoad');
    btn.disabled = true;
    hint('Lade alle Module für IntelliSense … das kann etwas dauern.');
    showPanel('Befehle werden geladen …', '<span class="muted">Alle Module und Baupläne werden geladen. Das dauert beim ersten Mal bis zu einer Minute.</span>');
    const res = await request({ t: 'loadall' }, 4 * 60 * 1000);
    btn.disabled = false;
    if (!res || res.error) {
      showPanel('Laden fehlgeschlagen', '<span class="bad">' + esc(res ? res.error : 'Keine Antwort vom Helfer.') + '</span>');
      return;
    }
    const failed = res.failed || [];
    const stubs = res.stubs || [];
    let html = '<div class="ok">✓ ' + (res.commands || 0).toLocaleString('de-DE') + ' Befehle aus ' + (res.loaded || []).length + ' Modulen geladen.</div>';
    html += stubs.length
      ? '<div class="muted" style="margin-top:6px">Verbindungs-Befehle: ' + stubs.map(esc).join(', ') + '</div>'
      : '<div class="muted" style="margin-top:6px">Exchange-/Purview-Befehle wie <code>Get-Recipient</code> fehlen noch: einmal im Terminal mit Exchange bzw. Purview verbinden (z. B. <code>Connect-M365 Exchange</code>), danach erneut laden.</div>';
    if (failed.length)
      html += '<div class="bad" style="margin-top:8px">Nicht geladen:</div><ul>' + failed.map(f => '<li><code>' + esc(f.name) + '</code>: ' + esc(f.error) + '</li>').join('') + '</ul>';
    showPanel('IntelliSense bereit', html);
    hint('IntelliSense: ' + (res.commands || 0) + ' Befehle geladen');
  }

  // ---------------------------------------------------------------- Zuletzt geöffnet
  const RECENT_KEY = 'm365m.editor.recent';
  const baseName = p => p.split(/[\\/]/).pop();
  const dirName = p => p.slice(0, Math.max(0, p.length - baseName(p).length - 1));
  function recentList() {
    try { return JSON.parse(localStorage.getItem(RECENT_KEY) || '[]').filter(p => typeof p === 'string'); } catch { return []; }
  }
  function storeRecent(list) { try { localStorage.setItem(RECENT_KEY, JSON.stringify(list.slice(0, 15))); } catch { } }
  function rememberRecent(path) {
    if (!path) return;
    storeRecent([path, ...recentList().filter(p => p.toLowerCase() !== path.toLowerCase())]);
  }
  function forgetRecent(path) { storeRecent(recentList().filter(p => p.toLowerCase() !== path.toLowerCase())); }

  async function openRecent(path) {
    const res = await request({ t: 'read', path }, 10000);
    if (res && res.ok) { closePanel(); openFile(path, baseName(path), res.content); return; }
    forgetRecent(path);
    hint('Datei nicht mehr vorhanden – aus der Liste entfernt.');
    showRecent();
  }

  function showRecent() {
    const list = recentList();
    const body = document.createElement('div');
    if (!list.length) body.innerHTML = '<span class="muted">Noch keine Skripte geöffnet oder gespeichert.</span>';
    for (const path of list) body.append(itemEl(baseName(path), dirName(path), () => openRecent(path), [['Entfernen', () => { forgetRecent(path); showRecent(); }]]));
    openPanel('Zuletzt geöffnet', body, true);
  }

  // ---------------------------------------------------------------- Snippets
  let snippetIndex = null;
  async function builtinSnippets() {
    if (!snippetIndex) {
      try { snippetIndex = await (await fetch('snippets/index.json')).json(); } catch { snippetIndex = []; }
    }
    return snippetIndex;
  }
  async function snippetCode(s) {
    if (s.content != null) return s.content;
    const r = await fetch('snippets/' + s.file);
    return (await r.text()).replace(/^﻿/, '');
  }

  function insertCode(code) {
    if (!code.endsWith('\n')) code += '\n';
    const model = active.model;
    if (!isDirty(active) && model.getValue() === WELCOME) {
      editor.executeEdits('snippet', [{ range: model.getFullModelRange(), text: code }]);
      editor.setPosition({ lineNumber: 1, column: 1 });
    } else {
      const sel = editor.getSelection();
      const line = model.getLineContent(sel.startLineNumber);
      if (sel.isEmpty() && line.trim()) {
        // Mitten in einer Zeile: als neuen Block unter der aktuellen Zeile einfügen
        const end = model.getLineMaxColumn(sel.startLineNumber);
        editor.executeEdits('snippet', [{ range: new monaco.Range(sel.startLineNumber, end, sel.startLineNumber, end), text: '\n' + code.replace(/\n$/, ''), forceMoveMarkers: true }]);
      } else {
        editor.executeEdits('snippet', [{ range: sel, text: code, forceMoveMarkers: true }]);
      }
    }
    editor.pushUndoStop();
    editor.focus();
  }

  async function useSnippet(s, newTab) {
    const code = await snippetCode(s);
    closePanel();
    if (newTab || !active) createTab({ name: s.file && /\.ps1$/i.test(s.file) ? s.file : null, content: code.endsWith('\n') ? code : code + '\n' });
    else insertCode(code);
    hint('Snippet eingefügt – Platzhalter wie user@contoso.com anpassen.');
  }

  async function saveOwnSnippet() {
    if (!active) return;
    const sel = editor.getSelection();
    const marked = sel && !sel.isEmpty();
    const code = marked ? active.model.getValueInRange(sel) : active.model.getValue();
    if (!code.trim()) { hint('Nichts zu speichern – erst Code schreiben oder markieren.'); return; }
    const name = prompt('Name für das eigene Snippet' + (marked ? ' (markierter Code)' : ' (ganzes Skript)') + ':', active.name.replace(/\.ps1$/i, ''));
    if (!name || !name.trim()) return;
    const res = await request({ t: 'savesnippet', name: name.trim(), content: code }, 10000);
    if (res && res.ok) { hint('Snippet „' + name.trim() + '“ gespeichert'); showSnippets(); }
    else hint('Speichern fehlgeschlagen: ' + ((res && res.error) || 'keine Antwort'));
  }

  async function showSnippets() {
    const own = await request({ t: 'snippets' }, 10000);
    const ownItems = own && Array.isArray(own.items)
      ? own.items.map(x => ({ cat: 'Eigene Snippets', name: x.name, desc: x.path, content: x.content, file: x.name + '.ps1' }))
      : [];
    const all = [...ownItems, ...(await builtinSnippets())];

    const wrap = document.createElement('div');
    const search = document.createElement('input');
    search.className = 'search';
    search.placeholder = 'Suchen … (↑↓ wählen, Enter = einfügen, Strg+Enter = neuer Tab)';
    const list = document.createElement('div');
    const foot = document.createElement('div');
    foot.className = 'foot';
    foot.append(smallButton('Markierung als eigenes Snippet speichern …', saveOwnSnippet),
                smallButton('Ordner der eigenen Snippets öffnen', () => post({ t: 'snippetfolder' })));

    let shown = [], sel = 0;
    const render = () => {
      const words = search.value.toLowerCase().split(/\s+/).filter(Boolean);
      shown = all.filter(s => words.every(w => (s.name + ' ' + (s.desc || '') + ' ' + s.cat).toLowerCase().includes(w)));
      sel = Math.max(0, Math.min(sel, shown.length - 1));
      list.replaceChildren();
      let cat = null;
      shown.forEach((s, i) => {
        if (s.cat !== cat) {
          cat = s.cat;
          const c = document.createElement('div');
          c.className = 'cat';
          c.textContent = cat;
          list.append(c);
        }
        const el = itemEl(s.name, s.desc, () => useSnippet(s, false), [['In neuem Tab', () => useSnippet(s, true)]]);
        if (i === sel) { el.classList.add('sel'); requestAnimationFrame(() => el.scrollIntoView({ block: 'nearest' })); }
        list.append(el);
      });
      if (!shown.length) list.innerHTML = '<span class="muted">Nichts gefunden.</span>';
    };
    search.addEventListener('input', () => { sel = 0; render(); });
    search.addEventListener('keydown', e => {
      if (e.key === 'ArrowDown') { sel++; render(); }
      else if (e.key === 'ArrowUp') { sel--; render(); }
      else if (e.key === 'Enter' && shown[sel]) useSnippet(shown[sel], e.ctrlKey);
      else if (e.key === 'Escape') closePanel();
      else return;
      e.preventDefault();
    });
    wrap.append(search, list, foot);
    render();
    openPanel('Snippets', wrap, true);
    search.focus();
  }

  // ---------------------------------------------------------------- Ausführen
  async function run(mode) {
    if (!active) return;
    const tab = active;
    if (mode === 'selection') {
      const sel = editor.getSelection();
      const code = sel.isEmpty() ? tab.model.getLineContent(sel.startLineNumber) : tab.model.getValueInRange(sel);
      if (!code.trim()) return;
      post({ t: 'run', mode, code, name: tab.name });
      hint(sel.isEmpty() ? 'Zeile ' + sel.startLineNumber + ' wird ausgeführt …' : 'Auswahl wird ausgeführt …');
      return;
    }
    // Gespeicherte Datei: vorher sichern, dann die echte Datei ausführen ($PSScriptRoot stimmt)
    if (tab.path && isDirty(tab) && !(await save(tab))) return;
    post({ t: 'run', mode: 'all', code: tab.model.getValue(), path: tab.path && !isDirty(tab) ? tab.path : null, name: tab.name });
    hint('Skript wird ausgeführt …');
  }

  // ---------------------------------------------------------------- Sitzung merken (pro Profil)
  let sessionTimer = 0;
  function scheduleSessionSave() {
    clearTimeout(sessionTimer);
    sessionTimer = setTimeout(saveSession, 800);
  }
  function saveSession() {
    try {
      const data = {
        active: tabs.indexOf(active),
        untitled: untitledCounter,
        tabs: tabs.map(t => ({ path: t.path, name: t.name, dirty: isDirty(t), content: (!t.path || isDirty(t)) ? t.model.getValue() : null }))
      };
      localStorage.setItem('m365m.editor.' + profileId, JSON.stringify(data));
    } catch { }
  }
  async function restoreSession() {
    let data = null;
    try { data = JSON.parse(localStorage.getItem('m365m.editor.' + profileId) || 'null'); } catch { }
    if (!data || !Array.isArray(data.tabs) || data.tabs.length === 0) { createTab(); return; }
    untitledCounter = data.untitled || 1;
    for (const t of data.tabs) {
      if (t.path && t.content == null) {
        const res = await request({ t: 'read', path: t.path }, 10000);
        if (res && res.ok) createTab({ path: t.path, name: t.name, content: res.content });
      } else {
        createTab({ path: t.path, name: t.name, content: t.content ?? '', dirty: !!t.dirty });
      }
    }
    if (tabs.length === 0) createTab();
    else activate(tabs[Math.max(0, Math.min(data.active ?? 0, tabs.length - 1))]);
  }

  // ---------------------------------------------------------------- Start
  function setTheme(name) {
    document.documentElement.classList.toggle('light', name === 'light');
    if (window.monaco) monaco.editor.setTheme(name === 'light' ? 'm365-light' : 'm365-dark');
  }

  function start() {
    registerPowerShell();
    editor = monaco.editor.create($('editor'), {
      model: null,
      theme: 'm365-dark',
      automaticLayout: true,
      fontFamily: '"Cascadia Mono", "Cascadia Code", Consolas, monospace',
      fontSize: 13,
      lineHeight: 20,
      tabSize: 4,
      insertSpaces: true,
      minimap: { enabled: true, renderCharacters: false },
      stickyScroll: { enabled: true },
      bracketPairColorization: { enabled: true },
      guides: { bracketPairs: 'active', indentation: true },
      renderWhitespace: 'selection',
      smoothScrolling: true,
      cursorSmoothCaretAnimation: 'on',
      scrollBeyondLastLine: false,
      padding: { top: 8 },
      fixedOverflowWidgets: true,
      wordBasedSuggestions: 'off',
      quickSuggestions: { other: true, comments: false, strings: false },
      quickSuggestionsDelay: 150,
      suggestOnTriggerCharacters: true,
      tabCompletion: 'on',
      acceptSuggestionOnEnter: 'smart',
      snippetSuggestions: 'none',
      suggest: { showWords: false, preview: true, showStatusBar: true }
    });
    editor.onDidChangeCursorPosition(updateStatus);

    // Tab wie in der PowerShell-Konsole: direkt hinter einem Wort, "-" oder "$" öffnet Tab die Vorschläge,
    // sonst rückt Tab wie gewohnt ein. (Ist die Liste offen, übernimmt Tab den Vorschlag.)
    editor.addCommand(monaco.KeyCode.Tab, () => {
      const model = editor.getModel();
      const pos = editor.getPosition();
      const before = model.getLineContent(pos.lineNumber).substring(0, pos.column - 1);
      if (before.trim() && /[\w\-$:\\.\]]$/.test(before))
        editor.trigger('keyboard', 'editor.action.triggerSuggest', {});
      else
        editor.trigger('keyboard', 'tab', null);
    }, '!suggestWidgetVisible && !inSnippetMode && !editorHasSelection && !editorHasMultipleSelections && editorTextFocus');

    // Tastenkürzel – global abfangen, egal wo der Fokus gerade ist
    window.addEventListener('keydown', e => {
      const k = e.key.toLowerCase();
      const handled =
        (e.key === 'F5' && !e.ctrlKey) ? (run('all'), true) :
        (e.key === 'F8') ? (run('selection'), true) :
        (e.ctrlKey && (e.key === 'Pause' || e.key === 'Cancel')) ? (post({ t: 'stop' }), true) :
        (e.ctrlKey && e.shiftKey && k === 's') ? (active && save(active, true), true) :
        (e.ctrlKey && !e.shiftKey && k === 's') ? (active && save(active), true) :
        (e.ctrlKey && !e.shiftKey && k === 'n') ? (createTab(), true) :
        (e.ctrlKey && !e.shiftKey && k === 'o') ? (post({ t: 'open' }), true) :
        (e.ctrlKey && !e.shiftKey && k === 'j') ? (showSnippets(), true) :
        (e.ctrlKey && !e.shiftKey && k === 'w') ? (active && closeTab(active), true) :
        (e.ctrlKey && e.key === 'Tab' && tabs.length > 1) ? (activate(tabs[(tabs.indexOf(active) + (e.shiftKey ? -1 : 1) + tabs.length) % tabs.length]), true) :
        false;
      if (handled) { e.preventDefault(); e.stopPropagation(); }
    }, true);

    initTabStrip();
    $('btnNew').onclick = () => createTab();
    $('btnOpen').onclick = () => post({ t: 'open' });
    $('btnSave').onclick = () => active && save(active);
    $('btnRun').onclick = () => run('all');
    $('btnRunSel').onclick = () => run('selection');
    $('btnStop').onclick = () => post({ t: 'stop' });
    $('btnLoad').onclick = loadAll;
    $('btnRecent').onclick = showRecent;
    $('btnSnippets').onclick = showSnippets;
    $('panelClose').onclick = closePanel;

    if (!host) { createTab(); return; }   // ohne App (z. B. im Browser getestet)

    host.addEventListener('message', async e => {
      const m = e.data;
      switch (m.t) {
        case 'res': { const cb = pending.get(m.id); if (cb) { pending.delete(m.id); cb(m); } break; }
        case 'init': profileId = m.profileId || 'default'; setTheme(m.theme); await restoreSession(); break;
        case 'theme': setTheme(m.name); break;
        case 'opened': openFile(m.path, m.name, m.content); break;
        case 'focus': editor.focus(); break;
        case 'hint': hint(m.text); break;
        case 'newtab': createTab({ name: m.name, content: m.content }); hint('Aus dem RBAC-Bereich übernommen'); break;
      }
    });
    post({ t: 'ready' });
  }
})();