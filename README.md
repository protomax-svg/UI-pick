# UI Pick

A browser extension for marking UI edits right on the page and handing them to an AI coding agent (Claude Code, Codex, or Claude in GitHub Actions).

Press <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>X</kbd>, click a button, field, dropdown, heading or paragraph, pick the UX patterns you want (Morphing Button, Hold to Confirm, Text Reveal, Clearer Microcopy…) or describe the change in your own words. UI Pick collects the edits with everything the agent needs to find the element in your code, and sends them off.

It is not a site builder. The patterns you pick are an *intent*. The agent decides whether a pattern fits the element and the codebase, implements it in the style of your project, or explains why it didn't.

## What it does

- **Pick interactive elements and text.** Buttons, links, inputs, selects, toggles, list items, and also headings, paragraphs, labels and captions. Clickable elements always win; text is picked when nothing clickable is under the cursor. Clicking a `<strong>` inside a paragraph takes the whole paragraph.
- **64 presets in 6 categories:** Motion, Feedback, Simplify, Psychology (Laws of UX), States, Text. The *Suggested* tab shows the presets made for the kind of element you picked.
- **Context for the agent.** For each element: a stable CSS selector, an HTML snippet, size and current styles. For text, the text itself and its typography (font, line height, measured line length). The React, Vue, Svelte or Angular component and source file are included when the page exposes them (dev builds).
- **Screenshots** of each marked element, cropped with an outline.
- **Several ways to send:** a local agent, a GitHub issue that Claude turns into a pull request, or a prompt you copy anywhere.

## Install

The repository is the extension folder itself. The same `manifest.json` works in Chrome and Firefox.

```bash
git clone git@github.com:protomax-svg/UI-pick.git
```

**Chrome, Edge, Brave, Arc**

1. Open `chrome://extensions` and turn on **Developer mode**.
2. Click **Load unpacked** and choose the cloned folder.

**Firefox 128+**

1. Open `about:debugging#/runtime/this-firefox`.
2. Click **Load Temporary Add-on…** and choose `manifest.json` in the cloned folder.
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

The bridge is a small local HTTP server that listens on `http://127.0.0.1:7777` (configurable at the bottom of the **Edits** panel). It is not part of this repository yet. Without it, use GitHub, Copy prompt or Download.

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

Install the Claude GitHub App and add the secret. The simplest way is to run `/install-github-app` in Claude Code inside your project. Then commit this file as `.github/workflows/ui-pick.yml` on the default branch:

<details>
<summary>.github/workflows/ui-pick.yml</summary>

```yaml
# UI Pick → Claude Code → Pull Request
# Runs when the ui-pick label is added to an issue (the extension adds it).
# Add the label again by hand to make Claude take the issue again.
name: UI Pick

on:
  issues:
    types: [labeled]

concurrency:
  group: ui-pick-${{ github.event.issue.number }}
  cancel-in-progress: false

jobs:
  implement:
    if: github.event.label.name == 'ui-pick'
    runs-on: ubuntu-latest
    timeout-minutes: 30
    permissions:
      contents: write
      pull-requests: write
      issues: write
      id-token: write
    steps:
      - uses: actions/checkout@v6
        with:
          fetch-depth: 0

      # Element screenshots live on the separate ui-pick-assets branch; check it out next to the code
      - name: UI Pick screenshots
        run: |
          if git fetch --depth=1 origin ui-pick-assets; then
            git worktree add --detach "$RUNNER_TEMP/ui-pick-assets" FETCH_HEAD
          else
            mkdir -p "$RUNNER_TEMP/ui-pick-assets"
          fi

      - uses: anthropics/claude-code-action@v1
        with:
          anthropic_api_key: ${{ secrets.ANTHROPIC_API_KEY }}
          # or a Claude subscription instead of an API key:
          # claude_code_oauth_token: ${{ secrets.CLAUDE_CODE_OAUTH_TOKEN }}
          prompt: |
            REPO: ${{ github.repository }}
            ISSUE NUMBER: ${{ github.event.issue.number }}
            SCREENSHOTS DIR: ${{ runner.temp }}/ui-pick-assets

            This issue contains UI edits marked in the browser with UI Pick:
            elements (selectors, HTML, component/file), the chosen UX patterns and the author's comments.

            1. Read the issue: `gh issue view ${{ github.event.issue.number }}`.
            2. Element screenshots: the `.ui-pick/...png` paths from the issue are in SCREENSHOTS DIR. Look at them.
            3. Make the edits following the rules in the issue itself (a pattern is an intent, not a spec;
               skip what doesn't fit and explain why; the author's comment wins over a preset).
            4. Create the branch `ui-pick/issue-${{ github.event.issue.number }}`, commit, push
               and open a PR with `gh pr create`, with "Closes #${{ github.event.issue.number }}" in the body
               and a report for each edit number: done / not done (why) / which files.
            5. Leave a short comment on the issue with a link to the PR (`gh issue comment`).
            Do not commit anything from SCREENSHOTS DIR and do not touch the ui-pick-assets branch.
          claude_args: >-
            --add-dir ${{ runner.temp }}/ui-pick-assets
            --allowedTools "Read,Write,Edit,Glob,Grep,Bash(git:*),Bash(gh issue view:*),Bash(gh issue comment:*),Bash(gh pr create:*)"
```

</details>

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

Presets live in [`presets.js`](presets.js). Add an object to `UIPICK_PRESETS`, and the overlay picks it up after the extension reloads:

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

## Files

| File | Purpose |
| --- | --- |
| `manifest.json` | Manifest V3, shared by Chrome and Firefox |
| `content.js` | The overlay: picking, editor, panel, prompt builder |
| `presets.js` | Pattern catalog |
| `main-world.js` | Runs in the page's own JS world to read React/Vue/Svelte/Angular component info |
| `background.js` | Hotkey, screenshots, requests to the bridge, GitHub sign-in and issues |
| `welcome.html`, `welcome.js` | First-run page that asks for site access (Firefox) |
