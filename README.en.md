<p align="center">
  <img src="src-tauri/icons/app-icon.svg" width="64" alt="Blue Editor">
</p>

<h1 align="center">Blue Editor</h1>

<p align="center">
  A lightweight, fast, fully local WYSIWYG Markdown writing and publishing workspace<br>
  Tauri 2 + Rust + ProseMirror · <3 MB installer · Windows &amp; macOS
</p>

<p align="center">
  <a href="https://github.com/betterblueblue/blue-editor/releases/latest"><img src="https://img.shields.io/github/v/release/betterblueblue/blue-editor?style=flat-square&label=Latest%20Release&color=2f5bd6" alt="Latest Release"></a>
  <img src="https://img.shields.io/badge/platform-Windows%20%7C%20macOS-2f5bd6?style=flat-square" alt="Windows and macOS">
  <img src="https://img.shields.io/github/license/betterblueblue/blue-editor?style=flat-square&color=2f5bd6" alt="MIT License">
</p>

<div align="center">

[简体中文](README.md) · English

</div>

<p align="center">
  <a href="#features">Features</a> ·
  <a href="#screenshots">Screenshots</a> ·
  <a href="#download-and-installation">Install</a> ·
  <a href="#keyboard-shortcuts">Shortcuts</a> ·
  <a href="#development-and-build">Development</a> ·
  <a href="CHANGELOG.md">Changelog</a>
</p>

![Blue Editor v1.3.0 demo: the Open-Book page layout, switching between six redrawn themes, typography overlays, and WYSIWYG writing](docs/screenshots/demo.gif)

## Features

- **Lightweight and instant**: an installer under 3 MB built with Rust and ProseMirror. **100% local and offline-first**, with **zero telemetry** and no bundled browser engine.
- **Open-Book Workspace (开卷)**: the toolbars sit back at the edges of the desktop while a single rounded page floats in the middle, with the extra divider lines removed across the app, so writing feels like writing on paper again. Opening a document brings up a quiet article header with the title, folder, word count, and estimated reading time — it exists only on screen and never touches the Markdown source.
- **Redrawn document elements, no more left-hand accent bars**: blockquotes use a serif face with a quote mark that appears on the first line on hover, tables are set as three-line academic tables, display equations drop their boxes and center on the page, code blocks blend softly into the paper, and callouts switch to a light border over a pale fill. One-click Chinese typography (with batch `Ctrl+Z` undo), focus and typewriter modes, and independent `Ctrl+scroll` font zoom are all still here.
- **Modern WYSIWYG editing**: `/` slash blocks, tables and a selection toolbar, in-place math popovers with live preview, a selection bubble for inline links, a `Ctrl+K` command palette, and `F1` quick reference.
- **Flexible widths and full-width reading**: the bottom bar gathers page width (Standard / Wide / Full with fine-tuning slider), font size, and three line-spacing presets (Compact / Standard / Relaxed) in one popover, keeping text edges clear and selection free from accidental UI triggers.
- **Adaptive sidebar and lighter switches**: the sidebar follows the light or dark theme on its own, drags between `180–520px`, and resets on double-click; right-click the file tree to create, rename, or delete files in place. Settings (`Ctrl+,`) now uses rounded capsule switches for titlebar buttons, importing external `.css` themes, and editing inline CSS live — and `Ctrl+Alt+Shift+0` restores a working state if a theme breaks.
- **Six redrawn book-and-print themes**: Porcelain (青瓷) / Cinnabar (笺纸) / Gazette (刊物) / Midnight (深靛) / Basalt (玄石) / Rosewood (松烟), three light and three dark, each redrawn from scratch. Hover the bottom palette for a live preview, switch light/dark with `Ctrl+Shift+D`, or follow the system theme. Windows gets a frameless single-layer titlebar; macOS uses native overlay integration.
- **Multi-platform publishing and 2× quote cards**: one-click copy for WeChat Official Accounts (external links become footnotes), Zhihu, and Juejin, with a phone-frame `375px` live preview. Quote cards render at 2× resolution and now match the six new themes.
- **Professional exports with no dependencies**: no Pandoc or Office required. Export directly to Word `.docx`, single-file HTML, or clean headless PDF without headers or footers.
- **Local security, version history, and changelog**: millisecond full-text search powered by Rust, automatic draft saving, up to 100 history snapshots with red/green diff restoration, and external file-change watching with silent reload all stay. In-app update checks now show a summary of what's new in plain Chinese before you decide whether to upgrade.

## Screenshots

