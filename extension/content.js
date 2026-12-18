// UI Pick — an overlay for marking UI edits right on the page.
// Ctrl+Shift+X — pick mode. Click a button/field/dropdown → presets + a comment.
// Then "Send" → Claude Code / Codex (via the bridge), a GitHub issue, or copy the prompt.
(() => {
  'use strict';
  if (window.__uipickLoaded) return;
  window.__uipickLoaded = true;
  // A DOM attribute is visible from every JS world: don't start a second overlay
  // if the page already runs the script-tag version or the extension.
  if (document.documentElement.hasAttribute('data-uipick')) return;
  document.documentElement.setAttribute('data-uipick', globalThis.chrome && chrome.runtime && chrome.runtime.id ? 'extension' : 'script');

  const PRESETS = globalThis.UIPICK_PRESETS || [];
  const CATS = globalThis.UIPICK_CATEGORIES || [];
  const PMAP = Object.fromEntries(PRESETS.map((p) => [p.id, p]));

  // ───────────────────────── host adapter (extension / script tag) ─────────────────────────
  const HOST = (() => {
    if (globalThis.chrome && chrome.runtime && chrome.runtime.id) {
      const send = (m) => new Promise((res) => {
        try {
          chrome.runtime.sendMessage(m, (r) => {
            const err = chrome.runtime.lastError;
            res(r || { ok: false, error: err ? err.message : 'no response from the extension' });
          });
        } catch (e) { res({ ok: false, error: String(e) }); }
      });
      return {
        kind: 'extension',
        get: async (k) => (await chrome.storage.local.get(k))[k],
        set: (k, v) => chrome.storage.local.set({ [k]: v }),
        bridge: (path, method, body) => send({ type: 'bridge', path, method, body }),
        capture: () => send({ type: 'capture' }),
        github: (op, payload = {}) => send({ type: 'github', op, ...payload }),
        onToggle: (fn) => chrome.runtime.onMessage.addListener((m, _s, reply) => {
          if (m && m.type === 'toggle') { fn(); reply({ ok: true }); }
        }),
      };
    }
    const h = globalThis.__UIPICK_HOST || null;
    return {
      kind: h ? 'script' : 'none',
      get: async (k) => { try { return JSON.parse(localStorage.getItem(k)); } catch { return null; } },
      set: async (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) { console.warn('[ui-pick]', e); } },
      bridge: async (path, method, body) => {
        if (!h) return { ok: false, error: 'bridge is not connected' };
        try {
          const r = await fetch(h.bridgeUrl + path, {
            method: method || 'GET',
            headers: { 'content-type': 'application/json' },
            body: body ? JSON.stringify(body) : undefined,
          });
          const data = await r.json();
          return r.ok ? { ok: true, data } : { ok: false, error: data.error || r.statusText };
        } catch (e) { return { ok: false, error: String(e.message || e) }; }
      },
      capture: async () => ({ ok: false }),
      github: async () => ({ ok: false, error: 'GitHub is only available in the extension' }),
      onToggle: () => {},
    };
  })();

  // ───────────────────────── state ─────────────────────────
  const STORE_KEY = 'uipick:' + location.origin;
  let annotations = [];
  let active = false;      // overlay is shown
  let picking = false;     // pick mode
  let hoverBase = null;    // element under the cursor
  let current = null;      // chosen level (after ↑/↓)
  let depthStack = [];
  const multiSel = new Set();
  let editing = null;      // { els, ann, presets:Set, note, tab, q }
  let panelOpen = false;
  let menuOpen = false;
  const refs = new Map();  // ann.id → Element[]
  let pollTimer = null;

  const KIND_LABEL = {
    button: 'button', link: 'link', input: 'field', select: 'dropdown',
    toggle: 'toggle', list: 'list item', group: 'group', heading: 'heading', text: 'text',
  };
  const pageKey = () => location.origin + location.pathname + location.search;

  // ───────────────────────── DOM helpers ─────────────────────────
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const raf2 = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  const INTERACTIVE = [
    'button', 'a[href]', 'input:not([type=hidden])', 'select', 'textarea', 'summary', 'label[for]',
    '[role=button]', '[role=link]', '[role=tab]', '[role=menuitem]', '[role=menuitemcheckbox]', '[role=menuitemradio]',
    '[role=option]', '[role=switch]', '[role=checkbox]', '[role=radio]', '[role=slider]', '[role=spinbutton]',
    '[role=combobox]', '[role=listbox]', '[role=treeitem]', '[role=textbox]', '[contenteditable=""]', '[contenteditable=true]',
    '[tabindex]:not([tabindex="-1"])', '[onclick]', '[draggable=true]', 'video', 'audio',
  ].join(',');

  function findInteractive(start) {
    let pointerCandidate = null;
    for (let el = start; el && el.nodeType === 1 && el !== document.documentElement && el !== document.body; el = el.parentElement) {
      if (el.matches(INTERACTIVE)) return el;
      if (!pointerCandidate) {
        // React/Vue attach handlers via delegation, so there is no onclick attribute — rely on cursor:pointer
        const cur = getComputedStyle(el).cursor;
        const parent = el.parentElement;
        if (cur === 'pointer' && (!parent || getComputedStyle(parent).cursor !== 'pointer')) pointerCandidate = el;
      }
    }
    return pointerCandidate;
  }

  // Text: headings, paragraphs, labels, captions… Interactive elements always win;
  // text is the fallback when nothing clickable is under the cursor.
  const HEADING = 'h1,h2,h3,h4,h5,h6,[role=heading]';
  const TEXT_BLOCK = HEADING + ',p,blockquote,figcaption,li,dt,dd,td,th,caption,legend,label,pre,address';
  const hasOwnText = (el) => [...el.childNodes].some((n) => n.nodeType === 3 && n.nodeValue.trim().length > 1);
  const isPointer = (el) => getComputedStyle(el).cursor === 'pointer';

  function isTextual(el) {
    if (el.matches(INTERACTIVE) || isPointer(el)) return false;
    return el.matches(HEADING) || hasOwnText(el);
  }

  function findText(start) {
    for (let el = start; el && el.nodeType === 1 && el !== document.documentElement && el !== document.body; el = el.parentElement) {
      if (!hasOwnText(el) && !el.matches(HEADING)) continue;
      // an inline piece (<strong>, <span>) inside a paragraph/heading → take the whole block; ↑ goes further up
      if (getComputedStyle(el).display.startsWith('inline')) {
        const block = el.parentElement && el.parentElement.closest(TEXT_BLOCK);
        if (block && block !== document.body) return block;
      }
      return el;
    }
    return null;
  }

  const findTarget = (start) => findInteractive(start) || findText(start);

  function countInteractive(el) {
    try { return el.querySelectorAll(INTERACTIVE).length; } catch { return 0; }
  }

  function kindOf(el) {
    const tag = el.tagName.toLowerCase();
    // a paragraph with a couple of inline links is still text, not a group of controls
    if (isTextual(el) && !el.draggable && (el.matches(TEXT_BLOCK) || countInteractive(el) < 2)) return el.matches(HEADING) ? 'heading' : 'text';
    const role = el.getAttribute('role');
    const type = (el.getAttribute('type') || '').toLowerCase();
    if (tag === 'input') {
      if (type === 'checkbox' || type === 'radio') return 'toggle';
      if (['button', 'submit', 'reset', 'image'].includes(type)) return 'button';
      return 'input';
    }
    if (tag === 'textarea' || el.isContentEditable || ['textbox', 'spinbutton', 'slider', 'searchbox'].includes(role)) return 'input';
    if (tag === 'select' || role === 'combobox' || role === 'listbox') return 'select';
    if (['switch', 'checkbox', 'radio', 'tab', 'menuitemcheckbox', 'menuitemradio'].includes(role)) return 'toggle';
    if (tag === 'a' || role === 'link') return 'link';
    if (tag === 'li' || tag === 'tr' || ['option', 'treeitem', 'row', 'listitem', 'menuitem'].includes(role) || el.draggable) return 'list';
    if (tag === 'button' || role === 'button' || tag === 'summary') return 'button';
    if (countInteractive(el) >= 2) return 'group';
    return el.matches(INTERACTIVE) || isPointer(el) ? 'button' : 'group';
  }

  // kind for a picked element: a container with several controls is a group, unless it is a text block
  const pickKind = (el) => !el.matches(INTERACTIVE) && countInteractive(el) >= 2 && !(isTextual(el) && el.matches(TEXT_BLOCK)) ? 'group' : kindOf(el);

  function labelOf(el) {
    const tag = el.tagName.toLowerCase();
    const isPass = tag === 'input' && (el.getAttribute('type') || '').toLowerCase() === 'password';
    const lbl = el.labels && el.labels[0] ? el.labels[0].innerText : '';
    const t = el.getAttribute('aria-label') || lbl || (tag === 'input' || tag === 'textarea' ? '' : el.innerText) ||
      el.getAttribute('placeholder') || el.getAttribute('title') || el.getAttribute('alt') ||
      (!isPass && tag === 'input' ? el.value : '') || el.getAttribute('name') || '';
    return String(t).replace(/\s+/g, ' ').trim().slice(0, 60);
  }

  const BAD_CLASS = /^(css|sc|jsx|svelte|emotion|chakra|mantine|tw)-|[0-9a-f]{6,}|__|[:[\]/]/;
  const BAD_ID = /\d{3,}|:|^[0-9]|^(radix|headlessui|react-aria|mui)-/;

  function cssPath(el) {
    const E = (s) => CSS.escape(s);
    const uniq = (s) => { try { return document.querySelectorAll(s).length === 1; } catch { return false; } };
    if (el.id && !BAD_ID.test(el.id) && uniq('#' + E(el.id))) return '#' + E(el.id);
    for (const a of ['data-testid', 'data-test', 'data-cy', 'data-qa']) {
      const v = el.getAttribute(a);
      if (v && uniq(`[${a}="${E(v)}"]`)) return `[${a}="${E(v)}"]`;
    }
    const parts = [];
    for (let node = el; node && node.nodeType === 1 && node !== document.documentElement; node = node.parentElement) {
      let part = node.tagName.toLowerCase();
      if (node !== el && node.id && !BAD_ID.test(node.id)) {
        part = '#' + E(node.id);
      } else {
        const cls = [...node.classList].filter((c) => !BAD_CLASS.test(c) && c.length < 32).slice(0, 2);
        if (cls.length) part += '.' + cls.map(E).join('.');
        const parent = node.parentElement;
        if (parent) {
          const sibs = [...parent.children].filter((c) => c.tagName === node.tagName);
          if (sibs.length > 1) part += `:nth-of-type(${sibs.indexOf(node) + 1})`;
        }
      }
      parts.unshift(part);
      const sel = parts.join(' > ');
      if (uniq(sel)) return sel;
    }
    return parts.join(' > ');
  }

  function snippet(el) {
    let h = el.outerHTML || '';
    if (h.length > 360) {
      const open = (h.match(/^<[^>]+>/) || [''])[0].slice(0, 240);
      const text = (el.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 60);
      h = `${open}${text ? text + '…' : '…'}</${el.tagName.toLowerCase()}>`;
    }
    return h.replace(/\s+/g, ' ');
  }

  function probeFramework(el) {
    try {
      el.setAttribute('data-uipick-probe', '');
      document.dispatchEvent(new CustomEvent('uipick:probe'));
      const raw = el.getAttribute('data-uipick-info');
      return raw ? JSON.parse(raw) : null;
    } catch { return null; } finally {
      el.removeAttribute('data-uipick-probe');
      el.removeAttribute('data-uipick-info');
    }
  }

  // real width of the text (not the block), line count and characters per line
  function textMeasure(el, cs) {
    try {
      const range = document.createRange();
      range.selectNodeContents(el);
      const rects = [...range.getClientRects()].filter((x) => x.width > 0);
      const lh = parseFloat(cs.lineHeight) || parseFloat(cs.fontSize) * 1.2;
      let lines = 0, last = -Infinity;
      for (const t of rects.map((x) => x.top).sort((a, b) => a - b)) if (t > last + lh * 0.6) { lines++; last = t; }
      lines = lines || 1;
      const w = Math.round(range.getBoundingClientRect().width);
      const len = (el.innerText || '').replace(/\s+/g, ' ').trim().length;
      return `, text ${w}px wide, ${lines} line${lines > 1 ? 's' : ''}` + (lines > 1 ? ` (~${Math.round(len / lines)} chars per line)` : '');
    } catch { return ''; }
  }

  function describe(el) {
    const r = el.getBoundingClientRect();
    const cs = getComputedStyle(el);
    const fw = probeFramework(el);
    const hasTransition = cs.transitionDuration.split(',').some((d) => parseFloat(d) > 0);
    const tsplit = (v) => v.split(/,(?![^(]*\))/).map((x) => x.trim());
    const tp = tsplit(cs.transitionProperty), td = tsplit(cs.transitionDuration), te = tsplit(cs.transitionTimingFunction);
    const transition = hasTransition ? tp.map((p, i) => `${p} ${td[i % td.length]} ${te[i % te.length]}`).join(', ') : undefined;
    const kind = kindOf(el);
    const textKind = kind === 'heading' || kind === 'text';
    return {
      tag: el.tagName.toLowerCase(),
      kind,
      label: labelOf(el),
      selector: cssPath(el),
      role: el.getAttribute('role') || undefined,
      type: el.getAttribute('type') || undefined,
      href: el.getAttribute('href') || undefined,
      html: snippet(el),
      size: `${Math.round(r.width)}×${Math.round(r.height)}`,
      style: `font ${cs.fontSize}/${cs.fontWeight}, color ${cs.color}, bg ${cs.backgroundColor}, radius ${cs.borderRadius}` +
        (transition ? `, transition ${transition}` : ''),
      framework: fw && fw.framework ? fw : undefined,
      ...(textKind ? {
        text: (el.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 400) || undefined,
        typography: `family ${cs.fontFamily.split(',')[0].replace(/["']/g, '')}, size ${cs.fontSize}, line-height ${cs.lineHeight}, ` +
          `weight ${cs.fontWeight}, letter-spacing ${cs.letterSpacing}, align ${cs.textAlign}` + textMeasure(el, cs),
      } : {}),
    };
  }

  function unionRect(els) {
    let l = Infinity, t = Infinity, r = -Infinity, b = -Infinity;
    for (const el of els) {
      if (!el || !el.isConnected) continue;
      const x = el.getBoundingClientRect();
      if (!x.width && !x.height) continue;
      l = Math.min(l, x.left); t = Math.min(t, x.top); r = Math.max(r, x.right); b = Math.max(b, x.bottom);
    }
    if (l === Infinity) return null;
    return { left: l, top: t, right: r, bottom: b, width: r - l, height: b - t };
  }

  function resolve(a) {
    const cached = refs.get(a.id);
    if (cached && cached.length && cached.every((e) => e.isConnected)) return cached;
    if (a.page !== pageKey()) return [];
    const els = [];
    for (const t of a.targets) {
      try { const e = document.querySelector(t.selector); if (e) els.push(e); } catch { /* bad selector */ }
    }
    refs.set(a.id, els);
    return els;
  }

  // ───────────────────────── UI ─────────────────────────
  const CSS_TEXT = `
  :host { all: initial; }
  * { box-sizing: border-box; }
  .layer { position: fixed; inset: 0; pointer-events: none; font: 13px/1.4 ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; color: #ececf1; -webkit-font-smoothing: antialiased; }
  button { font: inherit; color: inherit; cursor: pointer; }
  .hl { position: fixed; border: 2px solid #8b6cff; border-radius: 6px; background: rgba(139,108,255,.10); box-shadow: 0 0 0 4000px rgba(10,10,20,.12); transition: all .08s ease-out; }
  .hl-tag { position: absolute; left: -2px; bottom: calc(100% + 6px); white-space: nowrap; background: #8b6cff; color: #fff; font-size: 11.5px; font-weight: 600; padding: 3px 8px; border-radius: 6px; max-width: 420px; overflow: hidden; text-overflow: ellipsis; }
  .hl-tag.below { bottom: auto; top: calc(100% + 6px); }
  .hl-tag i { font-style: normal; opacity: .75; font-weight: 500; }
  .sel { position: fixed; border: 2px dashed #ffb02e; border-radius: 6px; background: rgba(255,176,46,.08); }
  .sel.edit { border: 2px solid #8b6cff; background: rgba(139,108,255,.08); }
  .ghost { position: fixed; border: 2px solid #ff4d8d; border-radius: 6px; background: rgba(255,77,141,.10); }
  .marker { position: fixed; pointer-events: auto; min-width: 22px; height: 22px; padding: 0 6px; border-radius: 11px; background: #8b6cff; color: #fff; border: 2px solid #fff; font-size: 11px; font-weight: 700; display: grid; place-items: center; box-shadow: 0 2px 8px rgba(0,0,0,.35); transform: translate(-50%,-50%); transition: transform .12s; }
  .marker:hover { transform: translate(-50%,-50%) scale(1.15); }

  .bar { position: fixed; left: 50%; bottom: 18px; transform: translateX(-50%); pointer-events: auto; display: flex; align-items: center; gap: 4px; padding: 5px; background: rgba(22,22,28,.94); backdrop-filter: blur(12px); border: 1px solid rgba(255,255,255,.1); border-radius: 14px; box-shadow: 0 10px 40px rgba(0,0,0,.45); }
  .bar > button, .send > button { border: 0; background: transparent; padding: 7px 11px; border-radius: 9px; display: flex; align-items: center; gap: 6px; white-space: nowrap; }
  .bar > button:hover, .send > button:hover { background: rgba(255,255,255,.08); }
  .bar .on { background: #8b6cff !important; color: #fff; }
  .bar .count { background: rgba(255,255,255,.14); border-radius: 8px; padding: 0 6px; font-size: 11.5px; }
  .bar .sep { width: 1px; height: 20px; background: rgba(255,255,255,.12); margin: 0 2px; }
  .send { position: relative; }
  .send > button.primary { background: #ececf1; color: #16161c; font-weight: 600; }
  .send > button.primary:hover { background: #fff; }
  .send > button[disabled] { opacity: .45; cursor: default; }
  .menu { position: absolute; bottom: calc(100% + 10px); right: 0; width: 300px; background: #1c1c23; border: 1px solid rgba(255,255,255,.1); border-radius: 12px; padding: 6px; box-shadow: 0 12px 40px rgba(0,0,0,.5); }
  .menu button { display: block; width: 100%; text-align: left; border: 0; background: transparent; padding: 8px 10px; border-radius: 8px; }
  .menu button:hover { background: rgba(255,255,255,.07); }
  .menu b { display: block; font-weight: 600; }
  .menu small { display: block; opacity: .55; font-size: 11.5px; }
  .menu hr { border: 0; border-top: 1px solid rgba(255,255,255,.08); margin: 4px 2px; }
  .hint { position: fixed; left: 50%; bottom: 66px; transform: translateX(-50%); background: rgba(22,22,28,.85); border: 1px solid rgba(255,255,255,.08); padding: 5px 12px; border-radius: 9px; font-size: 12px; color: #b9b9c6; white-space: nowrap; }
  kbd { font: 11px ui-monospace, monospace; background: rgba(255,255,255,.1); border-radius: 4px; padding: 1px 5px; color: #ececf1; }

  .editor { position: fixed; width: 392px; height: min(600px, calc(100vh - 92px)); pointer-events: auto; display: flex; flex-direction: column; background: rgba(22,22,28,.97); backdrop-filter: blur(14px); border: 1px solid rgba(255,255,255,.1); border-radius: 14px; box-shadow: 0 18px 60px rgba(0,0,0,.55); overflow: hidden; }
  .ed-head { display: flex; align-items: flex-start; gap: 8px; padding: 12px 12px 6px 14px; }
  .ed-title { flex: 1; min-width: 0; }
  .ed-title .k { display: inline-block; font-size: 11px; font-weight: 600; text-transform: uppercase; letter-spacing: .04em; color: #b7a6ff; margin-bottom: 2px; }
  .ed-title .n { font-size: 15px; font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .ed-title .s { font: 11px ui-monospace, monospace; color: #8d8d9c; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; margin-top: 2px; }
  .icon { border: 0; background: rgba(255,255,255,.06); width: 28px; height: 28px; border-radius: 8px; display: grid; place-items: center; flex: none; }
  .icon:hover { background: rgba(255,255,255,.12); }
  .search { margin: 6px 12px 8px; padding: 8px 10px; border-radius: 9px; border: 1px solid rgba(255,255,255,.1); background: rgba(255,255,255,.04); color: inherit; font: inherit; outline: none; }
  .search:focus, textarea:focus { border-color: #8b6cff; }
  .tabs { display: flex; flex-wrap: wrap; gap: 4px; padding: 0 12px 8px; flex: none; }
  .tab { border: 0; background: rgba(255,255,255,.05); padding: 5px 10px; border-radius: 999px; font-size: 12px; white-space: nowrap; color: #c3c3cf; }
  .tab:hover { background: rgba(255,255,255,.1); }
  .tab.on { background: #ececf1; color: #16161c; font-weight: 600; }
  .tab .dot { display: inline-block; width: 6px; height: 6px; background: #8b6cff; border-radius: 3px; margin-left: 5px; vertical-align: middle; }
  .chips { display: flex; flex-wrap: wrap; gap: 6px; padding: 2px 12px 10px; overflow-y: auto; overscroll-behavior: contain; min-height: 60px; flex: 1 1 auto; align-content: flex-start; }
  .chip { border: 1px solid rgba(255,255,255,.1); background: rgba(255,255,255,.03); padding: 6px 10px; border-radius: 9px; font-size: 12.5px; text-align: left; }
  .chip:hover { border-color: rgba(139,108,255,.6); background: rgba(139,108,255,.10); }
  .chip.on { border-color: #8b6cff; background: #8b6cff; color: #fff; }
  .chip .st { color: #ffc94d; }
  .chip.on .st { color: #fff; }
  .desc { margin: 0 12px; padding: 8px 10px; min-height: 52px; border-radius: 9px; background: rgba(255,255,255,.04); font-size: 12px; color: #b9b9c6; flex: none; }
  .desc b { color: #ececf1; }
  .empty { padding: 10px 2px; color: #8d8d9c; font-size: 12px; }
  textarea { margin: 8px 12px 0; padding: 9px 10px; min-height: 64px; resize: vertical; border-radius: 9px; border: 1px solid rgba(255,255,255,.1); background: rgba(255,255,255,.04); color: inherit; font: inherit; outline: none; flex: none; }
  .editor.compact .desc { display: none; }
  .editor.compact textarea { min-height: 42px; }
  .ed-foot { display: flex; align-items: center; gap: 8px; padding: 10px 12px 12px; flex: none; }
  .ed-foot .sp { flex: 1; }
  .ed-foot .cnt { font-size: 12px; color: #8d8d9c; }
  .btn { border: 0; padding: 8px 14px; border-radius: 9px; background: rgba(255,255,255,.08); }
  .btn:hover { background: rgba(255,255,255,.14); }
  .btn.primary { background: #8b6cff; color: #fff; font-weight: 600; }
  .btn.primary:hover { background: #9d82ff; }
  .btn.danger { background: transparent; color: #ff7b9c; padding-left: 4px; padding-right: 4px; }

  .panel { position: fixed; top: 14px; right: 14px; bottom: 76px; width: 350px; pointer-events: auto; display: flex; flex-direction: column; background: rgba(22,22,28,.97); backdrop-filter: blur(14px); border: 1px solid rgba(255,255,255,.1); border-radius: 14px; box-shadow: 0 18px 60px rgba(0,0,0,.55); overflow: hidden; }
  .p-head { display: flex; align-items: center; gap: 8px; padding: 12px 12px 10px 14px; border-bottom: 1px solid rgba(255,255,255,.07); }
  .p-head h3 { margin: 0; flex: 1; font-size: 14px; font-weight: 600; }
  .p-list { flex: 1; overflow-y: auto; overscroll-behavior: contain; padding: 6px; }
  .item { display: flex; gap: 10px; padding: 10px 8px; border-radius: 10px; cursor: pointer; }
  .item:hover { background: rgba(255,255,255,.05); }
  .item .num { flex: none; width: 22px; height: 22px; border-radius: 11px; background: #8b6cff; color: #fff; font-size: 11px; font-weight: 700; display: grid; place-items: center; }
  .item .body { flex: 1; min-width: 0; }
  .item .t { font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .item .t small { font-weight: 500; color: #8d8d9c; }
  .item .tags { display: flex; flex-wrap: wrap; gap: 4px; margin-top: 5px; }
  .item .tag { font-size: 11px; padding: 2px 7px; border-radius: 6px; background: rgba(139,108,255,.18); color: #cfc3ff; }
  .item .note { margin-top: 5px; font-size: 12px; color: #b9b9c6; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
  .item .warn { margin-top: 4px; font-size: 11px; color: #ffb02e; }
  .item .x { opacity: 0; }
  .item:hover .x { opacity: 1; }
  .p-empty { padding: 30px 18px; text-align: center; color: #8d8d9c; }
  .p-foot { border-top: 1px solid rgba(255,255,255,.07); padding: 10px 12px; display: flex; flex-direction: column; gap: 8px; font-size: 12px; color: #8d8d9c; }
  .p-foot .row { display: flex; gap: 6px; align-items: center; }
  .gh { display: flex; flex-direction: column; gap: 6px; padding-bottom: 8px; border-bottom: 1px solid rgba(255,255,255,.07); }
  .gh b { color: #ececf1; }
  .gh .lnk { border: 0; background: none; color: #b7a6ff; padding: 0; font-size: 12px; text-decoration: underline; }
  .gh .btn { align-self: flex-start; padding: 6px 12px; font-size: 12px; }
  .gh-code { background: rgba(139,108,255,.12); border-radius: 9px; padding: 8px 10px; color: #cfc3ff; }
  .gh-code b { font: 700 16px ui-monospace, monospace; letter-spacing: .06em; color: #fff; }
  .p-foot input { flex: 1; padding: 6px 8px; border-radius: 7px; border: 1px solid rgba(255,255,255,.1); background: rgba(255,255,255,.04); color: inherit; font: 12px ui-monospace, monospace; outline: none; }

  .toast { position: fixed; left: 50%; bottom: 72px; transform: translateX(-50%); pointer-events: auto; display: flex; align-items: center; gap: 10px; max-width: min(640px, calc(100vw - 32px)); background: #ececf1; color: #16161c; padding: 9px 10px 9px 14px; border-radius: 11px; box-shadow: 0 10px 40px rgba(0,0,0,.4); font-weight: 500; }
  .toast.err { background: #ff6b8b; color: #fff; }
  .toast .tb { border: 0; background: rgba(0,0,0,.08); padding: 5px 10px; border-radius: 7px; font-weight: 600; white-space: nowrap; }
  .toast .tb:hover { background: rgba(0,0,0,.15); }
  .toast pre { margin: 4px 0 0; font: 11px ui-monospace, monospace; white-space: pre-wrap; max-height: 120px; overflow: auto; }
  .spin { width: 14px; height: 14px; border: 2px solid rgba(0,0,0,.2); border-top-color: #16161c; border-radius: 50%; animation: sp .8s linear infinite; flex: none; }
  @keyframes sp { to { transform: rotate(360deg); } }
  .mover { position: fixed; pointer-events: auto; border: 2px solid #ff4d8d; border-radius: 4px; background: rgba(255,77,141,.06); cursor: move; touch-action: none; }
  .mover i { position: absolute; width: 11px; height: 11px; background: #fff; border: 2px solid #ff4d8d; border-radius: 3px; }
  .mover i[data-h=nw] { left: -7px; top: -7px; cursor: nwse-resize; }
  .mover i[data-h=n] { left: calc(50% - 6px); top: -7px; cursor: ns-resize; }
  .mover i[data-h=ne] { right: -7px; top: -7px; cursor: nesw-resize; }
  .mover i[data-h=e] { right: -7px; top: calc(50% - 6px); cursor: ew-resize; }
  .mover i[data-h=se] { right: -7px; bottom: -7px; cursor: nwse-resize; }
  .mover i[data-h=s] { left: calc(50% - 6px); bottom: -7px; cursor: ns-resize; }
  .mover i[data-h=sw] { left: -7px; bottom: -7px; cursor: nesw-resize; }
  .mover i[data-h=w] { left: -7px; top: calc(50% - 6px); cursor: ew-resize; }
  .from { position: fixed; border: 2px dashed rgba(90,90,110,.9); border-radius: 4px; background: repeating-linear-gradient(45deg, rgba(120,120,140,.10) 0 6px, transparent 6px 12px); }
  .drop { position: fixed; background: #ff4d8d; border-radius: 2px; box-shadow: 0 0 0 1px #fff; }
  .drop.inside { background: rgba(255,77,141,.07); border: 2px dashed #ff4d8d; box-shadow: none; border-radius: 6px; }
  .target { position: fixed; border: 2px dashed #ff4d8d; border-radius: 6px; background: rgba(255,77,141,.05); }
  .mv-bar { position: fixed; top: 14px; left: 50%; transform: translateX(-50%); pointer-events: auto; display: flex; align-items: center; gap: 8px; max-width: calc(100vw - 24px); padding: 6px 6px 6px 12px; background: rgba(22,22,28,.95); border: 1px solid rgba(255,255,255,.1); border-radius: 12px; box-shadow: 0 10px 40px rgba(0,0,0,.45); white-space: nowrap; }
  .mv-bar .mv-read { font-weight: 600; color: #ff9cbc; overflow: hidden; text-overflow: ellipsis; }
  .mv-bar .mv-help { color: #9d9daf; font-size: 12px; overflow: hidden; text-overflow: ellipsis; }
  .mv-bar .btn { padding: 6px 11px; }
  .mv-row { margin: 0 12px 8px; padding: 6px 8px 6px 10px; border-radius: 9px; background: rgba(255,77,141,.12); color: #ffc2d4; display: flex; gap: 8px; align-items: center; font-size: 12px; flex: none; }
  .mv-row span { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .lnk { border: 0; background: none; color: #b7a6ff; padding: 0; font-size: 12px; text-decoration: underline; }
  .item .tag.mv { background: rgba(255,77,141,.18); color: #ffc2d4; }
  [hidden] { display: none !important; }
  `;

  const host = document.createElement('uipick-root');
  host.setAttribute('style', 'all:initial;position:fixed;inset:0;pointer-events:none;z-index:2147483647;');
  const root = host.attachShadow({ mode: 'open' });
  root.innerHTML = `<style>${CSS_TEXT}</style>
  <div class="layer">
    <div class="sels"></div>
    <div class="from" hidden></div>
    <div class="target" hidden></div>
    <div class="drop" hidden></div>
    <div class="mover" hidden><i data-h="nw"></i><i data-h="n"></i><i data-h="ne"></i><i data-h="e"></i><i data-h="se"></i><i data-h="s"></i><i data-h="sw"></i><i data-h="w"></i></div>
    <div class="mv-bar" hidden></div>
    <div class="hl" hidden><div class="hl-tag"></div></div>
    <div class="markers"></div>
    <div class="panel" hidden></div>
    <div class="editor" hidden></div>
    <div class="hint" hidden>Hover and click · <kbd>↑</kbd><kbd>↓</kbd> parent/child · <kbd>Shift</kbd>+click — multiple · <kbd>Esc</kbd> — exit</div>
    <div class="toast" hidden></div>
    <div class="bar" hidden>
      <button class="b-pick" title="Pick mode (Ctrl+Shift+X)">◎ <span>Pick</span></button>
      <span class="sep"></span>
      <button class="b-list" title="List of edits">Edits <span class="count">0</span></button>
      <div class="send">
        <button class="primary b-send">Send ▾</button>
        <div class="menu" hidden>
          <button data-target="claude"><b>Claude Code</b><small>The bridge runs claude in the project folder</small></button>
          <button data-target="codex"><b>Codex</b><small>The bridge runs codex exec in the project folder</small></button>
          <button data-target="queue"><b>To an open session</b><small>Save to .ui-edits/ — the agent picks it up via MCP or the file</small></button>
          <button data-target="github" class="ext-only"><b>GitHub Issue</b><small>Issue labeled ui-pick → Claude in Actions opens a PR</small></button>
          <hr>
          <button data-target="copy"><b>Copy prompt</b><small>Paste into any chat/agent manually</small></button>
          <button data-target="download"><b>Download .md</b></button>
        </div>
      </div>
      <button class="b-close icon" title="Hide UI Pick">✕</button>
    </div>
  </div>`;
  const $ = (s) => root.querySelector(s);
  const ui = {
    hl: $('.hl'), hlTag: $('.hl-tag'), sels: $('.sels'), markers: $('.markers'), panel: $('.panel'),
    editor: $('.editor'), hint: $('.hint'), toast: $('.toast'), bar: $('.bar'), pick: $('.b-pick'),
    count: $('.count'), send: $('.b-send'), menu: $('.menu'),
    mover: $('.mover'), moveBar: $('.mv-bar'), from: $('.from'), drop: $('.drop'), target: $('.target'),
  };

  // keep keystrokes in our UI from reaching the page's hotkeys
  for (const t of ['keydown', 'keyup', 'keypress']) host.addEventListener(t, (e) => e.stopPropagation());

  function mount() { if (!host.isConnected) document.documentElement.appendChild(host); }

  // ───────────────────────── lifecycle ─────────────────────────
  async function activate() {
    if (active) return;
    active = true;
    mount();
    ui.bar.hidden = false;
    renderAll();
    loop();
  }

  function deactivate() {
    if (moving) finishMove(false);
    stopPicking();
    if (editing) closeEditor();
    active = false;
    panelOpen = false;
    menuOpen = false;
    ui.bar.hidden = true;
    ui.panel.hidden = true;
    ui.menu.hidden = true;
    ui.toast.hidden = true;
    ui.markers.innerHTML = '';
    ui.sels.innerHTML = '';
  }

  function startPicking() {
    activate();
    picking = true;
    ui.pick.classList.add('on');
    ui.hint.hidden = false;
  }

  function stopPicking() {
    picking = false;
    hoverBase = current = null;
    depthStack = [];
    multiSel.clear();
    ui.pick.classList.remove('on');
    ui.hint.hidden = true;
    ui.hl.hidden = true;
  }

  function togglePick() {
    if (!active) { startPicking(); return; }
    if (picking) stopPicking(); else startPicking();
  }

  let looping = false;
  function loop() {
    if (looping) return;
    looping = true;
    const tick = () => {
      if (!active) { looping = false; return; }
      mount();
      positionAll();
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  }

  // ───────────────────────── positioning ─────────────────────────
  function placeBox(node, r) {
    node.style.left = r.left - 2 + 'px';
    node.style.top = r.top - 2 + 'px';
    node.style.width = r.width + 4 + 'px';
    node.style.height = r.height + 4 + 'px';
  }

  function positionAll() {
    // hover
    if (picking && !editing && !moving && current && current.isConnected) {
      const r = current.getBoundingClientRect();
      placeBox(ui.hl, r);
      ui.hl.hidden = false;
      ui.hlTag.classList.toggle('below', r.top < 34);
    } else ui.hl.hidden = true;

    // shift-selected + currently edited
    const boxes = [];
    for (const el of multiSel) boxes.push(['sel', el]);
    if (editing) for (const el of editing.els) boxes.push(['sel edit', el]);
    while (ui.sels.children.length < boxes.length) ui.sels.appendChild(document.createElement('div'));
    while (ui.sels.children.length > boxes.length) ui.sels.lastChild.remove();
    boxes.forEach(([cls, el], i) => {
      const n = ui.sels.children[i];
      n.className = cls;
      if (el.isConnected) { placeBox(n, el.getBoundingClientRect()); n.hidden = false; } else n.hidden = true;
    });

    // markers
    for (const m of ui.markers.children) {
      const a = annotations.find((x) => x.id === m.dataset.id);
      const r = a && unionRect(resolve(a));
      if (!r || r.bottom < 0 || r.top > innerHeight) { m.hidden = true; continue; }
      m.hidden = false;
      m.style.left = Math.min(innerWidth - 14, r.right) + 'px';
      m.style.top = Math.max(14, r.top) + 'px';
    }

    // move / resize: live frame, original spot, drop indicator; target box while the editor is open
    if (moving) positionMover();
    const em = editing && editing.move && editing.els.length === 1 && editing.els[0].isConnected ? editing.move : null;
    if (em) {
      const r = editing.els[0].getBoundingClientRect();
      placeBox(ui.target, { left: r.left + em.dx, top: r.top + em.dy, width: em.to.w, height: em.to.h });
      ui.target.hidden = false;
    } else ui.target.hidden = true;

    ui.hint.hidden = !picking || !!editing || !!moving || menuOpen || !ui.toast.hidden;
    if (editing) placeEditor();
  }

  function placeEditor() {
    const r = unionRect(editing.els);
    const ed = ui.editor;
    const m = 12, w = ed.offsetWidth;
    const bottom = innerHeight - (ui.bar.hidden ? m : 76); // stay above the bottom bar
    const full = Math.min(600, bottom - m);
    let x, y, h = full;
    if (!r) { x = innerWidth - w - m; y = m; }
    else if (r.right + m + w <= innerWidth - m) { x = r.right + m; y = r.top; }      // right
    else if (r.left - m - w >= m) { x = r.left - m - w; y = r.top; }                  // left
    else {
      // no room on the sides — go below or above, shrinking height so the element stays visible
      const below = bottom - (r.bottom + m), above = r.top - 2 * m;
      x = Math.min(Math.max(m, r.left + r.width / 2 - w / 2), innerWidth - w - m);
      if (Math.max(below, above) >= 300) {
        h = Math.min(full, Math.max(below, above));
        y = below >= above ? r.bottom + m : r.top - m - h;
      } else {
        x = (r.left + r.right) / 2 > innerWidth / 2 ? m : innerWidth - w - m;       // to the far edge
        y = m;
      }
    }
    y = Math.min(Math.max(m, y), bottom - h);
    ed.style.height = h + 'px';
    ed.classList.toggle('compact', h < 470);
    ed.style.left = Math.max(m, x) + 'px';
    ed.style.top = Math.max(m, y) + 'px';
  }

  // ───────────────────────── hover / pick ─────────────────────────
  const isOurs = (e) => e.composedPath().includes(host);
  const deepTarget = (e) => { const p = e.composedPath(); return p[0] && p[0].nodeType === 1 ? p[0] : e.target; };

  function setCurrent(el) {
    current = el;
    if (!el) return;
    const kind = el === hoverBase ? kindOf(el) : pickKind(el);
    const label = labelOf(el);
    const r = el.getBoundingClientRect();
    const already = annotations.some((a) => a.page === pageKey() && resolve(a).includes(el));
    ui.hlTag.innerHTML = `${depthStack.length ? '↑'.repeat(depthStack.length) + ' ' : ''}${esc(KIND_LABEL[kind] || kind)}` +
      `${label ? ' · ' + esc(label.slice(0, 40)) : ''} <i>${Math.round(r.width)}×${Math.round(r.height)}${already ? ' · already marked' : ''}</i>`;
  }

  function onMove(e) {
    if (!picking || editing || moving) return;
    if (isOurs(e)) { ui.hl.hidden = true; return; }
    const el = findTarget(deepTarget(e));
    if (el === hoverBase) return;
    hoverBase = el;
    depthStack = [];
    setCurrent(el);
  }

  function blockEvent(e) {
    if (!active) return;
    if (isOurs(e)) return;
    if (moving) { e.preventDefault(); e.stopImmediatePropagation(); return; }
    if (e.type === 'pointerdown' && editing) commitEditor();
    if (!picking) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    if (e.type === 'click') handlePick(e);
  }

  function handlePick(e) {
    let el = current && current.contains(deepTarget(e)) ? current : findTarget(deepTarget(e));
    if (!el) { toast('Nothing to pick here. Hover a button, field or text, or press ↑ to take the container.', { ms: 2600 }); return; }
    if (e.shiftKey) {
      if (multiSel.has(el)) multiSel.delete(el); else multiSel.add(el);
      return;
    }
    const els = multiSel.size ? [...new Set([...multiSel, el])] : [el];
    multiSel.clear();
    const existing = els.length === 1 ? annotations.find((a) => a.page === pageKey() && resolve(a).length === 1 && resolve(a)[0] === el) : null;
    openEditor(els, existing);
  }

  function onKey(e) {
    const hot = (e.ctrlKey || e.metaKey) && e.shiftKey && !e.altKey &&
      (e.code === 'KeyX' || /^[x\u0447]$/i.test(e.key || "")); // \u0447 = X key on a Cyrillic layout
    if (hot) { e.preventDefault(); e.stopPropagation(); if (moving) finishMove(false); else togglePick(); return; }
    if (!active) return;
    if (moving) {
      const step = e.shiftKey ? 10 : 1;
      const nudge = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, -step], ArrowDown: [0, step] }[e.key];
      if (e.key === 'Escape') finishMove(false);
      else if (e.key === 'Enter') finishMove(true);
      else if (nudge) { moving.dx += nudge[0]; moving.dy += nudge[1]; applyMove(); }
      else return;
      e.preventDefault(); e.stopPropagation();
      return;
    }
    const ours = isOurs(e);
    if (editing) {
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closeEditor(); return; }
      if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); e.stopPropagation(); commitEditor(); return; }
      return;
    }
    if (ours) return;
    if (menuOpen && e.key === 'Escape') { toggleMenu(false); e.preventDefault(); return; }
    if (!picking) return;
    if (e.key === 'Escape') {
      e.preventDefault(); e.stopPropagation();
      if (multiSel.size) multiSel.clear(); else stopPicking();
    } else if (e.key === 'ArrowUp' && current) {
      e.preventDefault(); e.stopPropagation();
      const p = current.parentElement;
      if (p && p !== document.body && p !== document.documentElement) { depthStack.push(current); setCurrent(p); }
    } else if (e.key === 'ArrowDown' && depthStack.length) {
      e.preventDefault(); e.stopPropagation();
      setCurrent(depthStack.pop());
    } else if (e.key === 'Enter' && current) {
      e.preventDefault(); e.stopPropagation();
      const els = multiSel.size ? [...new Set([...multiSel, current])] : [current];
      multiSel.clear();
      openEditor(els, null);
    }
  }

  window.addEventListener('pointermove', onMove, { capture: true, passive: true });
  for (const t of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click', 'dblclick', 'auxclick', 'contextmenu'])
    window.addEventListener(t, blockEvent, true);
  window.addEventListener('keydown', onKey, true);
  HOST.onToggle(togglePick);

  // ───────────────────────── editor ─────────────────────────
  function editorKind() {
    if (editing.els.length > 1) return 'group';
    const el = editing.els[0];
    if (editing.ann) return editing.ann.targets[0].kind;
    return pickKind(el);
  }

  function openEditor(els, ann) {
    if (editing) closeEditor();
    menuOpen = false; ui.menu.hidden = true;
    editing = {
      els, ann,
      presets: new Set(ann ? ann.presets : []),
      note: ann ? ann.note : '',
      move: ann ? ann.move || null : null,
      tab: 'fit', q: '',
      startSig: ann ? sigOf(ann.presets, ann.note, ann.move) : sigOf([], '', null),
    };
    editing.kind = editorKind();
    renderEditor();
    ui.editor.hidden = false;
    placeEditor();
    const s = ui.editor.querySelector('.search');
    s && s.focus({ preventScroll: true });
  }

  const sigOf = (presets, note, move) => [...presets].join(',') + '|' + note + '|' + JSON.stringify(move || null);

  function closeEditor() {
    editing = null;
    ui.editor.hidden = true;
    ui.editor.innerHTML = '';
  }

  function editorTitle() {
    const els = editing.els;
    if (editing.ann) {
      const t = editing.ann.targets;
      return { kind: t.length > 1 ? 'group' : (KIND_LABEL[t[0].kind] || t[0].kind), name: t.length > 1 ? `${t.length} elements` : (t[0].label || '<' + t[0].tag + '>'), sub: t.map((x) => x.selector).join(' , ') };
    }
    if (els.length > 1) return { kind: 'group', name: `${els.length} elements: ` + els.map(labelOf).filter(Boolean).join(', '), sub: '' };
    const el = els[0];
    return { kind: KIND_LABEL[editing.kind] || editing.kind, name: labelOf(el) || '<' + el.tagName.toLowerCase() + '>', sub: cssPath(el) };
  }

  function presetsForView() {
    const q = editing.q.trim().toLowerCase();
    if (q) return PRESETS.filter((p) => (p.name + ' ' + p.desc + ' ' + p.id).toLowerCase().includes(q));
    if (editing.tab === 'fit') {
      const score = (p) => (p.for.includes(editing.kind) ? 2 : 0) + (p.star ? 1 : 0);
      return PRESETS.filter((p) => p.for.includes(editing.kind) || p.for.includes('any'))
        // presets made for this kind first, then generic ones; favorites first within each
        .sort((a, b) => score(b) - score(a));
    }
    if (editing.tab === 'star') return PRESETS.filter((p) => p.star);
    return PRESETS.filter((p) => p.cat === editing.tab);
  }

  function renderEditor() {
    const t = editorTitle();
    const fw = editing.els.length === 1 && !editing.ann ? probeFramework(editing.els[0]) : (editing.ann && editing.ann.targets[0].framework);
    const fwLine = fw && fw.framework ? `${fw.framework}${fw.components && fw.components.length ? ': ' + fw.components.slice(0, 3).join(' ‹ ') : ''}${fw.source ? ' · ' + fw.source.split('/').slice(-2).join('/') : ''}` : '';
    const tabs = [['fit', 'Suggested'], ['star', '★ Favorites'], ...CATS.map((c) => [c.id, c.name])];
    const selIn = (id) => {
      if (id === 'fit') return false;
      return [...editing.presets].some((pid) => { const p = PMAP[pid]; return p && (id === 'star' ? p.star : p.cat === id); });
    };
    ui.editor.innerHTML = `
      <div class="ed-head">
        <div class="ed-title">
          <span class="k">${esc(t.kind)}${editing.ann ? ' · #' + editing.ann.n : ''}</span>
          <div class="n" title="${esc(t.name)}">${esc(t.name)}</div>
          <div class="s" title="${esc(t.sub)}">${esc(fwLine || t.sub)}</div>
        </div>
        ${editing.els.length === 1 && editing.els[0] && editing.els[0].isConnected ? '<button class="icon" data-act="move" title="Move / resize on the page">✥</button>' : ''}
        ${editing.els.length === 1 && !editing.ann ? '<button class="icon" data-act="parent" title="Take the parent container">↑</button>' : ''}
        <button class="icon" data-act="close" title="Close (Esc)">✕</button>
      </div>
      ${editing.move ? `<div class="mv-row"><span title="${esc(moveSummary(editing.move))}">✥ ${esc(moveSummary(editing.move))}</span><button class="lnk" data-act="move">edit</button><button class="lnk" data-act="unmove">remove</button></div>` : ''}
      <input class="search" placeholder="Search patterns: animation, hold, skeleton…" value="${esc(editing.q)}">
      <div class="tabs">${tabs.map(([id, name]) => `<button class="tab ${editing.tab === id && !editing.q ? 'on' : ''}" data-tab="${id}">${esc(name)}${selIn(id) ? '<span class="dot"></span>' : ''}</button>`).join('')}</div>
      <div class="chips"></div>
      <div class="desc"></div>
      <textarea placeholder="What to change, in your own words (optional)…">${esc(editing.note)}</textarea>
      <div class="ed-foot">
        ${editing.ann ? '<button class="btn danger" data-act="delete">Delete</button>' : ''}
        <span class="cnt"></span>
        <span class="sp"></span>
        <span class="cnt"><kbd>Ctrl</kbd>+<kbd>Enter</kbd></span>
        <button class="btn primary" data-act="save">Save</button>
      </div>`;
    renderChips();
    const ed = ui.editor;
    ed.querySelector('.search').addEventListener('input', (e) => { editing.q = e.target.value; renderChips(); syncTabs(); });
    ed.querySelector('textarea').addEventListener('input', (e) => { editing.note = e.target.value; updateCount(); });
    ed.querySelector('.tabs').addEventListener('click', (e) => {
      const b = e.target.closest('[data-tab]'); if (!b) return;
      editing.tab = b.dataset.tab; editing.q = ''; ed.querySelector('.search').value = '';
      syncTabs(); renderChips();
    });
    ed.querySelector('.ed-head').addEventListener('click', onEditorAct);
    ed.querySelector('.ed-foot').addEventListener('click', onEditorAct);
    const mvRow = ed.querySelector('.mv-row');
    if (mvRow) mvRow.addEventListener('click', onEditorAct);
    updateCount();
  }

  function syncTabs() {
    for (const b of ui.editor.querySelectorAll('.tab')) {
      b.classList.toggle('on', !editing.q && b.dataset.tab === editing.tab);
    }
  }

  function setDesc(p) {
    const d = ui.editor.querySelector('.desc');
    if (!d) return;
    if (!p) {
      const sel = [...editing.presets].map((id) => PMAP[id]).filter(Boolean);
      d.innerHTML = sel.length
        ? `<b>Selected:</b> ${sel.map((x) => esc(x.name)).join(', ')}`
        : 'Pick one or more patterns — it is an intent for the AI, it decides whether it fits. Hover a preset to see its description.';
      return;
    }
    d.innerHTML = `<b>${esc(p.name)}</b> — ${esc(p.desc)}`;
  }

  function renderChips() {
    const box = ui.editor.querySelector('.chips');
    const list = presetsForView();
    box.innerHTML = list.length
      ? list.map((p) => `<button class="chip ${editing.presets.has(p.id) ? 'on' : ''}" data-id="${p.id}" title="${esc(p.desc)}">${p.star ? '<span class="st">★</span> ' : ''}${esc(p.name)}</button>`).join('')
      : '<div class="empty">Nothing found. Describe it in words in the field below.</div>';
    box.onclick = (e) => {
      const c = e.target.closest('.chip'); if (!c) return;
      const id = c.dataset.id;
      if (editing.presets.has(id)) editing.presets.delete(id); else editing.presets.add(id);
      c.classList.toggle('on', editing.presets.has(id));
      updateCount(); syncTabDots(); setDesc(PMAP[id]);
    };
    box.onmouseover = (e) => { const c = e.target.closest('.chip'); if (c) setDesc(PMAP[c.dataset.id]); };
    box.onmouseleave = () => setDesc(null);
    setDesc(null);
  }

  function syncTabDots() {
    for (const b of ui.editor.querySelectorAll('.tab')) {
      const id = b.dataset.tab;
      const has = id !== 'fit' && [...editing.presets].some((pid) => { const p = PMAP[pid]; return p && (id === 'star' ? p.star : p.cat === id); });
      const dot = b.querySelector('.dot');
      if (has && !dot) b.insertAdjacentHTML('beforeend', '<span class="dot"></span>');
      if (!has && dot) dot.remove();
    }
  }

  function updateCount() {
    const c = ui.editor.querySelector('.ed-foot .cnt');
    if (c) c.textContent = editing.presets.size ? `${editing.presets.size} selected` : '';
  }

  function onEditorAct(e) {
    const b = e.target.closest('[data-act]'); if (!b) return;
    const act = b.dataset.act;
    if (act === 'close') closeEditor();
    else if (act === 'save') commitEditor();
    else if (act === 'delete') { removeAnnotation(editing.ann.id); closeEditor(); }
    else if (act === 'move') startMove();
    else if (act === 'unmove') { editing.move = null; renderEditor(); }
    else if (act === 'parent') {
      const p = editing.els[0].parentElement;
      if (p && p !== document.body) {
        const keep = { presets: editing.presets, note: editing.note };
        openEditor([p], null);
        editing.presets = keep.presets; editing.note = keep.note;
        renderEditor();
      }
    }
  }

  async function commitEditor() {
    if (!editing) return;
    const ed = editing;
    const note = ed.note.trim();
    const presets = [...ed.presets];
    const move = ed.move || null;
    closeEditor();
    if (sigOf(presets, note, move) === ed.startSig) return; // nothing changed
    if (!presets.length && !note && !move) {
      if (ed.ann) removeAnnotation(ed.ann.id);
      return;
    }
    if (ed.ann) {
      const moveChanged = JSON.stringify(ed.ann.move || null) !== JSON.stringify(move);
      ed.ann.presets = presets;
      ed.ann.note = note;
      ed.ann.move = move;
      ed.ann.updatedAt = Date.now();
      renderAll();
      const els = resolve(ed.ann);
      if (moveChanged && els.length) ed.ann.shot = await captureEls(els, move) || ed.ann.shot;
      await persist();
      return;
    }
    const n = annotations.reduce((m, a) => Math.max(m, a.n), 0) + 1;
    const ann = {
      id: Math.random().toString(36).slice(2, 10),
      n,
      page: pageKey(),
      url: location.href,
      title: document.title,
      targets: ed.els.map(describe),
      presets,
      note,
      move,
      createdAt: Date.now(),
      shot: null,
    };
    refs.set(ann.id, ed.els);
    annotations.push(ann);
    renderAll();
    ann.shot = await captureEls(ed.els, move);
    await persist();
  }

  function removeAnnotation(id) {
    annotations = annotations.filter((a) => a.id !== id);
    refs.delete(id);
    persist();
    renderAll();
  }

  // ───────────────────────── screenshot ─────────────────────────
  // With a move, the element is shown in its new place for the shot: dashed box = where it was, solid = where it goes.
  async function captureEls(els, move) {
    if (HOST.kind !== 'extension') return null;
    const el = move && els.length === 1 ? els[0] : null;
    const saved = el ? el.getAttribute('style') : null;
    let res = null, toR = null, fromR = null;
    try {
      if (el) { applyPreview(el, saved, move.preview, move.from); await raf2(); }
      toR = unionRect(els);
      if (!toR) return null;
      if (el) fromR = { left: toR.left - move.dx, top: toR.top - move.dy, width: move.from.w, height: move.from.h };
      const all = fromR ? { top: Math.min(toR.top, fromR.top), bottom: Math.max(toR.bottom, fromR.top + fromR.height) } : toR;
      if (all.bottom < 0 || all.top > innerHeight) return null;
      for (let i = 0; i < 2 && !(res && res.ok); i++) {
        if (i) await sleep(600); // Chrome limits captureVisibleTab to ~2 calls per second
        host.style.visibility = 'hidden';
        await raf2();
        await sleep(50); // let the browser repaint without our layer before the capture
        res = await HOST.capture();
        host.style.visibility = '';
      }
    } finally {
      if (el) restoreStyle(el, saved);
    }
    if (!res || !res.ok) return null;
    const rect = fromR ? unionRect2(toR, fromR) : toR;
    try {
      const img = new Image();
      img.src = res.data;
      await img.decode();
      const k = img.naturalWidth / innerWidth;
      const pad = 28;
      const x = Math.max(0, rect.left - pad), y = Math.max(0, rect.top - pad);
      const w = Math.min(innerWidth, rect.right + pad) - x, h = Math.min(innerHeight, rect.bottom + pad) - y;
      const maxSide = 1400;
      const out = Math.min(1, maxSide / Math.max(w * k, h * k));
      const c = document.createElement('canvas');
      c.width = Math.round(w * k * out); c.height = Math.round(h * k * out);
      const ctx = c.getContext('2d');
      ctx.drawImage(img, x * k, y * k, w * k, h * k, 0, 0, c.width, c.height);
      const s = k * out;
      const box = (r) => ctx.strokeRect((r.left - x - 3) * s, (r.top - y - 3) * s, (r.width + 6) * s, (r.height + 6) * s);
      ctx.lineWidth = Math.max(2, 2 * s);
      if (fromR) {
        ctx.strokeStyle = '#6b6b80'; ctx.setLineDash([6 * s, 4 * s]); box(fromR);
        ctx.strokeStyle = '#ff2d7a'; ctx.setLineDash([]); box(toR);
      } else {
        ctx.strokeStyle = '#ff2d7a'; ctx.setLineDash([6 * s, 4 * s]); box(rect);
      }
      return c.toDataURL('image/png');
    } catch { return null; }
  }

  const unionRect2 = (a, b) => {
    const l = Math.min(a.left, b.left), t = Math.min(a.top, b.top);
    const r = Math.max(a.left + a.width, b.left + b.width), btm = Math.max(a.top + a.height, b.top + b.height);
    return { left: l, top: t, right: r, bottom: btm, width: r - l, height: btm - t };
  };

  // ───────────────────────── move / resize ─────────────────────────
  // The element is moved for real on the page (CSS translate + size) so you see the result;
  // its style attribute is restored afterwards. The agent gets the offsets plus where it landed in the DOM.
  let moving = null;

  const restoreStyle = (el, orig) => (orig === null ? el.removeAttribute('style') : el.setAttribute('style', orig));

  function applyPreview(el, orig, p, base) {
    restoreStyle(el, orig);
    const st = el.style;
    st.setProperty('transition', 'none', 'important');
    if (p.dx || p.dy) st.setProperty('translate', `${p.dx}px ${p.dy}px`, 'important');
    if (Math.abs(p.w - base.w) >= 1 || Math.abs(p.h - base.h) >= 1) {
      for (const [k, v] of [['box-sizing', 'border-box'], ['width', p.w + 'px'], ['height', p.h + 'px'], ['min-width', '0'],
        ['max-width', 'none'], ['min-height', '0'], ['max-height', 'none'], ['flex', '0 0 auto']]) st.setProperty(k, v, 'important');
    }
  }

  const shortName = (el) => `${KIND_LABEL[pickKind(el)] || el.tagName.toLowerCase()} "${(labelOf(el) || '<' + el.tagName.toLowerCase() + '>').slice(0, 40)}"`;
  const shiftText = (dx, dy) => [dx ? `${Math.abs(Math.round(dx))}px ${dx > 0 ? 'right' : 'left'}` : '', dy ? `${Math.abs(Math.round(dy))}px ${dy > 0 ? 'down' : 'up'}` : ''].filter(Boolean).join(', ');

  function moveSummary(m) {
    const parts = [];
    if (Math.abs(m.dx) + Math.abs(m.dy) >= 2) parts.push(shiftText(m.dx, m.dy));
    if (m.resized) parts.push(`${m.from.w}×${m.from.h} → ${m.to.w}×${m.to.h}`);
    if (m.drop) parts.push(`${m.drop.where} ${m.drop.label}`);
    return parts.join(' · ');
  }

  // Where in the layout the element would land: before/after a sibling-level element, or inside a container.
  function computeDrop(x, y) {
    const el = moving.el;
    const hit = document.elementsFromPoint(x, y).find((e) => e !== host && e !== el && !el.contains(e) &&
      e !== document.documentElement && e !== document.body);
    if (!hit) return null;
    let ref = findTarget(hit) || hit;
    if (el.contains(ref)) return null;
    const area = (r) => r.width * r.height;
    const er = moving.base;
    const rr = ref.getBoundingClientRect();
    if (ref.contains(el) || (ref.children.length && area(rr) > 4 * er.w * er.h)) {
      // a container: snap to its nearest child
      let best = null, bd = Infinity;
      for (const c of ref.children) {
        if (c === el || c === host) continue;
        const r = c.getBoundingClientRect();
        if (!r.width || !r.height) continue;
        const d = Math.hypot(Math.max(r.left - x, 0, x - r.right), Math.max(r.top - y, 0, y - r.bottom));
        if (d < bd) { bd = d; best = c; }
      }
      if (!best) return { ref, where: 'inside', axis: 'y' };
      ref = best;
    }
    const r = ref.getBoundingClientRect();
    const pr = ref.parentElement ? ref.parentElement.getBoundingClientRect() : r;
    const pcs = ref.parentElement ? getComputedStyle(ref.parentElement) : null;
    const disp = getComputedStyle(ref).display;
    const horizontal = (pcs && pcs.display.includes('flex') && !pcs.flexDirection.startsWith('column')) ||
      disp.startsWith('inline') || (pcs && pcs.display.includes('grid') && r.width < pr.width * 0.7);
    const where = horizontal ? (x < r.left + r.width / 2 ? 'before' : 'after') : (y < r.top + r.height / 2 ? 'before' : 'after');
    const sib = (n, dir) => { let s = n[dir]; while (s && s === host) s = s[dir]; return s; };
    if (ref === el || (where === 'before' && ref === sib(el, 'nextElementSibling')) || (where === 'after' && ref === sib(el, 'previousElementSibling'))) return null;
    return { ref, where, axis: horizontal ? 'x' : 'y' };
  }

  function startMove() {
    const el = editing.els[0];
    if (!el || !el.isConnected || editing.els.length !== 1) return;
    const ed = editing;
    closeEditor();
    const orig = el.getAttribute('style');
    const r = el.getBoundingClientRect();
    const p = ed.move ? ed.move.preview : null;
    moving = {
      el, ed, orig, drag: null, drop: null,
      base: { x: r.left + scrollX, y: r.top + scrollY, w: r.width, h: r.height },
      dx: p ? p.dx : 0, dy: p ? p.dy : 0, w: p ? p.w : r.width, h: p ? p.h : r.height,
    };
    if (ed.move && ed.move.drop) {
      try { const ref = document.querySelector(ed.move.drop.selector); if (ref) moving.drop = { ref, where: ed.move.drop.where, axis: ed.move.drop.axis }; } catch { /* stale selector */ }
    }
    ui.moveBar.innerHTML = `<span class="mv-read"></span><span class="mv-help">drag · handles resize (Shift keeps ratio) · arrows nudge</span>
      <button class="btn" data-mv="reset">Reset</button><button class="btn" data-mv="cancel">Cancel</button><button class="btn primary" data-mv="done">Done ⏎</button>`;
    ui.mover.hidden = ui.moveBar.hidden = ui.from.hidden = false;
    applyMove();
  }

  function applyMove() {
    const m = moving;
    applyPreview(m.el, m.orig, m, { w: m.base.w, h: m.base.h });
    const parts = [];
    if (Math.round(m.dx) || Math.round(m.dy)) parts.push(shiftText(m.dx, m.dy));
    if (Math.abs(m.w - m.base.w) >= 1 || Math.abs(m.h - m.base.h) >= 1) parts.push(`${Math.round(m.base.w)}×${Math.round(m.base.h)} → ${Math.round(m.w)}×${Math.round(m.h)}`);
    if (m.drop) parts.push(`${m.drop.where} ${shortName(m.drop.ref)}`);
    ui.moveBar.querySelector('.mv-read').textContent = parts.join(' · ') || 'Drag the element';
  }

  function positionMover() {
    const m = moving;
    if (!m.el.isConnected) { finishMove(false); return; }
    placeBox(ui.mover, m.el.getBoundingClientRect());
    placeBox(ui.from, { left: m.base.x - scrollX, top: m.base.y - scrollY, width: m.base.w, height: m.base.h });
    const d = m.drop;
    if (!d || !d.ref.isConnected) { ui.drop.hidden = true; return; }
    const r = d.ref.getBoundingClientRect();
    ui.drop.className = 'drop' + (d.where === 'inside' ? ' inside' : '');
    const st = ui.drop.style;
    if (d.where === 'inside') placeBox(ui.drop, r);
    else if (d.axis === 'x') Object.assign(st, { left: (d.where === 'before' ? r.left : r.right) - 2 + 'px', top: r.top + 'px', width: '4px', height: r.height + 'px' });
    else Object.assign(st, { left: r.left + 'px', top: (d.where === 'before' ? r.top : r.bottom) - 2 + 'px', width: r.width + 'px', height: '4px' });
    ui.drop.hidden = false;
  }

  function finishMove(keep) {
    const m = moving;
    if (!m) return;
    moving = null;
    ui.mover.hidden = ui.moveBar.hidden = ui.from.hidden = ui.drop.hidden = true;
    let move = m.ed.move;
    if (keep && m.el.isConnected) {
      applyPreview(m.el, m.orig, m, { w: m.base.w, h: m.base.h });
      const to = m.el.getBoundingClientRect();
      restoreStyle(m.el, m.orig);
      const from = m.el.getBoundingClientRect();
      const R = Math.round;
      const resized = Math.abs(to.width - from.width) >= 1 || Math.abs(to.height - from.height) >= 1;
      const dx = R(to.left - from.left), dy = R(to.top - from.top);
      move = Math.abs(dx) + Math.abs(dy) < 2 && !resized ? null : {
        dx, dy, resized,
        from: { x: R(from.left + scrollX), y: R(from.top + scrollY), w: R(from.width), h: R(from.height) },
        to: { x: R(to.left + scrollX), y: R(to.top + scrollY), w: R(to.width), h: R(to.height) },
        viewport: { w: innerWidth, h: innerHeight },
        preview: { dx: R(m.dx), dy: R(m.dy), w: R(m.w), h: R(m.h) },
        drop: m.drop && m.drop.ref.isConnected ? (() => {
          const parent = m.drop.where === 'inside' ? m.drop.ref : m.drop.ref.parentElement;
          return {
            where: m.drop.where, axis: m.drop.axis, label: shortName(m.drop.ref), selector: cssPath(m.drop.ref),
            sameParent: parent === m.el.parentElement, container: parent && parent !== document.body ? cssPath(parent) : 'body',
          };
        })() : null,
      };
    } else if (m.el.isConnected) restoreStyle(m.el, m.orig);
    const ed = m.ed;
    openEditor(ed.els, ed.ann);
    Object.assign(editing, { presets: ed.presets, note: ed.note, tab: ed.tab, q: ed.q, startSig: ed.startSig, move });
    renderEditor();
  }

  ui.mover.addEventListener('pointerdown', (e) => {
    if (!moving || e.button !== 0) return;
    e.preventDefault(); e.stopPropagation();
    ui.mover.setPointerCapture(e.pointerId);
    const m = moving;
    m.drag = { h: (e.target.dataset && e.target.dataset.h) || 'move', x: e.clientX, y: e.clientY, dx: m.dx, dy: m.dy, w: m.w, hh: m.h, ratio: m.w / m.h };
  });
  ui.mover.addEventListener('pointermove', (e) => {
    const m = moving;
    if (!m || !m.drag) return;
    const d = m.drag, mx = e.clientX - d.x, my = e.clientY - d.y;
    if (d.h === 'move') {
      m.dx = d.dx + mx; m.dy = d.dy + my;
      m.drop = computeDrop(e.clientX, e.clientY);
    } else {
      let w = d.w, h = d.hh, dx = d.dx, dy = d.dy;
      if (d.h.includes('e')) w = d.w + mx;
      if (d.h.includes('w')) w = d.w - mx;
      if (d.h.includes('s')) h = d.hh + my;
      if (d.h.includes('n')) h = d.hh - my;
      if (e.shiftKey && d.h.length === 2) h = w / d.ratio;
      w = Math.max(8, w); h = Math.max(8, h);
      if (d.h.includes('w')) dx = d.dx + (d.w - w);   // keep the opposite edge in place
      if (d.h.includes('n')) dy = d.dy + (d.hh - h);
      Object.assign(m, { w, h, dx, dy });
    }
    applyMove();
  });
  const endDrag = () => { if (moving) moving.drag = null; };
  ui.mover.addEventListener('pointerup', endDrag);
  ui.mover.addEventListener('pointercancel', endDrag);
  ui.moveBar.addEventListener('click', (e) => {
    const b = e.target.closest('[data-mv]'); if (!b || !moving) return;
    if (b.dataset.mv === 'done') finishMove(true);
    else if (b.dataset.mv === 'cancel') finishMove(false);
    else { Object.assign(moving, { dx: 0, dy: 0, w: moving.base.w, h: moving.base.h, drop: null }); applyMove(); }
  });

  // ───────────────────────── render: markers / bar / panel ─────────────────────────
  function renderAll() {
    ui.count.textContent = annotations.length;
    ui.send.disabled = !annotations.length;
    const here = annotations.filter((a) => a.page === pageKey());
    ui.markers.innerHTML = here.map((a) => `<button class="marker" data-id="${a.id}" title="Edit #${a.n} — open">${a.n}</button>`).join('');
    if (panelOpen) renderPanel();
  }

  ui.markers.addEventListener('click', (e) => {
    const m = e.target.closest('.marker'); if (!m) return;
    const a = annotations.find((x) => x.id === m.dataset.id);
    if (a) openEditor(resolve(a), a);
  });

  function renderPanel() {
    const list = [...annotations].sort((a, b) => a.n - b.n);
    const bridgeRow = HOST.kind === 'extension'
      ? `<div class="row">Bridge <input class="bridge-url" value="${esc(settings.bridgeUrl)}" spellcheck="false"></div>`
      : HOST.kind === 'script' ? `<div class="row">Bridge: ${esc(globalThis.__UIPICK_HOST.bridgeUrl)}</div>` : '';
    let ghBlock = '';
    if (HOST.kind === 'extension') {
      const g = ghInfo || {};
      const loginPart = g.loggedIn
        ? `<div class="row"><b>GitHub</b> · @${esc(g.login)} <span style="flex:1"></span><button class="lnk" data-act="gh-logout">sign out</button></div>`
        : ghLogin
          ? `<div class="row"><b>GitHub</b></div><div class="gh-code">Code: <b>${esc(ghLogin.userCode)}</b> <button class="lnk" data-act="gh-copy">copy</button><br>enter it at ${esc(ghLogin.uri)} — waiting for confirmation…</div>`
          : `<div class="row"><b>GitHub</b></div><div class="row">Client ID <input class="gh-client" placeholder="Ov23li…" value="${esc(g.clientId || '')}" spellcheck="false"></div>
             <button class="btn" data-act="gh-login">Sign in with GitHub</button>`;
      ghBlock = `<div class="gh">${loginPart}<div class="row">Repo <input class="gh-repo" placeholder="owner/repo for ${esc(location.host)}" value="${esc(g.repo || '')}" spellcheck="false"></div></div>`;
    }
    ui.panel.innerHTML = `
      <div class="p-head"><h3>Edits · ${list.length}</h3>
        ${list.length ? '<button class="btn" data-act="clear" style="padding:5px 10px;font-size:12px">Clear</button>' : ''}
        <button class="icon" data-act="close">✕</button></div>
      <div class="p-list">${list.length ? list.map((a) => {
        const t = a.targets[0];
        const name = a.targets.length > 1 ? `Group · ${a.targets.length} el.` : (t.label || '<' + t.tag + '>');
        const kind = a.targets.length > 1 ? 'group' : KIND_LABEL[t.kind];
        const other = a.page !== pageKey();
        const missing = !other && !resolve(a).length;
        return `<div class="item" data-id="${a.id}">
          <div class="num">${a.n}</div>
          <div class="body">
            <div class="t">${esc(name)} <small>${esc(kind)}</small></div>
            ${a.presets.length || a.move ? `<div class="tags">${a.move ? '<span class="tag mv">✥ Move / resize</span>' : ''}${a.presets.map((id) => `<span class="tag">${esc(PMAP[id] ? PMAP[id].name : id)}</span>`).join('')}</div>` : ''}
            ${a.note ? `<div class="note">${esc(a.note)}</div>` : ''}
            ${other ? `<div class="warn">on another page: ${esc(a.page.replace(location.origin, '') || '/')}</div>` : ''}
            ${missing ? '<div class="warn">element not found on the page right now</div>' : ''}
          </div>
          <button class="icon x" data-act="del" title="Delete">🗑</button>
        </div>`;
      }).join('') : '<div class="p-empty">Nothing yet.<br>Press <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>X</kbd> and click a button or field.</div>'}</div>
      <div class="p-foot">${ghBlock}${bridgeRow}<div>Presets: ${PRESETS.length} · hotkey <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>X</kbd></div></div>`;
  }

  ui.panel.addEventListener('click', (e) => {
    const act = e.target.closest('[data-act]');
    const item = e.target.closest('.item');
    if (act && act.dataset.act === 'close') { togglePanel(false); return; }
    if (act && act.dataset.act === 'clear') {
      if (confirmClear()) { annotations = []; refs.clear(); persist(); renderAll(); }
      return;
    }
    if (act && act.dataset.act === 'del' && item) { removeAnnotation(item.dataset.id); return; }
    if (act && act.dataset.act === 'gh-login') { ghStartLogin(); return; }
    if (act && act.dataset.act === 'gh-copy' && ghLogin) { copyText(ghLogin.userCode).then((ok) => ok && toast('Code copied', { ms: 1200 })); return; }
    if (act && act.dataset.act === 'gh-logout') { HOST.github('logout').then(refreshGh); return; }
    if (item) {
      const a = annotations.find((x) => x.id === item.dataset.id);
      if (!a) return;
      if (a.page !== pageKey()) { toast('This edit is on another page: ' + a.url, { ms: 3000 }); return; }
      const els = resolve(a);
      if (els[0]) els[0].scrollIntoView({ block: 'center', behavior: 'smooth' });
      setTimeout(() => openEditor(els.length ? els : [], a), els.length ? 350 : 0);
    }
  });
  ui.panel.addEventListener('mouseover', (e) => {
    const item = e.target.closest('.item');
    const a = item && annotations.find((x) => x.id === item.dataset.id);
    flash(a ? resolve(a) : []);
  });
  ui.panel.addEventListener('mouseleave', () => flash([]));
  ui.panel.addEventListener('change', async (e) => {
    if (e.target.classList.contains('gh-repo') || e.target.classList.contains('gh-client')) {
      const key = e.target.classList.contains('gh-repo') ? 'repo' : 'clientId';
      const r = await HOST.github('settings', { [key]: e.target.value });
      if (r.ok) { ghInfo = r.data; toast(key === 'repo' ? `Repository for ${location.host}: ${r.data.repo || '—'}` : 'Client ID saved', { ms: 1500 }); }
      return;
    }
    if (e.target.classList.contains('bridge-url')) {
      settings.bridgeUrl = e.target.value.trim().replace(/\/+$/, '') || DEFAULT_BRIDGE;
      HOST.set('uipick:settings', settings);
      toast('Bridge: ' + settings.bridgeUrl, { ms: 1500 });
    }
  });

  let confirmArmed = 0;
  function confirmClear() {
    if (Date.now() - confirmArmed < 2500) { confirmArmed = 0; return true; }
    confirmArmed = Date.now();
    toast('Press "Clear" again to delete all edits', { ms: 2500 });
    return false;
  }

  const flashNodes = [];
  function flash(els) {
    flashNodes.splice(0).forEach((n) => n.remove());
    for (const el of els) {
      if (!el.isConnected) continue;
      const n = document.createElement('div');
      n.className = 'ghost';
      placeBox(n, el.getBoundingClientRect());
      root.querySelector('.layer').insertBefore(n, ui.markers);
      flashNodes.push(n);
    }
  }

  function togglePanel(force) {
    panelOpen = force ?? !panelOpen;
    ui.panel.hidden = !panelOpen;
    if (panelOpen) { renderPanel(); refreshGh(); } else flash([]);
  }

  function toggleMenu(force) {
    menuOpen = force ?? !menuOpen;
    ui.menu.hidden = !menuOpen;
  }

  ui.bar.addEventListener('click', (e) => {
    if (e.target.closest('.b-pick')) togglePick();
    else if (e.target.closest('.b-list')) togglePanel();
    else if (e.target.closest('.b-close')) deactivate();
    else if (e.target.closest('.b-send')) { if (annotations.length) toggleMenu(); }
    else {
      const t = e.target.closest('[data-target]');
      if (t) { toggleMenu(false); send(t.dataset.target); }
    }
  });

  // ───────────────────────── toast ─────────────────────────
  let toastTimer = null;
  function toast(html, { ms = 4000, err = false, spin = false, actions = [], raw = false } = {}) {
    clearTimeout(toastTimer);
    mount();
    const t = ui.toast;
    t.className = 'toast' + (err ? ' err' : '');
    t.innerHTML = `${spin ? '<div class="spin"></div>' : ''}<div style="flex:1;min-width:0">${raw ? html : esc(html)}</div>` +
      actions.map((a, i) => `<button class="tb" data-i="${i}">${esc(a.label)}</button>`).join('') +
      '<button class="tb" data-i="x">✕</button>';
    t.hidden = false;
    t.onclick = (e) => {
      const b = e.target.closest('[data-i]'); if (!b) return;
      if (b.dataset.i !== 'x') actions[+b.dataset.i].run();
      t.hidden = true;
    };
    if (ms) toastTimer = setTimeout(() => { t.hidden = true; }, ms);
  }

  // ───────────────────────── prompt / send ─────────────────────────
  const INTRO = [
    'Below are UI edits I marked directly on the page in the browser. Each element has a selector, text, an HTML snippet and, where it could be detected, the component and source file.',
    '',
    'How to work:',
    '1. Find the element in the code (by component/file, text, classes, selector).',
    '2. The chosen patterns are my intent, not a strict spec. Judge whether a pattern fits this element and context. If it fits, implement it carefully, in the style of the existing code and design system. If it does not, skip it, explain why and suggest an alternative.',
    '3. If my comment contradicts a preset, the comment wins.',
    '4. Do not touch anything not mentioned. New dependencies only if there is no other way; first use what the project already has (CSS, existing animation libraries, components).',
    '5. Keep animations short (usually 100–350ms), transform/opacity only where possible, and always respect prefers-reduced-motion.',
    '6. For text elements: change the wording only if a copy preset or my comment asks for it. When you rewrite copy, keep the site\'s language and tone, and edit the translation files instead if the text comes from i18n.',
    '7. A "Move / resize" block is the layout I want. Get there with the layout itself (DOM order, flex/grid, gap, alignment, width rules), not with transform or absolute positioning, unless that really is the right tool. Pixel numbers are from my screen; keep the result responsive.',
    '',
    'At the end, give a short report for each number: done / not done (why) / which files changed.',
  ].join('\n');

  function buildMarkdown(list, withShots) {
    const L = [];
    L.push(`# UI edits (${list.length})`, '', INTRO, '');
    const pages = new Map();
    for (const a of [...list].sort((x, y) => x.n - y.n)) {
      if (!pages.has(a.page)) pages.set(a.page, []);
      pages.get(a.page).push(a);
    }
    for (const [, items] of pages) {
      L.push(`## Page: ${items[0].url}${items[0].title ? ` ("${items[0].title}")` : ''}`, '');
      for (const a of items) {
        const t0 = a.targets[0];
        const head = a.targets.length > 1 ? `Group of ${a.targets.length} elements` : `${cap(KIND_LABEL[t0.kind] || t0.kind)} "${t0.label || '<' + t0.tag + '>'}"`;
        L.push(`### ${a.n}. ${head}`);
        for (const t of a.targets) {
          const pre = a.targets.length > 1 ? '  ' : '';
          if (a.targets.length > 1) L.push(`- ${cap(KIND_LABEL[t.kind] || t.kind)} "${t.label || '<' + t.tag + '>'}"`);
          L.push(`${pre}- Selector: \`${t.selector}\``);
          if (t.framework) {
            const f = t.framework;
            L.push(`${pre}- ${f.framework}: ${(f.components || []).join(' ‹ ') || '—'}${f.source ? ` — \`${f.source}\`` : ''}`);
          }
          L.push(`${pre}- HTML: \`\` ${t.html} \`\``);
          if (t.text) L.push(`${pre}- Text: "${t.text}"`);
          L.push(`${pre}- Current: ${t.size}px, ${t.style}`);
          if (t.typography) L.push(`${pre}- Typography: ${t.typography}`);
        }
        if (withShots && a.shot) L.push(`- Screenshot: {{shot:${a.id}}}${a.move ? ' (dashed box: where it is now, solid box: where it should go)' : ''}`);
        if (a.move) {
          const m = a.move;
          L.push('', '**Move / resize:**');
          if (Math.abs(m.dx) + Math.abs(m.dy) >= 2) L.push(`- Position: ${shiftText(m.dx, m.dy)} (page coordinates: from x ${m.from.x}, y ${m.from.y} to x ${m.to.x}, y ${m.to.y}; viewport ${m.viewport.w}×${m.viewport.h})`);
          if (m.resized) {
            const pct = (a1, b1) => (a1 === b1 ? '' : `${b1 > a1 ? '+' : ''}${Math.round((b1 - a1) / a1 * 100)}%`);
            const dw = pct(m.from.w, m.to.w), dh = pct(m.from.h, m.to.h);
            L.push(`- Size: ${m.from.w}×${m.from.h} → ${m.to.w}×${m.to.h}${dw || dh ? ` (${[dw && 'width ' + dw, dh && 'height ' + dh].filter(Boolean).join(', ')})` : ''}`);
          }
          if (m.drop) L.push(`- New place in the layout: ${m.drop.where} ${m.drop.label} (\`${m.drop.selector}\`)${m.drop.sameParent ? ', in the same container' : `, inside \`${m.drop.container}\``}`);
          else if (Math.abs(m.dx) + Math.abs(m.dy) >= 2) L.push('- New place in the layout: same position in the DOM, so this is a shift (spacing / alignment), not a reorder.');
        }
        if (a.presets.length) {
          L.push('', '**Apply:**');
          for (const id of a.presets) {
            const p = PMAP[id];
            L.push(p ? `- **${p.name}** — ${p.hint}` : `- ${id}`);
          }
        }
        if (a.note) L.push('', '**Author comment:**', ...a.note.split('\n').map((l) => '> ' + l));
        L.push('');
      }
    }
    return L.join('\n');
  }
  const cap = (s) => s ? s[0].toUpperCase() + s.slice(1) : s;

  async function copyText(text) {
    try { await navigator.clipboard.writeText(text); return true; } catch { /* fallback */ }
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.cssText = 'position:fixed;top:-1000px;opacity:0';
    root.appendChild(ta);
    ta.select();
    let ok = false;
    try { ok = document.execCommand('copy'); } catch { /* ignore */ }
    ta.remove();
    return ok;
  }

  const AGENT_NAME = { claude: 'Claude Code', codex: 'Codex', queue: 'queue' };
  const clearAction = { label: 'Clear edits', run: () => { annotations = []; refs.clear(); persist(); renderAll(); } };

  // ───────────────────────── GitHub ─────────────────────────
  let ghInfo = null;   // { loggedIn, login, repo, clientId }
  let ghLogin = null;  // { userCode, deviceCode, uri, interval, until }
  let ghTimer = null;

  async function refreshGh() {
    if (HOST.kind !== 'extension') return;
    const r = await HOST.github('status');
    if (r.ok) ghInfo = r.data;
    if (panelOpen) renderPanel();
  }

  async function ghStartLogin() {
    const r = await HOST.github('login-start');
    if (!r.ok) { toast('GitHub: ' + r.error, { err: true, ms: 6000 }); return; }
    const d = r.data;
    ghLogin = { ...d, until: Date.now() + d.expiresIn * 1000 };
    copyText(d.userCode);
    toast(`Code ${d.userCode} copied — paste it on the GitHub page that just opened`, { ms: 8000 });
    renderPanel();
    clearTimeout(ghTimer);
    const poll = async () => {
      if (!ghLogin) return;
      if (Date.now() > ghLogin.until) { ghLogin = null; renderPanel(); toast('The code expired, try again', { err: true }); return; }
      const p = await HOST.github('login-poll', { deviceCode: ghLogin.deviceCode });
      const st = p.ok ? p.data : { state: 'error', error: p.error };
      if (st.state === 'pending') {
        if (st.interval) ghLogin.interval = st.interval;
        ghTimer = setTimeout(poll, ghLogin.interval * 1000);
      } else if (st.state === 'ok') {
        ghLogin = null; await refreshGh(); toast(`Signed in to GitHub as @${st.login}`, { ms: 3000 });
      } else {
        ghLogin = null; renderPanel(); toast('GitHub: ' + st.error, { err: true, ms: 6000 });
      }
    };
    ghTimer = setTimeout(poll, d.interval * 1000);
  }

  async function sendGithub() {
    await refreshGh();
    if (!ghInfo || !ghInfo.loggedIn || !ghInfo.repo) {
      togglePanel(true);
      toast(!ghInfo || !ghInfo.loggedIn ? 'Sign in with GitHub first — at the bottom of the panel' : `Set the repository for ${location.host} at the bottom of the panel`, { ms: 5000 });
      return;
    }
    toast(`Creating an issue in ${ghInfo.repo}…`, { spin: true, ms: 0 });
    const pages = [...new Set(annotations.map((a) => new URL(a.url).pathname))];
    const r = await HOST.github('issue', {
      title: `UI Pick: ${annotations.length} ${annotations.length === 1 ? 'edit' : 'edits'} — ${location.host}${pages.length === 1 ? pages[0] : ''}`,
      markdown: buildMarkdown(annotations, true),
      shots: annotations.filter((a) => a.shot).map((a) => ({ id: a.id, n: a.n, data: a.shot })),
    });
    if (!r.ok) { toast('GitHub: ' + r.error, { err: true, ms: 0 }); return; }
    toast(`Issue #${r.data.number} created in ${r.data.repo}. Claude in Actions will pick it up and open a PR.`, {
      ms: 0, actions: [{ label: 'Open', run: () => window.open(r.data.url, '_blank', 'noopener') }, clearAction],
    });
  }

  async function send(target) {
    if (!annotations.length) return;
    if (editing) await commitEditor();
    if (target === 'copy') {
      const ok = await copyText(buildMarkdown(annotations, false));
      toast(ok ? `Prompt copied (${annotations.length} edits). Paste it into Claude/Codex.` : 'Could not copy', { err: !ok, actions: ok ? [clearAction] : [], ms: 6000 });
      return;
    }
    if (target === 'github') { await sendGithub(); return; }
    if (target === 'download') {
      const blob = new Blob([buildMarkdown(annotations, false)], { type: 'text/markdown' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = `ui-edits-${new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-')}.md`;
      root.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(a.href), 5000);
      return;
    }
    toast('Sending to the bridge…', { spin: true, ms: 0 });
    const body = {
      agent: target,
      origin: location.origin,
      markdown: buildMarkdown(annotations, true),
      shots: annotations.filter((a) => a.shot).map((a) => ({ id: a.id, n: a.n, data: a.shot })),
      annotations: annotations.map(({ shot, ...rest }) => rest),
    };
    const res = await HOST.bridge('/edits', 'POST', body);
    if (!res || !res.ok) {
      toast(`The bridge is not responding (${res && res.error ? res.error : 'no connection'}). Run in the project folder: ui-pick`, {
        err: true, ms: 0,
        actions: [{ label: 'Copy prompt', run: () => send('copy') }],
      });
      return;
    }
    const d = res.data;
    if (d.state === 'queued-for-session' || target === 'queue') {
      toast(`Saved: ${d.file}. Tell the agent "pick up the UI edits" (MCP get_ui_edits) or "read ${d.file}".`, { ms: 0, actions: [clearAction] });
      return;
    }
    pollStatus(d.id, AGENT_NAME[target] || target);
  }

  function pollStatus(id, name) {
    clearInterval(pollTimer);
    const t0 = Date.now();
    const render = (s) => {
      const sec = Math.round((Date.now() - t0) / 1000);
      if (s.state === 'waiting') toast(`${name}: queued behind the previous task…`, { spin: true, ms: 0 });
      else toast(`${name} is working… ${sec}s`, { spin: true, ms: 0, raw: false });
    };
    render({ state: 'running' });
    pollTimer = setInterval(async () => {
      const r = await HOST.bridge('/status?id=' + encodeURIComponent(id), 'GET');
      if (!r || !r.ok) return;
      const s = r.data;
      if (s.state === 'done') {
        clearInterval(pollTimer);
        toast(`<b>${esc(name)} finished ✓</b>${s.summary ? `<pre>${esc(s.summary)}</pre>` : ''}`, { raw: true, ms: 0, actions: [clearAction, { label: 'Reload', run: () => location.reload() }] });
      } else if (s.state === 'error') {
        clearInterval(pollTimer);
        toast(`<b>${esc(name)}: error</b><pre>${esc(s.error || s.summary || '')}</pre>`, { raw: true, err: true, ms: 0 });
      } else render(s);
    }, 2000);
  }

  // ───────────────────────── persistence ─────────────────────────
  const DEFAULT_BRIDGE = 'http://127.0.0.1:7777';
  let settings = { bridgeUrl: DEFAULT_BRIDGE };
  let saveTimer = null;
  function persist() {
    clearTimeout(saveTimer);
    return new Promise((res) => {
      saveTimer = setTimeout(async () => { await HOST.set(STORE_KEY, annotations); res(); }, 50);
    });
  }

  (async () => {
    try {
      annotations = (await HOST.get(STORE_KEY)) || [];
      settings = { ...settings, ...((await HOST.get('uipick:settings')) || {}) };
    } catch { /* ignore */ }
    // if the page already has edits, show the bar and markers right away
    if (HOST.kind !== 'extension') root.querySelectorAll('.ext-only').forEach((n) => { n.hidden = true; });
    if (annotations.some((a) => a.page === pageKey())) activate();
  })();

  // SPA navigation: redraw markers when the URL changes
  let lastPage = pageKey();
  setInterval(() => {
    if (pageKey() !== lastPage) { lastPage = pageKey(); refs.clear(); if (active) renderAll(); }
  }, 500);

  globalThis.__uipick = { toggle: togglePick, buildMarkdown: () => buildMarkdown(annotations, false), get annotations() { return annotations; } };
})();
