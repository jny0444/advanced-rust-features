---
name: technical-explanations
description: Write clear, structured explanations of technical concepts with what-it-is, how-it-works, similar-concepts, and code snippets. Use when explaining APIs, language features, patterns, systems, or any technical topic — especially when drafting or revising chapters in this book.
---

# Technical Explanations

Use this skill whenever explaining a technical concept in this project (mdBook chapters, notes, or Q&A). Prefer depth and clarity over brevity.

## Output structure

Always use these sections, in this order, with these exact headings:

### What is it?

- One plain-language definition first (1–3 sentences).
- Then state the problem it solves and when you would reach for it.
- Avoid jargon until the term is defined; if a term is required, define it inline.

### How it works?

- Walk through the mechanism step by step.
- Name the moving parts (types, APIs, data flow, ownership, lifetimes, etc. as relevant).
- Prefer a short numbered sequence or tight paragraphs over long prose.
- Include at least one **runnable or illustrative code snippet** that demonstrates the core idea.
- After each non-trivial snippet, add 2–4 bullets explaining what the code is doing and why it matters.

### What are similar stuff to this?

- Compare to 2–4 related concepts, alternatives, or lookalikes.
- For each: how it is alike, how it differs, and when to choose one over the other.
- Keep comparisons concrete (behavior, trade-offs, APIs) — not vague analogies alone.

## Code snippet rules

- Use fenced code blocks with the correct language tag (`rust`, `toml`, `bash`, etc.).
- Show the smallest complete example that still teaches the point.
- Prefer idiomatic, current Rust (edition 2021+) unless the topic is historical.
- Call out unsafe, UB, or footguns explicitly when relevant.
- If a snippet would not compile as shown, say so and keep it clearly marked as illustrative.

## Voice and quality

- Teach like a patient senior engineer: direct, precise, no filler.
- Assume the reader knows basic Rust unless the topic is itself basic.
- Prefer real names from std / crates over invented pseudocode when possible.
- End with a one-line takeaway only if it adds something the sections did not already say.

## Example skeleton

```markdown
## [Concept name]

### What is it?
[Definition + problem it solves]

### How it works?
1. ...
2. ...

\`\`\`rust
// minimal example
\`\`\`

- Bullet explaining the snippet
- Bullet explaining a subtle detail

### What are similar stuff to this?
- **[Related A]**: alike in …; differs because …; prefer when …
- **[Related B]**: alike in …; differs because …; prefer when …
```
