// UI Pick — background: hotkey, screenshots, GitHub and requests to the local bridge
// (made from here so the page's CORS/mixed-content rules don't get in the way).
const DEFAULT_BRIDGE = 'http://127.0.0.1:7777';

async function bridgeUrl() {
  const { 'uipick:settings': s } = await chrome.storage.local.get('uipick:settings');
  return ((s && s.bridgeUrl) || DEFAULT_BRIDGE).replace(/\/+$/, '');
}

async function toggle(tab) {
  if (!tab || !tab.id) return;
  try {
    await chrome.tabs.sendMessage(tab.id, { type: 'toggle' });
  } catch {
    // the tab was opened before the extension was installed — inject the scripts manually
    try {
      await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['main-world.js'], world: 'MAIN' });
      await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['presets.js', 'content.js'] });
      await chrome.tabs.sendMessage(tab.id, { type: 'toggle' });
    } catch (e) {
      console.warn('[ui-pick] cannot inject into this tab:', e);
    }
  }
}

chrome.commands.onCommand.addListener(async (cmd) => {
  if (cmd !== 'toggle-pick') return;
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  toggle(tab);
});

// Firefox (MV3) does not grant site access on install — ask for it on icon click
// (the request must happen right inside the user gesture, so no await before it).
const ALL_SITES = { origins: ['<all_urls>'] };
chrome.action.onClicked.addListener((tab) => {
  chrome.permissions.request(ALL_SITES).catch(() => false).then(() => toggle(tab));
});

chrome.runtime.onInstalled.addListener(async () => {
  const ok = await chrome.permissions.contains(ALL_SITES).catch(() => true);
  if (!ok) chrome.tabs.create({ url: chrome.runtime.getURL('welcome.html') });
});

// ───────────────────────── GitHub ─────────────────────────
// Sign-in via the OAuth device flow (needs the Client ID of your own GitHub OAuth App with Device Flow enabled).
// The token lives only here, in the background; pages never see it.
const GH_KEY = 'uipick:github';
const ASSETS_BRANCH = 'ui-pick-assets';
const LABEL = 'ui-pick';

async function ghState() {
  const { [GH_KEY]: s } = await chrome.storage.local.get(GH_KEY);
  // api/web can be overridden (GitHub Enterprise or tests)
  return { clientId: '', token: '', login: '', repos: {}, api: 'https://api.github.com', web: 'https://github.com', ...(s || {}) };
}
async function ghSave(patch) {
  const s = { ...(await ghState()), ...patch };
  await chrome.storage.local.set({ [GH_KEY]: s });
  return s;
}
const ghPublic = (s, origin) => ({ clientId: s.clientId, login: s.login, loggedIn: !!s.token, repo: (origin && s.repos[origin]) || '' });

