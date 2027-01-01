# Devcontainer

A ready-made workspace for these plugins. It contains a test Stash with sample videos, automatic tests, a screenshot tool, Claude Code and the GitHub CLI. Your own Stash is not touched.

## Start

You need [Docker](https://docs.docker.com/get-docker/) and [VS Code](https://code.visualstudio.com/download) with the **Dev Containers** extension.

1. Open this repo in VS Code.
2. Press `F1` and choose **Dev Containers: Reopen in Container**. The first time takes several minutes.
3. Open a terminal in VS Code and run `dev test`. Every line should say `ok`.
4. To use Claude, run `dev login claude` once, then `claude`.
5. To push and open pull requests, run `dev login github` once. It shows a code to enter in your browser.

<details>
<summary>Without VS Code</summary>

You need Docker and Node.js. Run this in the repo; the second command opens a terminal in the container:

```sh
npx @devcontainers/cli up --workspace-folder .
npx @devcontainers/cli exec --workspace-folder . bash
```
</details>

## Work

1. Open the test Stash in your browser: **http://localhost:9998**
2. Change something in `plugins/`, by hand or with `claude`.
3. Reload the page with `Ctrl+Shift+R` to see it.
4. Run `dev test` before you commit.

Two special cases:

- **You changed a `.yml` file:** run `dev reload`, then reload the page.
- **`dev test` says "not in sync":** some files are shared between plugins. Change them in `plugins/stashui`, then run `python tools/build.py --sync-only`.

You can't break anything in the test Stash. `dev reset` brings the sample library back.

How to write commits and pull requests is in [CLAUDE.md](../CLAUDE.md). It is for people too.

## Commands

| Command | What it does |
|---|---|
| `dev test` | Run all tests |
| `dev shot home` | Take a screenshot of a page. `dev shot` lists the pages |
| `dev shots` | Take a screenshot of every page |
| `dev reload` | Reload the plugins after changing a `.yml` file |
| `dev reset` | Make a new sample library (a few minutes) |
| `dev logs` | Show what Stash is doing |
| `dev serve` | Offer the plugins to your real Stash, see below |
| `dev login` | Sign in to Claude (`claude`) or GitHub (`github`) |
| `dev help` | Show everything else |

## Screenshots

They are saved in `.devcontainer/out/`, which is not committed.

Videos, pictures, titles and descriptions are **always blurred**, so nothing adult ends up in a pull request by accident. Still look at a screenshot before you share it.

```sh
dev shot player
dev shot home --size 390x844 --lang de     # phone size, in German
```

## Testing with RedGifs

Tests and screenshots don't use other websites, so they give the same result every time. Add `--online` when you need RedGifs or StashDB:

```sh
dev shot redtok --online
dev test --online
```

The test Stash in your own browser is always online, and nothing is blurred there.

## Try it on your real Stash

1. Run `dev serve`. It builds the plugins and shows an address that ends in `index.yml`. Leave it running.
2. In your real Stash, open **Settings → Plugins → Available Plugins → Add Source** and enter that address.
3. Install the plugins you want. If you already have them from the normal source, uninstall those first.
4. After another change, stop `dev serve` with `Ctrl+C`, run it again, and use **Check for Updates** in Stash.

The plugins served this way have the commit in their version, such as `3.1.0+abc1234` (plus the time if something isn't committed yet). The versions in the repo don't change.

To go back, uninstall them and install from the normal source again. This is unfinished code: back up your Stash database first (**Settings → Tasks → Backup**).

While `dev serve` runs, other computers in your network can download the plugins from it. Your test Stash stays private.

## Problems

| Problem | Solution |
|---|---|
| VS Code asks for Docker 17.12.0 or later, but yours is newer | VS Code can't find Docker. This happens with the Flatpak version: install VS Code from its [website](https://code.visualstudio.com/download) |
| Port 9998 or 9997 is already in use | Set `STASH_DEV_PORT` (9998) or `STASH_DEV_SERVE_PORT` (9997) to another number on your computer, then rebuild the container |
| You still see the old version of a page | Open the browser's developer tools (`F12`), tick **Disable cache** under Network, and reload |
| Stash doesn't answer | Run `dev stop`, then `dev start`. `dev logs` shows the reason |
| Tools are missing or old | Press `F1` and choose **Dev Containers: Rebuild Container**. Your Claude and GitHub logins stay |
| Git doesn't work in the container | You opened a git worktree. Use a normal clone |

## Good to know

- Don't install or update these four plugins inside the test Stash. That overwrites the files you are working on.
- GPU encoding, casting, and phone upload or sharing over your network can't be tested here.
- Claude can change files in this repo and use the internet. The logins are kept outside the repo.
- After `dev login github`, everything in the container, Claude included, can act as you on GitHub: push to your repos, open pull requests and comment. `gh auth logout` ends that.
