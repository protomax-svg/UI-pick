# UI Pick

A browser extension for marking UI edits right on the page and handing them to an AI coding agent (Claude Code, Codex, or Claude in GitHub Actions), plus a small local bridge that runs the agent in your project.

Press <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>X</kbd>, click a button, field, dropdown, heading or paragraph, pick the UX patterns you want (Morphing Button, Hold to Confirm, Text Reveal, Clearer Microcopy…) or describe the change in your own words. UI Pick collects the edits with everything the agent needs to find the element in your code, and sends them off.

It is not a site builder. The patterns you pick are an *intent*. The agent decides whether a pattern fits the element and the codebase, implements it in the style of your project, or explains why it didn't.

## What it does

- **Pick interactive elements and text.** Buttons, links, inputs, selects, toggles, list items, and also headings, paragraphs, labels and captions. Clickable elements always win; text is picked when nothing clickable is under the cursor. Clicking a `<strong>` inside a paragraph takes the whole paragraph.
- **Move and resize on the page.** Drag an element to where it should be and pull its edges to the size you want. The agent gets the offsets, the new size and where the element lands in the layout ("before the Save button, same container"), plus a screenshot of the result.
- **64 presets in 6 categories:** Motion, Feedback, Simplify, Psychology (Laws of UX), States, Text. The *Suggested* tab shows the presets made for the kind of element you picked.
- **Context for the agent.** For each element: a stable CSS selector, an HTML snippet, size and current styles. For text, the text itself and its typography (font, line height, measured line length). The React, Vue, Svelte or Angular component and source file are included when the page exposes them (dev builds).
- **Screenshots** of each marked element, cropped with an outline.
- **Several ways to send:** a local agent, a GitHub issue that Claude turns into a pull request, or a prompt you copy anywhere.

## Install

```bash
git clone https://github.com/protomax-svg/UI-pick.git
```

The extension is in the `extension/` folder. The same `manifest.json` works in Chrome and Firefox.

**Chrome, Edge, Brave, Arc**

1. Open `chrome://extensions` and turn on **Developer mode**.
2. Click **Load unpacked** and choose the `extension/` folder.

**Firefox 128+**

1. Open `about:debugging#/runtime/this-firefox`.
2. Click **Load Temporary Add-on…** and choose `extension/manifest.json`.
3. On the welcome page, click **Allow access to sites** (Firefox does not grant site access on install). You can also click the toolbar icon on any page to grant it.

