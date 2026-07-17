# Introduction

<p align="center">
  <img src="assets/rust.webp" alt="Rust" width="220" />
</p>

Welcome to **Advanced Rust Explained** — a deep dive into the language features that separate “I finished The Rust Book” from “I understand why the compiler and runtime behave this way.”

This book assumes you already know basic Rust from [The Rust Programming Language](https://doc.rust-lang.org/book/) (often called “the Book”). Each chapter goes further: mechanisms, edge cases, trade-offs, and how related features compare.

## Prerequisites (map to The Book)

You should be comfortable with these Book chapters before diving in:

| Topic | Book chapter(s) |
|-------|-----------------|
| Ownership, borrowing, slices | 4 |
| Structs, enums, `match` | 5–6, 18 |
| Modules, packages | 7 |
| Error handling (`Result` / `?`) | 9 |
| Generics, traits, lifetimes (intro) | 10 |
| Testing, closures, iterators (intro) | 11, 13 |
| Smart pointers (`Box`, `Rc`, `RefCell`) | 15 |
| Concurrency (`thread`, `Mutex`, channels) | 16 |
| OOP-ish patterns, patterns | 17–18 |
| Unsafe intro | 19 |

If a section still feels fuzzy, skim that Book chapter again first — this book builds on that foundation rather than re-teaching it.

## How each chapter is structured

Every major concept uses the same three sections:

1. **What is it?** — definition and when you need it
2. **How it works?** — mechanism, moving parts, and code
3. **What are similar stuff to this?** — related alternatives and when to choose each

When you see a short **Recall from the Book** note, it is connecting something you already practiced to the deeper mechanism here.

## What you will learn

Every unfamiliar term below is defined in full the first time it is actually used — this list is a preview, not a vocabulary test. There is also a [Glossary](./glossary.md) you can keep open while reading.

- The ownership/borrowing model beyond the intro tutorial
- Lifetimes, **variance** (how subtyping flows through references), and how the borrow checker reasons
- Traits, **`dyn`** (trait objects / dynamic dispatch), **GATs** (associated types that themselves take type parameters), const generics, and type-level tools
- Smart pointers, interior mutability, and sharing strategies
- Concurrency: `Send`/`Sync`, atomics, channels
- Async: `Future`, **`Pin`** (guaranteeing a value will not move in memory), and how runtimes schedule work
- Unsafe, layout, FFI, and macros
- Error-handling and API design patterns used in real crates

## How to read this book

Read Part I first if your mental model of ownership still feels fuzzy. Otherwise, jump to the part you need — chapters are self-contained but cross-link related ideas. When a chapter uses a later topic briefly (for example `Pin` before its own chapter), it will say so and give you just enough to keep reading.

Code snippets target **edition 2021+** and idiomatic `std` unless noted. Unsafe examples call out undefined behavior (UB) and invariants explicitly.

## Further reading

For the official Book, practice sites, recipes, courses, and The Rustonomicon, see the [Appendix: Further Reading](./further-reading.md).