<table>
  <tr>
    <td colspan="2" align="center"><img src="docs/screenshots/hero-editor.png" alt="Porcelain · Open-Book page with an article header and a frameless single-layer titlebar"><br><sub>Porcelain · Open-Book page with an article header and a frameless single-layer titlebar</sub></td>
  </tr>
  <tr>
    <td colspan="2" align="center"><img src="docs/screenshots/themes-gallery.png" alt="Six redesigned themes · Porcelain / Cinnabar / Gazette / Midnight / Basalt / Rosewood with capsule switches in Settings"><br><sub>Six redesigned themes · Porcelain / Cinnabar / Gazette / Midnight / Basalt / Rosewood with capsule switches in Settings</sub></td>
  </tr>
  <tr>
    <td width="50%" align="center"><img src="docs/screenshots/dark-split.png" alt="Midnight · live side-by-side split view"><br><sub>Midnight · live side-by-side split view</sub></td>
    <td width="50%" align="center"><img src="docs/screenshots/publish-workbench.png" alt="Multi-platform publishing · 375px phone-frame live preview and export"><br><sub>Multi-platform publishing · 375px phone-frame live preview and export</sub></td>
  </tr>
  <tr>
    <td width="50%" align="center"><img src="docs/screenshots/quote-card.png" alt="Rosewood · 2× resolution quote cards in six styles"><br><sub>Rosewood · 2× resolution quote cards in six styles</sub></td>
    <td width="50%" align="center"><img src="docs/screenshots/help-guide.png" alt="F1 interactive feature guide"><br><sub><code>F1</code> · interactive feature guide</sub></td>
  </tr>
</table>

## Download and Installation

### One-line install with a package manager (recommended)

**macOS (Homebrew)**

```bash
brew tap betterblueblue/tap
brew install --cask blue-editor
```

**Windows (Scoop)**

```powershell
scoop bucket add betterblueblue https://github.com/betterblueblue/scoop-bucket
scoop install betterblueblue/blue-editor
```

### Download manually

Get the latest build from [GitHub Releases](https://github.com/betterblueblue/blue-editor/releases/latest):

| Platform | Installer |
| --- | --- |
| Windows x64 | NSIS installer · portable `.exe` |
| macOS | Apple Silicon `.dmg` · Intel `.dmg` |

> macOS builds are ad-hoc signed and not yet Apple notarized. If Gatekeeper blocks the first launch, try opening the app once and then click **Open Anyway** in **System Settings → Privacy & Security** (or run `xattr -cr "/Applications/Blue Editor.app"` in Terminal). In-app updates do not require re-signing.

## Keyboard Shortcuts

| Shortcut | Action |
| --- | --- |
| `/` | Open the slash block menu |
| `Ctrl+K` | Open the command palette |
| `F1` | Open the feature and shortcut guide |
| `Ctrl+Shift+C` | Open the publishing / export workspace |
| `Ctrl+Shift+T` | Apply Chinese typography fixes (undo with `Ctrl+Z`) |
| `Ctrl+/` | Toggle WYSIWYG ↔ Markdown source |
| `Ctrl+\` | Toggle the side-by-side split view |
| `Ctrl+Shift+F` | Search all folders in milliseconds |
| `Ctrl+Shift+D` | Toggle light / dark mode |
| `Ctrl+scroll` | Zoom document text (`Ctrl+0` resets to default) |
| `Ctrl+N` / `Ctrl+W` | New / close tab |

Press `F1` in the app for the full shortcut list and interactive demos.

<a id="development-and-build"></a>
<details>
<summary><b>Local development, builds, and cloud CI</b></summary>

Requirements: Node.js 22+, a Rust toolchain, Windows 10/11 (WebView2 included), or macOS 11+. `src-tauri/rust-toolchain.toml` uses the generic `stable` channel for cross-platform CI compatibility.

```powershell
npm install
npm run dev                 # Frontend-only preview
npx.cmd tauri dev           # Desktop development
npm test                    # Frontend regression tests
npm run build               # Type check + production build
Set-Location src-tauri; cargo test
npx.cmd tauri build         # Windows NSIS / portable build
npm run tauri:build:macos   # macOS dmg + app (run on macOS)
npm run tauri:release       # Signed release build
```

See [RELEASE_UPDATER.md](RELEASE_UPDATER.md) for release signing and updater configuration. GitHub Actions supports manual artifact builds and automatically publishes Windows / macOS installers when a `v*` tag is pushed.

</details>
<details>
<summary><b>v1.0 vs v0.5.6: architecture upgrade and performance comparison</b></summary>

Migrated from `Electron + Vditor` to `Tauri 2 + ProseMirror`: the installer shrank from about 111 MB to under 3 MB, a 175 KB document now loads in 283–435 ms instead of about 5000 ms, and per-key latency is about 4 ms.

![Performance and size comparison](docs/benchmark-compare.svg)

![Architecture and core experience upgrade](docs/capability-upgrade.svg)

The older version retains heavier features such as Mermaid / ECharts and Pandoc-based academic import/export. The current version focuses on core writing speed, modern interactions, and lightweight distribution.

</details>
<details>
<summary><b>Security design and local data directory</b></summary>

- Least privilege and strict CSP: only the necessary Tauri capabilities are enabled, `object-src` and `frame-src` are disabled, and external links open in the system browser.
- Download safety: only `https://` and official GitHub domains are allowed, filenames are validated against path traversal, and downloads are written to `.part` before an atomic save.
- Fully local: no account, cloud sync, or telemetry. Settings, drafts, and version snapshots live in `%APPDATA%\blue.editor.v1\` (or `~/Library/Application Support/blue.editor.v1/` on macOS).

</details>

## License

MIT © betterblue
