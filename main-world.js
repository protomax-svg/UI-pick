// Runs in the page's own JS world: it can see React/Vue/Svelte/Angular internals
// that the isolated content script cannot. On the uipick:probe event it finds the element
// marked data-uipick-probe and writes the component name and source file to data-uipick-info.
(() => {
  if (window.__uipickMainWorld) return;
  window.__uipickMainWorld = true;

  const pickFrame = (stack) => {
    if (!stack) return null;
    const lines = String(stack).split('\n').slice(1);
    for (const l of lines) {
      const m = l.match(/\(?((?:https?|file|webpack[^:]*):\/\/[^\s)]+?):(\d+):(\d+)\)?\s*$/);
      if (!m) continue;
      const url = m[1];
      if (/node_modules|\/@vite\/|\/@react-refresh|react-dom|react\.development|jsx-dev-runtime|chunk-/.test(url)) continue;
      let file = url.replace(/^https?:\/\/[^/]+/, '').replace(/\?.*$/, '');
      return `${file}:${m[2]}`;
    }
    return null;
  };

  const react = (el) => {
    let node = el;
    for (let i = 0; node && i < 5; i++, node = node.parentElement) {
      const key = Object.keys(node).find((k) => k.startsWith('__reactFiber$') || k.startsWith('__reactInternalInstance$'));
      if (!key) continue;
      let f = node[key];
      const names = [];
      let source = null;
      while (f && names.length < 6) {
        const t = f.type;
        if (t && typeof t !== 'string') {
          const n = t.displayName || t.name || (t.render && (t.render.displayName || t.render.name));
          if (n && !names.includes(n) && !/^(Fragment|Suspense|Provider|Consumer)$/.test(n)) names.push(n);
        }
        if (!source && f._debugSource) source = `${f._debugSource.fileName}:${f._debugSource.lineNumber}`;
        if (!source && f._debugStack) source = pickFrame(f._debugStack.stack || f._debugStack);
        f = f.return;
      }
      return { framework: 'React', components: names, source };
    }
    return null;
  };

  const vue = (el) => {
    for (let node = el; node; node = node.parentElement) {
      let v = node.__vueParentComponent;
      if (v) {
        const names = [];
        let source = null;
        while (v && names.length < 6) {
          const t = v.type || {};
          const n = t.name || t.__name || (t.__file && t.__file.split('/').pop().replace(/\.vue$/, ''));
          if (n && !names.includes(n)) names.push(n);
          if (!source && t.__file) source = t.__file;
          v = v.parent;
        }
        return { framework: 'Vue', components: names, source };
      }
      if (node.__vue__) {
        const vm = node.__vue__;
        const o = vm.$options || {};
        return { framework: 'Vue 2', components: [o.name || o._componentTag].filter(Boolean), source: o.__file || null };
      }
    }
    return null;
  };

  const svelte = (el) => {
    for (let node = el; node; node = node.parentElement) {
      const m = node.__svelte_meta;
      if (m && m.loc) return { framework: 'Svelte', components: [], source: `${m.loc.file}:${m.loc.line}` };
    }
    return null;
  };

  const angular = (el) => {
    const ng = window.ng;
    if (!ng || !ng.getOwningComponent) return null;
    try {
      const c = ng.getOwningComponent(el);
      return c ? { framework: 'Angular', components: [c.constructor.name], source: null } : null;
    } catch { return null; }
  };

  document.addEventListener('uipick:probe', () => {
    const el = document.querySelector('[data-uipick-probe]');
    if (!el) return;
    let info = null;
    try { info = react(el) || vue(el) || svelte(el) || angular(el); } catch { /* ignore */ }
    el.setAttribute('data-uipick-info', JSON.stringify(info || {}));
  });
})();
