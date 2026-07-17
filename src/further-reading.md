# Appendix: Further Reading

A curated list of resources for going deeper (or filling gaps) beyond this book. Prefer the current official docs when versions conflict — some older mirrors are useful historically but are not the latest language.

## Fundamentals and learning paths

| Resource | What it’s for |
|----------|----------------|
| [The Rust Programming Language (the Book)](https://doc.rust-lang.org/book/) | The official primary tutorial. Finish this (or be solid on its chapters) before treating this advanced book as your main read. |
| [Rust By Example](https://doc.rust-lang.org/rust-by-example/index.html) | Runnable examples for syntax and std patterns — great when you want “show me the code” next to a concept. |
| [Comprehensive Rust](https://google.github.io/comprehensive-rust/) | Google’s free course: fundamentals plus optional tracks (Android, Chromium, bare-metal, concurrency). Assumes you already know how to program. |
| [The Book — First Edition (archive)](https://web.mit.edu/rust-lang_v1.25/arch/amd64_ubuntu1404/share/doc/rust/html/book/first-edition/README.html) | Historical first-edition book (older Rust). Useful for esoteric corners and comparing how explanations evolved; **not** your day-to-day reference for modern edition/`std`. Prefer the [current Book](https://doc.rust-lang.org/book/) for learning. |

## Practice and recipes

| Resource | What it’s for |
|----------|----------------|
| [Rust By Practice](https://practice-rust.beatai.org/) | Exercises and projects aimed at the gap between tutorials and real work — compile/fix challenges with solutions. |
| [Rust Cookbook](https://rust-lang-nursery.github.io/rust-cookbook/intro.html) | Short, task-oriented recipes (I/O, encoding, CLI, etc.) using common crates — “how do I do X?” rather than language theory. |

## Advanced and unsafe

| Resource | What it’s for |
|----------|----------------|
| [The Rustonomicon](https://doc.rust-lang.org/nomicon/intro.html) | Unsafe Rust in depth: soundness, variance, uninitialized memory, FFI, concurrency hazards. Companion mindset to Parts VII+ of this book. Incomplete in places; when it disagrees with [The Reference](https://doc.rust-lang.org/reference/), trust the Reference. |

## Suggested order if you’re building a path

1. **Learn** — [the Book](https://doc.rust-lang.org/book/) (+ [Rust By Example](https://doc.rust-lang.org/rust-by-example/index.html) as needed)
2. **Practice** — [Rust By Practice](https://practice-rust.beatai.org/) and/or [Rust Cookbook](https://rust-lang-nursery.github.io/rust-cookbook/intro.html)
3. **Go deeper** — this book (**Advanced Rust Explained**)
4. **Specialize** — [Comprehensive Rust](https://google.github.io/comprehensive-rust/) optional tracks; [The Rustonomicon](https://doc.rust-lang.org/nomicon/intro.html) when writing `unsafe` or safe wrappers over it

Offline tip: with a `rustup` install, `rustup doc --book` opens a local copy of the official Book.