A temporary add-on is removed when Firefox restarts. To keep it installed, sign it through [addons.mozilla.org](https://addons.mozilla.org/developers/) (it can stay unlisted).

To change the hotkey: `chrome://extensions/shortcuts` in Chrome, or **about:addons → ⚙ → Manage Extension Shortcuts** in Firefox.

## Usage

| Key | Action |
| --- | --- |
| <kbd>Ctrl</kbd>/<kbd>⌘</kbd>+<kbd>Shift</kbd>+<kbd>X</kbd> | Toggle pick mode (also the toolbar icon) |
| Click | Open the editor for the element under the cursor |
| <kbd>↑</kbd> / <kbd>↓</kbd> | Go to the parent container / back to the child |
| <kbd>Shift</kbd>+click | Select several elements and edit them as one group |
| <kbd>Enter</kbd> | Open the editor for the highlighted element |
| <kbd>Ctrl</kbd>+<kbd>Enter</kbd> | Save the edit |
| <kbd>Esc</kbd> | Close the editor / leave pick mode |

### Move and resize

Open an element in the editor and press **✥**. The element moves on the page for real, so you see the result:

- Drag it anywhere. A pink line shows where it would land in the layout: before or after a neighbour, or inside a container.
- Drag the handles to resize. Hold <kbd>Shift</kbd> on a corner to keep the proportions.
- Arrow keys nudge by 1px, <kbd>Shift</kbd>+arrows by 10px.
- <kbd>Enter</kbd> or **Done** keeps the change, <kbd>Esc</kbd> or **Cancel** drops it, **Reset** starts over.

The page goes back to normal as soon as you finish: the edit only records the change. A dashed box in the editor shows the target spot. You can combine a move with presets and a comment in the same edit. The prompt asks the agent to get there with the layout itself (DOM order, flex/grid, spacing) rather than with `transform` or absolute positioning.

While picking, clicks don't reach the page, so you can mark a "Delete" button safely. Marked elements get numbered markers; click one to change the edit. The **Edits** panel lists everything on this site, including edits made on other pages.

Edits are stored per site in the extension's local storage until you send or clear them.

## Sending edits

Open **Send ▾** on the bottom bar:

| Target | What happens | Needs |
| --- | --- | --- |
| **Claude Code** | The bridge runs `claude -p` in your project folder and reports progress back to the page | Local bridge |
| **Codex** | The bridge runs `codex exec` in your project folder | Local bridge |
| **To an open session** | The bridge saves the edits to `.ui-edits/` in your project; tell your running agent to pick them up | Local bridge |
| **GitHub Issue** | Creates an issue labeled `ui-pick`; a workflow runs Claude, which opens a pull request | GitHub setup below |
| **Copy prompt** | Copies the full prompt as Markdown | Nothing |
| **Download .md** | Saves the prompt as a file | Nothing |

Without the bridge, use GitHub, Copy prompt or Download.

### Local bridge: Claude Code, Codex, open session

The bridge is a single Node.js file with no dependencies (Node 18+). Run it in the folder of the project you are editing:

```bash
cd ~/code/my-app
npx -y github:protomax-svg/UI-pick
```

Or from a clone: `node /path/to/UI-pick/bridge/bridge.js`. Options: `--project DIR` (default: the current folder) and `--port 7777`.

It listens on `http://127.0.0.1:7777` only (the address can be changed at the bottom of the **Edits** panel) and does this with each batch of edits:

1. Saves it to `.ui-edits/<date-time>/` in the project: `request.md` (the prompt), `shots/` (element screenshots), `annotations.json`. The newest prompt is also copied to `.ui-edits/latest.md`. The folder gets its own `.gitignore`, so it never ends up in your commits.
2. For **Claude Code** or **Codex**, starts the agent in the project folder, one batch at a time, and reports progress back to the page. Default commands:
   - `claude -p {prompt} --permission-mode acceptEdits`
   - `codex exec --full-auto {prompt}`

   Override them with `UIPICK_CLAUDE_CMD` and `UIPICK_CODEX_CMD`; `{prompt}` is replaced with the prompt. The agent's output goes to the terminal and to `agent.log` in the batch folder.
3. For **To an open session**, only saves the batch. Then tell your agent "read .ui-edits/latest.md", or connect the bridge as an MCP server so the agent can fetch the edits itself.

**MCP for an open Claude Code session.** `ui-pick mcp` runs the same HTTP server plus an MCP server on stdio with two tools: `get_ui_edits` (returns new edits with screenshots and marks them as taken) and `ui_edits_status`. To add it to Claude Code, run in the project folder:

```bash
claude mcp add ui-pick -- npx -y github:protomax-svg/UI-pick mcp
```

Then send edits with **To an open session** and tell Claude "pick up the UI edits". In MCP mode the bridge doesn't start agents itself: every batch waits for the session.

**Without the extension.** The bridge also serves the overlay as a plain script, handy for a quick try or a browser where the extension isn't installed. Add this to a page of your dev server:

```html
<script src="http://127.0.0.1:7777/overlay.js"></script>
```

`http://127.0.0.1:7777/demo` opens a demo page with the overlay already on it. GitHub sending is available only in the extension.

**Security.** The bridge accepts edits only from the extension and from local pages (`localhost`, `127.0.0.1`, `*.localhost`, `*.test`), so a website on the internet can't start an agent on your machine. It never listens on other network interfaces.

### GitHub: issue → Claude → pull request

**1. Create a GitHub OAuth App** (once, for yourself or your team)

1. GitHub → **Settings → Developer settings → OAuth Apps → New OAuth App**.
2. Any name and homepage; for the callback URL, any URL works (for example `https://github.com`), because device flow doesn't use it.
3. After creating it, check **Enable Device Flow** and save.
4. Copy the **Client ID**. No client secret is needed.

**2. Sign in from the extension**

1. Open the **Edits** panel and paste the Client ID into the GitHub block.
2. Click **Sign in with GitHub**. A GitHub tab opens and the code is copied to your clipboard; paste it and approve.
3. Enter the repository for the current site as `owner/repo`. The repository is remembered per site.

The extension asks for the `repo` scope, so it can create issues and upload screenshots. The token stays in the extension's background script; pages never see it.

**3. Add the workflow to your project repository**

Install the Claude GitHub App and add the secret. The simplest way is to run `/install-github-app` in Claude Code inside your project. Then copy [`github/ui-pick.yml`](github/ui-pick.yml) to your project as `.github/workflows/ui-pick.yml` and commit it to the default branch.

The workflow runs when the `ui-pick` label is added to an issue (the extension adds it). Claude reads the issue and the screenshots, makes the edits on a new branch and opens a pull request with a report for each edit. To run it again, remove the label and add it back.

Screenshots are committed to an orphan branch, `ui-pick-assets`, that shares no history with your code and has no workflows, so CI doesn't run on it. The issue shows them as images.

## What the agent receives

```markdown
# UI edits (2)

Below are UI edits I marked directly on the page in the browser. …
How to work: …

## Page: http://localhost:5173/settings ("Settings")

### 1. Button "Save"
- Selector: `[data-testid="save-profile"]`
- React: SaveButton ‹ ProfileForm — `src/settings/ProfileForm.tsx:42`
- HTML: `` <button class="btn primary" data-testid="save-profile">Save</button> ``
- Current: 107×41px, font 15px/600, color rgb(255, 255, 255), bg rgb(37, 99, 235), radius 8px
- Screenshot: …

**Move / resize:**
- Position: 118px right (page coordinates: from x 134, y 457 to x 252, y 457; viewport 1280×800)
- Size: 107×41 → 140×41 (width +31%)
- New place in the layout: after button "Cancel" (`.actions > button:nth-of-type(2)`), in the same container

**Apply:**
- **Stateful Button** — Button states: idle → loading (spinner, disabled, fixed width) → success ✓ / error …

**Author comment:**
> Show a spinner while saving

### 2. Text "Manage how we contact you…"
- Selector: `section.notifications > p`
- Text: "Manage how we contact you about new tasks and weekly reports."
- …
- Typography: family Inter, size 15px, line-height 22.5px, weight 400, …, text 418px wide, 4 lines (~47 chars per line)

**Apply:**
- **Readable Line Length** — Limit body text width to about 60–70ch …
```

## Adding your own presets

Presets live in [`extension/presets.js`](extension/presets.js). Add an object to `UIPICK_PRESETS`, and the overlay picks it up after the extension reloads:

```js
{ id: 'my-pattern', cat: 'motion', name: 'My Pattern', for: ['button', 'link'], star: true,
  desc: 'Short description for you, shown in the editor.',
  hint: 'Concrete instruction for the agent: what to do, timings, accessibility.' },
```

`for` decides where the preset is suggested: `button`, `link`, `input`, `select`, `toggle`, `list`, `group`, `heading`, `text` or `any`. `star` puts it in Favorites.

## Privacy

- UI Pick inspects page elements only in pick mode and for elements you have marked.
- Password field values are never captured.
- Screenshots are taken only of marked elements, when you save an edit.
- Edits stay in the extension's local storage until you send them where you choose. Nothing is sent anywhere else.
- The bridge writes only to `.ui-edits/` in your project and talks only to `127.0.0.1`; the agents it starts are your own `claude` / `codex` with your own settings.

## Files

| Path | Purpose |
| --- | --- |
| `extension/manifest.json` | Manifest V3, shared by Chrome and Firefox |
| `extension/content.js` | The overlay: picking, editor, panel, prompt builder |
| `extension/presets.js` | Pattern catalog |
| `extension/main-world.js` | Runs in the page's own JS world to read React/Vue/Svelte/Angular component info |
| `extension/background.js` | Hotkey, screenshots, requests to the bridge, GitHub sign-in and issues |
| `extension/welcome.html`, `welcome.js` | First-run page that asks for site access (Firefox) |
| `bridge/bridge.js` | Local bridge: HTTP server, agent runner, MCP server |
| `bridge/demo.html` | Demo page served at `/demo` |
| `github/ui-pick.yml` | GitHub Actions workflow: issue → Claude → pull request |
