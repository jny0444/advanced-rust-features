# Advanced Rust Explained

<p align="center">
  <img src="assets/rust.webp" alt="Rust" width="180" />
</p>

An [mdBook](https://rust-lang.github.io/mdBook/) that goes deep on advanced Rust: ownership internals, traits and GATs, concurrency, async/`Pin`, unsafe, FFI, macros, and API design.

Each major concept is explained as **What is it?**, **How it works?** (with code), and **What are similar stuff to this?**

## Prerequisites

You should already know basic Rust from [The Rust Programming Language](https://doc.rust-lang.org/book/). See the book’s introduction for a chapter-by-chapter map.

## Build and preview

Install mdBook if needed:

```bash
cargo install mdbook
```

From this repo:

```bash
# Live reload preview (opens in the browser)
mdbook serve --open

# Static HTML into ./book
mdbook build
```

Then open `book/index.html` (or the URL printed by `mdbook serve`).

## Deploy to GitHub Pages

This repo includes a GitHub Actions workflow (`.github/workflows/deploy.yml`) that builds the book and publishes it on every push to `main`.

### One-time setup

1. Push these changes to `main` on GitHub.
2. In the repo: **Settings → Pages**
3. Under **Build and deployment → Source**, choose **GitHub Actions** (not “Deploy from a branch”).
4. Open the **Actions** tab, wait for **Deploy mdBook to GitHub Pages** to finish (or run it via **Run workflow**).

### Site URL

After the first successful deploy:

**https://jny0444.github.io/advanced-rust-features/**

(`book.toml` sets `site-url = "/advanced-rust-features/"` so links and search work under that path.)

### Local check of the Pages path

```bash
mdbook build
# Open book/index.html — asset paths assume the /advanced-rust-features/ prefix when hosted.
```

## Project layout

```
adv-rust/
├── book.toml          # mdBook config
├── assets/            # Source assets (e.g. cover image)
├── src/               # Book content (markdown + copied assets)
│   ├── SUMMARY.md     # Table of contents
│   ├── introduction.md
│   ├── assets/        # Images served by mdBook
│   └── …              # Chapters
└── book/              # Build output (gitignored)
```

## Reading online extras

The book includes a [Glossary](src/glossary.md) and an [Appendix: Further Reading](src/further-reading.md) with links to the official Book, Rust By Example, The Rustonomicon, practice sites, and more.

## License

Content and code samples in this repository are provided for learning. Add a license file if you publish or redistribute.
