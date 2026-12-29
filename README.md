# specgit for Obsidian

Collaborate live and sync your vault or one folder to GitHub across desktop and mobile without manual commits, branches, or raw Markdown diffs. Teammates join from Obsidian, from any browser on [specgit.com](https://specgit.com) across notes, Canvas boards, and Bases (Table, Kanban, Cards, List, Calendar, and Timeline views), or through a connected agent while your GitHub repository stays the source of truth. The plugin is free and open source (MIT), specgit includes a Free plan, and Zero Content Retention means we never keep a copy of your documents or comments.

![The specgit panel on the right side of Obsidian, showing the open note card with Submit for review and a list of other changed notes below](docs/images/panel.png)

## Who uses this

- **Share one folder with coworkers who don't use Obsidian.** Map one folder (such as `Work` or `Specs`) to GitHub while every personal note outside it stays local on your device. Teammates on locked-down work laptops or without Obsidian open those notes, `.canvas` boards, and `.base` files (Table, Kanban, Cards, List, Calendar, and Timeline views) by link in any browser on [specgit.com](https://specgit.com) to edit live, comment, and review, and viewing or commenting never uses a paid seat.
- **Sync a GitHub vault across desktop and phone without `obsidian-git` conflicts.** Turn on **Stay connected** to sync Windows, macOS, Linux, iOS, and Android without Git commands or raw conflict markers, with a card-by-card **Choose what to keep** screen whenever edits overlap. Free on 1 active repository (5 publishes a week, switchable once every 30 days), and **Put this vault on GitHub** is free.
- **Review and publish a static site (Quartz, Hugo, MkDocs, Astro, GitHub Pages).** Draft in Obsidian, check host preview links straight from the Status card, collect inline comments and approvals in Obsidian or a browser, and bundle related notes into one review with **Group together** (Pro and Pro Plus). Clicking **Publish** merges the pull request in GitHub so your existing pipeline (GitHub Pages, Vercel, Netlify, or GitHub Actions) deploys the site (specgit is not the host or renderer).

## Built for Obsidian's rules

- **Local-first by default.** Every note opens **Local** as an ordinary Markdown file, works offline, and stays on your device until you connect it or turn on **Stay connected**. Notes outside your linked folder stay on disk and are never touched. Zero Content Retention: specgit never keeps a copy of your documents or comments.
- **No bundled agent or telemetry.** The plugin ships with no bundled agents or language models, and zero client-side analytics or tracking.
- **Credentials stay out of Git.** Your specgit sign-in token is stored in Obsidian's encrypted SecretStorage (Obsidian 1.11.5+), never in `data.json`. When you run **Put this vault on GitHub**, you can upload the whole vault or a single folder (keeping the rest of your vault and `.obsidian` local), and whole-vault uploads write a `.gitignore` that keeps `.obsidian/plugins/` and community plugin settings off GitHub so other plugins' API keys and passwords stay out of your Git history.
- **Open source, reproducible builds, and verified fidelity.** The plugin is open source under the MIT license with deterministic, reproducible builds (two clean installs produce an identical `main.js`). specgit's Markdown and Canvas saver is verified by a 4,890-check automated fidelity suite, keeping untouched blocks and syntax from plugins like Templater, Dataview, Tasks, and Linter byte for byte.
- **Built for every platform and modern GitHub repositories.** Runs on Windows (with CRLF line endings preserved), macOS, Linux, iOS, and Android, and supports both SHA-1 and SHA-256 GitHub repositories end to end (**Put this vault on GitHub** creates SHA-256 repositories by default).

## Get started

1. Install [specgit from Obsidian Community plugins](https://community.obsidian.md/plugins/specgit), or open **Settings → Community plugins**, search for `specgit`, install it, and turn it on.
2. Open **Settings → specgit** and select **Sign in**. Your browser opens specgit to confirm with GitHub and returns you to Obsidian.
3. Select **Choose repository** to pick an existing GitHub repository and confirm the matching vault folder, or select **Put this vault on GitHub** and pick **Whole vault** or **One folder** to create a new private SHA-256 repository. Notes outside the linked folder are never touched.
4. If the repository has notes missing from your vault, select **Copy them in** (existing files are never overwritten).
5. Open a note and select **Connect Live** in the specgit panel (open it from the ribbon icon or the **Open specgit panel** command).

To try specgit in a browser without an account first, open the playgrounds at [specgit.com/try](https://specgit.com/try) (Markdown editor), [specgit.com/try/canvas](https://specgit.com/try/canvas) (Canvas board), or [specgit.com/try/bases](https://specgit.com/try/bases) (Bases Table, Kanban, Cards, List, Calendar, and Timeline views). You can also swap `github.com` for `specgit.com` in a GitHub file URL (`specgit.com/<owner>/<repo>/blob/...`) to open a Markdown note, Canvas board, or Bases file in specgit.

![The specgit panel before signing in, showing a short welcome and a Sign in button](docs/images/welcome.png)

## What you can do

### Live editing, when you want it

Every note starts **Local** as an ordinary Markdown file that stays on your device. When you want to collaborate, select **Connect Live** in the specgit panel. Teammates editing the same note in Obsidian, on [specgit.com](https://specgit.com), or through a connected agent appear as live cursors with their names and avatars. Undo only reverts your own edits, and **Disconnect** returns the note to Local right away.

Nothing changes silently. If a note changed while you were offline or Local, specgit tells you when you connect and lets you inspect the diff with **See changes**. When two people edit the same lines, specgit opens a conflict resolution screen with one card per overlapping edit, letting you pick **Keep mine**, **Keep theirs**, **Keep both**, or **Edit**. Closing that screen leaves your note Local with nothing lost.

![Conflict resolution screen showing one card per overlapping edit, with Keep mine, Keep theirs, Keep both, and Edit buttons](docs/images/choose-what-to-keep.png)

### Inline comments anchored to the text

Select any passage and choose **Comment with specgit** to open a review thread tied to those words. Read, reply, resolve, and reopen threads in the **Comments** tab, or apply a teammate's proposed wording with **Apply suggestion**. Comment highlights are visual markers only and never alter your Markdown.

![The Comments tab beside a note, with an open review thread anchored to underlined text](docs/images/comments.png)

### Review and publish from one Status panel

The **Status** tab tracks every draft, changed note, Canvas board, and Bases file in your linked folder, along with reviews waiting on you. Each row shows its state (**Draft**, **In review**, **Ready to publish**, and more). Select one or several files to **Submit for review**, assign reviewers, **Approve** or **Ask for changes** inside Obsidian, and **Publish** once approved.

When your repository powers a website (Vercel, Netlify, or GitHub Pages), the open note's Status card shows **Open preview** and **View on site** links whenever your host reports a deployment or preview status, so you can check rendered pages straight from Obsidian ([specgit.com/edit-your-site](https://specgit.com/edit-your-site)).

On Free accounts, repository owners see their remaining weekly publishes and Monday 00:00 UTC reset countdown in the Status panel. Collaborators publish under the repository owner's plan without needing their own subscription, with a confirmation prompt before using a shared repository's last remaining Free publish. On Pro and Pro Plus plans, **Group together** combines multiple related files into one review (a single pull request in GitHub) so they are reviewed and published as a set. Publishing always takes your explicit click.

Canvas live editing, Writing mode, Riff, and Ask Agent live on [specgit.com](https://specgit.com), one click away via **Open in specgit**.

### Background sync with Stay connected

**Stay connected** is off by default. Turn it on at the top of the panel to keep your linked folder in step without opening each note:

- Notes open live, and edits save to a draft a few seconds after you stop typing.
- Published changes and edits from teammates or your other devices wake Stay connected within about 2 seconds, so vault updates land quickly without manual pulls.
- You choose in settings whether teammates' unpublished drafts apply automatically or ask first.
- Overlapping edits always wait for your choice on visual conflict cards, and Stay connected never publishes or deletes files on GitHub on its own.

### Work alongside connected agents (MCP)

You and your teammates can also join your live Obsidian note room from Claude, ChatGPT, Cursor, Gemini, or Grok using the specgit MCP server at `https://specgit.com/api/agent` (setup instructions at [specgit.com/developers](https://specgit.com/developers)).

- **Free:** connected agents can read notes, review them, and participate in inline comments across all repositories, and can co-edit live beside your Obsidian cursor and open the embedded live editor in your 1 active repository (up to 1,000 edits, 100 new or renamed files, and 50 images a month, at 15 writes a minute and 120 an hour; zero specgit agent usage).
- **Pro and Pro Plus:** unlimited MCP co-editing and embedded live editor across all repositories with no monthly cap (zero specgit agent usage).

### Put a local vault or folder on GitHub, free

If your vault (or a folder you want to share) isn't on GitHub yet, choose **Put this vault on GitHub** from the panel, the repository picker, or the command palette. Pick **Whole vault** or **One folder**, and specgit creates a private SHA-256 GitHub repository by default (or public, if you switch it), uploads your chosen files, and links only that scope.

- **Free and unmetered:** creating and uploading the repository doesn't count against your plan limits. After setup, your plan applies as usual (on Free, it becomes your active repository if you don't have one yet, and you can switch active repositories in Billing once every 30 days, with your first switch immediate).
- **Uploaded:** for **Whole vault**, notes, Canvas boards, Bases files, attachments (up to 100 MB each), Obsidian settings, themes, CSS snippets, and a `.gitignore` file. For **One folder**, only the notes, Canvas boards, Bases files, and attachments (up to 100 MB each) in that folder plus a `.gitignore` file.
- **Kept local:** on **One folder**, your Obsidian settings and every note outside that folder stay local. On **Whole vault**, community plugins and their settings (so passwords and API keys never leave your device), window layouts, Obsidian's trash, and files over 100 MB (listed before upload starts) stay local.
- **Scoped permissions:** GitHub asks once to let specgit create repositories on your account. specgit cannot change repository settings, delete a repository, or transfer one.
- **Resumable:** you can hide the progress view while keeping Obsidian open; if interrupted, **Continue** picks up where it left off.

## Desktop and mobile

The panel uses Obsidian's native colors and typography across light mode, dark mode, and community themes. On mobile, it opens in the right sidebar drawer.

| Dark theme | Mobile |
| --- | --- |
| ![The specgit panel in Obsidian's dark theme](docs/images/panel-dark.png) | ![The specgit panel open in Obsidian on a phone, showing the Status tab](docs/images/phone.png) |

## Requirements and plans

- **Account required:** you sign in with GitHub to use specgit with a repository (the browser playgrounds need no account).
- **Payment optional:** the plugin is free and open source, and specgit includes a Free plan.
- **GitHub repository:** your notes live in a GitHub repository you can edit (read-only repositories open live in read-only mode), or one created with **Put this vault on GitHub**.

| Plan | Price | Includes |
| --- | --- | --- |
| **Free** | $0 | Unlimited collaborators, unlimited edits and Obsidian sync in 1 active repository (switchable once every 30 days, first switch immediate), 5 shared publishes a week (resets Monday 00:00 UTC), 1 Ask Agent Review and 1 Triage run/month, Canvas boards, Bases files, the free MIT Obsidian plugin, MCP reading and commenting across all repositories, and MCP live editing plus embedded editor in your active repository (up to 1,000 edits, 100 new or renamed files, and 50 images a month; 15 writes/min, 120/hr) |
| **Pro** | $8/seat/month ($6.40/seat/month billed annually) | Unlimited repositories and publishes across your account, **Group together**, unlimited MCP editing across all repositories (Claude, ChatGPT, and Cursor can edit and open the embedded live editor with no monthly cap), and pay-as-you-go Ask Agent co-editing with a one-time $10 first-month credit plus 3 Review and 3 Triage runs/month |
| **Pro Plus** | $16/seat/month ($12.80/seat/month billed annually) | Everything in Pro, assigned to named GitHub users with reserved editor slots, plus $10/month of included Ask Agent usage per seat and 10% off on-demand rates |

Viewing and commenting are always free; only editors and publishers use paid seats (personal Pro counts the account owner as seat #1). On Stripe plans, **Auto-increase seats** is off by default (opt in with an optional max seat cap), and on monthly plans optional **Auto-prune unused seats** (off by default, with a minimum seat floor) is available when **Auto-increase seats** is enabled. Annual plans save 20% and commit seats for the full year (increase-only mid-year, prorated immediately). Full details are at [specgit.com/pricing](https://specgit.com/pricing).

## Privacy and disclosures

Zero Content Retention: we never keep a copy of your documents or comments. While people edit a note together, specgit holds temporary live-editing state to sync and save changes to your GitHub repository. See retention details in the [Privacy Policy](https://specgit.com/privacy).

The plugin contains no client-side analytics or tracking.

### Network services used

| Service | Purpose |
| --- | --- |
| `specgit.com` | Sign-in (GitHub login, display name, avatar URL), pre-connect room presence count, short-lived room tokens, GitHub file comparisons, reading/posting/resolving comments, repository and file metadata for the Status tab (names and Git IDs, never file text), submitting reviews and publishing on your click, creating/uploading a vault on **Put this vault on GitHub**, and sending **Report a problem** submissions when you press **Send**. |
| `wss://specgit.com/realtime` | Real-time sync of live note text and cursor positions with other people in the note. |
| `avatars.githubusercontent.com` and `private-avatars.githubusercontent.com` | Loading collaborator profile pictures. No auth token or note metadata is sent; initials are shown if unavailable. |

Your notes and comments reach GitHub only through specgit; profile pictures are the only direct requests to GitHub. An **Advanced** setting lets developers point the plugin at a custom specgit server.

### Data leaving your device

- **Live note text:** only for notes you explicitly connect (or while **Stay connected** is enabled). Local notes send nothing.
- **Repository name and note path:** sent without note text when comparing a note against GitHub.
- **Identity and cursor position:** your name, GitHub login, avatar URL, and cursor position while in a live note.
- **Comments:** your comment text and selected passage, posted to GitHub as review comments.
- **Vault or folder files on onboarding:** only the whole vault or single folder you choose when you run **Put this vault on GitHub**; specgit keeps no copy.
- **Problem reports:** only when you press **Send** in **Report a problem**. You review and edit the text first. With **Include setup details** enabled, it attaches plugin/Obsidian versions, OS and device type, repository name, sign-in state, and whether the active note is Local or Live (never note names, paths, text, or tokens). Signed-out reports are copied locally instead of sent.
- **Auth token:** stored in Obsidian's encrypted secret storage (Obsidian 1.11.5+), never in your vault files, and cleared on sign-out.

### Data stored locally

- **Settings (`data.json`):** chosen repository, linked folder, cursor color, GitHub profile metadata, and server URL. The **Stay connected** toggle is stored per device only.
- **File change index:** file sizes, modified times, and Git IDs for the linked folder, kept in Obsidian's per-vault local storage (outside your vault and not synced) so the Status tab only hashes changed files.
- **Merge base cache:** recent matched text for connected notes (up to 300 notes / ~1 million characters, oldest evicted first) in Obsidian's per-vault local storage, used to merge offline changes cleanly.
- **Temporary state:** connected note state and loaded comments exist in memory only while Obsidian is open. Interrupted **Put this vault on GitHub** metadata clears on completion or after 30 days. Problem reports are never saved on disk.

The plugin creates no files of its own in your vault beyond notes you explicitly pull in via **Copy them in** or **Stay connected**.

### Files accessed outside your vault

On desktop only, and only while **Stay connected** is enabled, the plugin reads `.git/logs/HEAD` and `.git/logs/refs/stash` (inside your vault's `.git` folder, a parent `.git` folder, or the target of a `.git` file) about once per second. This distinguishes Git operations like `pull` or `checkout` from your own typing so Git changes aren't submitted as new edits. The plugin reads nothing else outside your vault, writes nothing there, and sends none of it off your device. On mobile, it accesses nothing outside your vault.

### Open source and license

This plugin is open source under the [MIT License](LICENSE). The specgit web app and realtime service are closed source.

## Support

Use **Report a problem** in **Settings → specgit**, or visit [specgit.com/support](https://specgit.com/support).

## Build from source

```bash
npm ci
npm run build
```

Made by FnFirst.