async function ghPost(url, body) {
  const r = await fetch(url, { method: 'POST', headers: { accept: 'application/json', 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(data.error_description || data.message || `HTTP ${r.status}`);
  return data;
}

async function gh(s, method, path, body) {
  const r = await fetch(s.api + path, {
    method,
    headers: {
      accept: 'application/vnd.github+json',
      authorization: `Bearer ${s.token}`,
      'x-github-api-version': '2022-11-28',
      ...(body ? { 'content-type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = r.status === 204 ? {} : await r.json().catch(() => ({}));
  if (!r.ok) {
    const err = new Error(`GitHub ${method} ${path}: ${data.message || r.status}`);
    err.status = r.status;
    if (r.status === 401) await ghSave({ token: '', login: '' });
    throw err;
  }
  return data;
}

async function ghLoginStart() {
  const s = await ghState();
  if (!s.clientId) throw new Error('Set the Client ID of your GitHub OAuth App');
  const d = await ghPost(`${s.web}/login/device/code`, { client_id: s.clientId, scope: 'repo' });
  chrome.tabs.create({ url: d.verification_uri });
  return { userCode: d.user_code, deviceCode: d.device_code, interval: d.interval || 5, expiresIn: d.expires_in, uri: d.verification_uri };
}

async function ghLoginPoll(deviceCode) {
  const s = await ghState();
  const d = await ghPost(`${s.web}/login/oauth/access_token`, {
    client_id: s.clientId, device_code: deviceCode, grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
  });
  if (d.error === 'authorization_pending') return { state: 'pending' };
  if (d.error === 'slow_down') return { state: 'pending', interval: d.interval };
  if (d.error) return { state: 'error', error: d.error_description || d.error };
  const me = await gh({ ...s, token: d.access_token }, 'GET', '/user');
  await ghSave({ token: d.access_token, login: me.login });
  return { state: 'ok', login: me.login };
}

// Screenshots go in one commit to a branch with no shared history with the code (orphan):
// it has no .github/workflows, so CI does not run on it.
async function ghUploadShots(s, repo, batch, shots) {
  if (!shots.length) return {};
  const tree = [];
  const paths = {};
  for (const sh of shots) {
    const m = /^data:image\/(png|jpeg);base64,(.+)$/.exec(sh.data || '');
    if (!m) continue;
    const blob = await gh(s, 'POST', `/repos/${repo}/git/blobs`, { content: m[2], encoding: 'base64' });
    const path = `.ui-pick/${batch}/${sh.n}.${m[1] === 'jpeg' ? 'jpg' : 'png'}`;
    tree.push({ path, mode: '100644', type: 'blob', sha: blob.sha });
    paths[sh.id] = path;
  }
  let parent = null;
  let baseTree;
  try {
    const ref = await gh(s, 'GET', `/repos/${repo}/git/ref/heads/${ASSETS_BRANCH}`);
    parent = ref.object.sha;
    baseTree = (await gh(s, 'GET', `/repos/${repo}/git/commits/${parent}`)).tree.sha;
  } catch (e) { if (e.status !== 404) throw e; }
  const t = await gh(s, 'POST', `/repos/${repo}/git/trees`, baseTree ? { tree, base_tree: baseTree } : { tree });
  const c = await gh(s, 'POST', `/repos/${repo}/git/commits`, { message: `ui-pick: screenshots ${batch}`, tree: t.sha, parents: parent ? [parent] : [] });
  if (parent) await gh(s, 'PATCH', `/repos/${repo}/git/refs/heads/${ASSETS_BRANCH}`, { sha: c.sha });
  else await gh(s, 'POST', `/repos/${repo}/git/refs`, { ref: `refs/heads/${ASSETS_BRANCH}`, sha: c.sha });
  return paths;
}

async function ghCreateIssue({ origin, title, markdown, shots }) {
  const s = await ghState();
  if (!s.token) throw new Error('Sign in with GitHub first (Edits panel)');
  const repo = s.repos[origin];
  if (!repo) throw new Error('Set the repository for this site (Edits panel)');
  const batch = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
  const paths = await ghUploadShots(s, repo, batch, shots || []);
  let body = markdown;
  for (const [id, path] of Object.entries(paths)) {
    const url = `${s.web}/${repo}/blob/${ASSETS_BRANCH}/${path}?raw=true`;
    body = body.split(`{{shot:${id}}}`).join(`\`${path}\` on branch \`${ASSETS_BRANCH}\`\n\n  ![screenshot](${url})`);
  }
  body = body.replace(/^- Screenshot: \{\{shot:[^}]+\}\}\n?/gm, '');
  body += `\n---\n_Created by UI Pick. Screenshots: branch \`${ASSETS_BRANCH}\`, folder \`.ui-pick/${batch}/\` ` +
    `(read: \`git fetch origin ${ASSETS_BRANCH} && git show origin/${ASSETS_BRANCH}:<path> > /tmp/shot.png\`)._\n`;
  await gh(s, 'POST', `/repos/${repo}/labels`, { name: LABEL, color: '8b6cff', description: 'UI edits from UI Pick — Claude opens a PR' })
    .catch((e) => { if (e.status !== 422) throw e; });
  const issue = await gh(s, 'POST', `/repos/${repo}/issues`, { title, body, labels: [LABEL] });
  return { url: issue.html_url, number: issue.number, repo };
}

async function ghHandle(msg, sender) {
  const origin = sender.tab && sender.tab.url ? new URL(sender.tab.url).origin : '';
  switch (msg.op) {
    case 'status': return ghPublic(await ghState(), origin);
    case 'settings': {
      const s = await ghState();
      const patch = {};
      if (typeof msg.clientId === 'string') patch.clientId = msg.clientId.trim();
      if (typeof msg.repo === 'string') {
        const repo = msg.repo.trim().replace(/^https?:\/\/github\.com\//, '').replace(/\.git$|\/+$/g, '');
        patch.repos = { ...s.repos, [origin]: repo };
      }
      return ghPublic(await ghSave(patch), origin);
    }
    case 'login-start': return ghLoginStart();
    case 'login-poll': return ghLoginPoll(msg.deviceCode);
    case 'logout': return ghPublic(await ghSave({ token: '', login: '' }), origin);
    case 'issue': return ghCreateIssue({ ...msg, origin });
    default: throw new Error('unknown op ' + msg.op);
  }
}

chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  if (msg && msg.type === 'github') {
    ghHandle(msg, sender).then((data) => reply({ ok: true, data }), (e) => reply({ ok: false, error: String(e && e.message || e) }));
    return true;
  }
  if (msg && msg.type === 'capture') {
    chrome.tabs.captureVisibleTab(sender.tab.windowId, { format: 'png' })
      .then((data) => reply({ ok: true, data }))
      .catch((e) => reply({ ok: false, error: String(e && e.message || e) }));
    return true;
  }
  if (msg && msg.type === 'bridge') {
    (async () => {
      try {
        const base = await bridgeUrl();
        const r = await fetch(base + msg.path, {
          method: msg.method || 'GET',
          headers: { 'content-type': 'application/json' },
          body: msg.body ? JSON.stringify(msg.body) : undefined,
        });
        const data = await r.json().catch(() => ({}));
        reply(r.ok ? { ok: true, data } : { ok: false, error: data.error || `HTTP ${r.status}` });
      } catch (e) {
        reply({ ok: false, error: String(e && e.message || e) });
      }
    })();
    return true;
  }
  return false;
});
