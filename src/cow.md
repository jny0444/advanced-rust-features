# Cow and Cheap Clones

`Cow<'a, T>` ("clone on write") is, concretely, just a two-variant enum (`Borrowed`/`Owned`) — nothing more exotic than that under the hood — that lets a single function signature transparently return either borrowed or owned data, cloning only when mutation or ownership is actually required. This chapter covers the type itself, its two key methods (`to_mut`, `into_owned`), and the situations where reaching for it genuinely pays off versus where it's unnecessary complexity.

## `Cow<'_, T>`

### What is it?

`Cow<'a, T>` is an enum with two variants, `Borrowed(&'a T)` and `Owned(<T as ToOwned>::Owned)`, that acts as a smart pointer deref-ing to `&T` regardless of which variant it holds. It solves a common API-design tension: a function often *usually* wants to return a reference to existing data (cheap, no allocation), but *occasionally* needs to construct and return new data (e.g., after transforming it) — without `Cow`, you'd either always allocate (wasteful in the common case) or need two separate function signatures.

### How it works?

`Cow<T>` requires `T: ToOwned` (most commonly `T = str`, giving `Cow<str>` with `Owned = String`, or `T = [U]`, giving `Cow<[U]>` with `Owned = Vec<U>`). Both variants deref to `&T`, so calling code can mostly ignore which one it has.

`ToOwned` is the more general cousin of `Clone`: `Clone::clone(&T) -> T` requires the *same* type on both ends (you can only clone a `String` into a `String`), whereas `ToOwned::to_owned(&self) -> Self::Owned` allows the owned type to *differ* from the borrowed type — `str::to_owned()` returns a `String`, not a `str` (which couldn't even exist as an owned, sized value on its own). Every `T: Clone` automatically gets a blanket `ToOwned` impl where `Owned = T`, so `ToOwned` is strictly the more flexible trait; `Cow` needs it specifically because its two variants (`&T` and `T::Owned`) are, in the common cases like `str`/`String`, genuinely different types.

```rust
use std::borrow::Cow;

fn ensure_https(url: &str) -> Cow<str> {
    if url.starts_with("https://") {
        Cow::Borrowed(url) // no allocation — we already have what we need
    } else if url.starts_with("http://") {
        Cow::Owned(format!("https://{}", &url["http://".len()..])) // must build a new String
    } else {
        Cow::Owned(format!("https://{url}"))
    }
}

fn main() {
    let a = ensure_https("https://rust-lang.org"); // Borrowed — zero-copy
    let b = ensure_https("http://rust-lang.org");  // Owned — one allocation
    let c = ensure_https("rust-lang.org");         // Owned — one allocation

    println!("{a} {b} {c}");
}
```

- The function signature `fn ensure_https(url: &str) -> Cow<str>` tells callers exactly the contract: "you get something string-like back; whether it allocated is an implementation detail you usually don't need to care about."
- In the common case (`a`), the input already satisfies the invariant, so `Cow::Borrowed` just wraps the existing `&str` — no `String` is allocated, no data is copied.
- In the other cases, constructing the corrected URL requires new backing storage, so `Cow::Owned` holds a genuinely new `String`.
- Callers can use `a`, `b`, and `c` completely uniformly — `println!("{a}")` works because `Cow<str>` implements `Display` (and `Deref<Target = str>`), regardless of which variant is active.

`Cow` composes with generic code accepting `AsRef`/`Into` at the boundary and normalizing internally:

```rust
use std::borrow::Cow;

fn normalize(input: &str) -> Cow<str> {
    if input.chars().all(|c| !c.is_uppercase()) {
        Cow::Borrowed(input)
    } else {
        Cow::Owned(input.to_lowercase())
    }
}

fn main() {
    for s in ["already lower", "Needs LOWERING"] {
        match normalize(s) {
            Cow::Borrowed(_) => println!("{s:?}: no allocation needed"),
            Cow::Owned(owned) => println!("{s:?}: allocated {owned:?}"),
        }
    }
}
```

- Pattern-matching on the `Cow` directly (as done here) lets you inspect which path was taken — useful for logging, metrics, or assertions in tests, though ordinary consumers of the `Cow` typically just use it via `Deref` without caring.
- `Cow::Owned(owned)` binds `owned` by value here (no `ref` needed) because `normalize(s)` returns an owned `Cow<str>`, not a borrowed one — the pattern is matching directly against a value we already own, so a plain binding moves the inner `String` out with no borrow-checker conflict (see the Pattern Matching chapter for when `ref` actually is required).
- This pattern generalizes to any "might need to transform, might not" function: validation-and-fixup, escaping, path normalization, and similar text/slice processing are the classic use cases.

### What are similar stuff to this?

- **Always returning `String`/`Vec<T>` (owned)**: alike in being usable by every caller uniformly; differs because it *always* allocates, even when the input was already fine as-is — simpler API, strictly worse performance in the common "no change needed" case; prefer plain owned returns when allocation is cheap relative to the rest of the function, or when the "no change" case is rare enough not to matter.
- **Always returning `&str`/`&[T]` (borrowed)**: alike in being zero-cost when it works; differs because it's simply impossible when the function sometimes needs to construct genuinely new data — you can't return a reference to a `String` you just built and are about to drop; `Cow` exists precisely to bridge this gap where a single borrowed-only signature would be incorrect.
- **Generic `impl AsRef<str>` return (not directly expressible)**: alike in wanting flexibility in what's returned; differs because `AsRef` is normally used for *input* flexibility (accepting multiple types), not output — Rust doesn't have a direct "return one of several types" mechanism outside of enums (`Cow` being exactly a purpose-built enum for this specific borrowed-or-owned case) or `dyn`/`impl Trait`, neither of which fit this scenario as cleanly.
- **`Clone`**: alike in both producing an owned value from a reference; differs because `Clone::clone` requires the owned type to equal the borrowed type, while `ToOwned::to_owned` (the trait `Cow` actually requires) allows them to differ, as with `str` -> `String`; every `Clone` type gets `ToOwned` for free, but `Cow` specifically needs `ToOwned`'s flexibility since its two variants are often different types.

## `to_mut`

### What is it?

`Cow::to_mut(&mut self) -> &mut <T as ToOwned>::Owned` returns a mutable reference to the owned data, **cloning into the `Owned` variant first if the `Cow` currently holds `Borrowed` data**. It solves the "I have a `Cow` and now need to mutate it" problem — the clone-on-write moment actually happens here, triggered lazily only if mutation is genuinely requested.

### How it works?

Calling `to_mut()` checks the current variant: if already `Owned`, it just returns `&mut` to the existing data (no cloning); if `Borrowed`, it clones the borrowed data into a new `Owned` value, replaces `self` with that variant, and returns a mutable reference into it.

```rust
use std::borrow::Cow;

fn append_suffix<'a>(mut value: Cow<'a, str>, suffix: &str) -> Cow<'a, str> {
    value.to_mut().push_str(suffix); // clones into Owned only if currently Borrowed
    value
}

fn main() {
    let borrowed: Cow<str> = Cow::Borrowed("hello");
    let result = append_suffix(borrowed, ", world");
    println!("{result}"); // "hello, world" — an allocation happened inside to_mut()

    let already_owned: Cow<str> = Cow::Owned(String::from("existing"));
    let result2 = append_suffix(already_owned, "!");
    println!("{result2}"); // "existing!" — to_mut() didn't need to clone, it was already Owned
}
```

- In the first call, `value` starts as `Cow::Borrowed("hello")`; `to_mut()` sees this, clones `"hello"` into a fresh `String`, converts `value` in-place to `Cow::Owned(that String)`, and returns `&mut String` pointing into it — *then* `push_str` mutates it.
- In the second call, `value` is already `Cow::Owned`, so `to_mut()` skips cloning entirely and just borrows the existing `String` mutably — this is the whole performance win of `Cow`: repeated mutation on an already-owned `Cow` never re-clones.
- The clone only happens **once**, at the first point of actual mutation — if you never call `to_mut()` (or `into_owned()`) on a `Borrowed` `Cow`, no allocation ever occurs for that value's lifetime.

This laziness is the essential property — contrast a naive "always clone up front" version:

```rust
use std::borrow::Cow;

fn maybe_append<'a>(value: &mut Cow<'a, str>, extra: Option<&str>) {
    if let Some(extra) = extra {
        value.to_mut().push_str(extra); // only clones if we actually append something
    }
}

fn main() {
    let mut cow: Cow<str> = Cow::Borrowed("base");
    maybe_append(&mut cow, None); // no clone — condition wasn't met
    println!("{cow}"); // "base", still Borrowed internally

    maybe_append(&mut cow, Some("+extra")); // clone happens now, on demand
    println!("{cow}"); // "base+extra"
}
```

- If `extra` is `None`, `to_mut()` is never called, so `cow` remains `Cow::Borrowed` with zero allocations — this is exactly the scenario where `Cow` beats "always allocate a `String` defensively," because the mutation path is conditional and often skipped.

### What are similar stuff to this?

- **`Cow::into_owned`**: alike in both being ways to get owned, mutable-capable data out of a `Cow`; differs because `to_mut()` mutates the `Cow` *in place* and returns a reference (keeping the `Cow` itself around, now guaranteed `Owned`), while `into_owned()` consumes the `Cow` entirely and returns the owned value directly, discarding the `Cow` wrapper; prefer `to_mut()` when you need to keep working with the `Cow` type afterward, `into_owned()` when you're done with `Cow` and just want the final value.
- **`Clone::clone()` called unconditionally**: alike in producing owned data you can mutate; differs because plain `.clone()` on the borrowed data *always* clones regardless of whether mutation actually happens afterward, whereas `to_mut()`'s clone is conditional on the variant and only happens once per `Cow`; this unconditional-vs-lazy distinction is the entire reason `Cow` exists as a type rather than just cloning defensively.
- **`std::mem::replace`-based manual variant swapping**: alike in conceptually "promoting" borrowed data to owned; differs because that's exactly what `to_mut()` does internally, but hand-rolling it yourself (matching on the enum, cloning, replacing) is more error-prone and verbose than calling the provided method — there's no reason to reimplement this logic manually.

## `into_owned`

### What is it?

`Cow::into_owned(self) -> <T as ToOwned>::Owned` consumes the `Cow` and returns the fully owned form, cloning if the `Cow` was `Borrowed`, or just unwrapping if it was already `Owned`. It solves the "I'm done deferring the decision — give me a value with no lifetime tied to the original borrow" problem, typically at a boundary where the `Cow`'s borrowed lifetime can no longer be relied upon (returning from a function, storing in a longer-lived struct, sending across an API boundary).

### How it works?

```rust
use std::borrow::Cow;

fn shorten<'a>(input: &'a str, max_len: usize) -> Cow<'a, str> {
    if input.len() <= max_len {
        Cow::Borrowed(input)
    } else {
        Cow::Owned(format!("{}...", &input[..max_len]))
    }
}

struct Report {
    summary: String, // must be owned — no lifetime parameter on Report
}

fn build_report(text: &str) -> Report {
    let shortened: Cow<str> = shorten(text, 10);
    Report {
        summary: shortened.into_owned(), // clones only if `shortened` was Borrowed
    }
}

fn main() {
    let report = build_report("this is a fairly long piece of text");
    println!("{}", report.summary);
}
```

- `Report` has no lifetime parameter, so `summary: String` cannot hold a borrow — `into_owned()` is exactly the tool for converting a `Cow<'a, str>` (tied to `text`'s lifetime) into a `String` with no lifetime dependency at all, suitable for storing long-term.
- If `shortened` happened to be `Cow::Borrowed` (input was already short enough), `into_owned()` clones it into a new `String` at this point — this is the one unavoidable allocation in the "must decouple from the borrow" case, but note it's paid *only here*, not throughout the earlier `shorten()` logic.
- If `shortened` was already `Cow::Owned` (already an owned `String` from the `format!` branch), `into_owned()` just returns that `String` directly with no additional clone — you never pay twice.

The general pattern: keep data as `Cow` for as long as possible through a call chain (deferring the clone-or-not decision), and only call `into_owned()` at the final point where an owned, lifetime-free value is truly required.

```rust
use std::borrow::Cow;

fn process<'a>(input: &'a str) -> String {
    let step1: Cow<str> = if input.trim() != input {
        Cow::Owned(input.trim().to_string())
    } else {
        Cow::Borrowed(input)
    };

    let step2: Cow<str> = if step1.contains("bad") {
        Cow::Owned(step1.replace("bad", "good"))
    } else {
        step1
    };

    step2.into_owned() // exactly one clone happens across this whole pipeline, if any
}

fn main() {
    println!("{}", process("  this has bad words  "));
    println!("{}", process("this is fine"));
}
```

- Each intermediate step passes its `Cow` forward without forcing ownership — only the *last* line, `into_owned()`, actually commits to producing an owned `String`, and even then only clones if nothing along the way already produced an `Owned` variant.
- For `"this is fine"` (no trimming needed, no "bad" substring), `step1` and `step2` both stay `Cow::Borrowed` with zero allocations along the way — but the final `into_owned()` call still clones once, because the function's return type is `String`, which demands an owned value with no borrowed lifetime. The savings here come specifically from skipping the *intermediate* allocations at each step, not from avoiding the one allocation that the return type unavoidably requires.

### What are similar stuff to this?

- **`to_owned()` (from `ToOwned`, called directly on `&str`/`&[T]`)**: alike in producing the same kind of owned value (`String` from `&str`, `Vec<T>` from `&[T]`); differs because `.to_owned()` is called on a plain reference and *always* clones (there's no "maybe already owned" state to check), whereas `Cow::into_owned()` skips the clone when the `Cow` is already `Owned`; `Cow::into_owned()` is strictly the better choice whenever you already have a `Cow` in hand.
- **`Cow::to_mut()`**: alike in both being ways to obtain owned/mutable access; differs because `to_mut()` keeps the `Cow` wrapper alive and returns a reference into it (for continued in-place mutation), while `into_owned()` fully unwraps and discards the `Cow`, giving you the bare `Owned` type by value; use `to_mut()` mid-pipeline when more `Cow`-aware processing follows, `into_owned()` at the true endpoint.
- **`Into<String>`/`From<&str> for String`**: alike in also converting borrowed string data into owned; differs because these are generic conversion traits with no "already owned, skip the clone" optimization path — converting a `&str` via `.into()` always allocates a new `String`; `Cow::into_owned()` is specifically better when a `Cow` might already be holding the owned form.

## When clone-on-write helps

### What is it?

Clone-on-write is a *performance and API-ergonomics* pattern, not a correctness requirement — `Cow` helps specifically when a function's common-case output is unmodified input, but it occasionally needs to compute a real transformation, and both cases need to be expressible under one return type without paying an allocation in the common case.

### How it works?

The decision to reach for `Cow` comes down to three questions: (1) does the function sometimes return its input unchanged, (2) is that "unchanged" case common enough to matter for performance, and (3) does the caller need a uniform type regardless of which path was taken. If all three are true, `Cow` is usually a net win.

```rust
use std::borrow::Cow;

// Good fit: most inputs need no escaping, so most calls are free.
fn html_escape(input: &str) -> Cow<str> {
    if !input.contains(['<', '>', '&']) {
        return Cow::Borrowed(input);
    }
    let mut out = String::with_capacity(input.len());
    for c in input.chars() {
        match c {
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '&' => out.push_str("&amp;"),
            other => out.push(other),
        }
    }
    Cow::Owned(out)
}

fn main() {
    let texts = ["plain text", "has <tags> & stuff"];
    for t in texts {
        println!("{}", html_escape(t));
    }
}
```

- In a real templating/rendering hot loop, the overwhelming majority of strings being escaped typically contain no special characters — `Cow` means those calls cost a branch and a pointer copy, not a full string allocation.
- Only strings that actually need transformation pay the allocation cost, which is exactly proportional to how much work is genuinely needed — this is the textbook case `Cow` was designed for, and it's the same technique `std`'s own `Path::to_string_lossy() -> Cow<str>` uses. Paths aren't guaranteed to be valid UTF-8 in the first place — on Unix, a path is really just an arbitrary sequence of bytes (minus `/` and the null byte) as far as the OS is concerned, so it can legally contain byte sequences that aren't valid UTF-8 at all. `to_string_lossy()` borrows directly when the path happens to already be valid UTF-8, and only allocates an owned, replacement-character-substituted `String` for the rarer case where it isn't.

Where `Cow` is usually **not** worth it:

```rust
// Poor fit: this function basically always needs to allocate/transform,
// so Cow adds API complexity (callers must handle both variants
// conceptually) with essentially no payoff.
fn reverse_words(input: &str) -> String {
    input.split_whitespace().rev().collect::<Vec<_>>().join(" ")
}
```

- `reverse_words` virtually always needs to build new output — there's no realistic "just return the input unchanged" fast path, so wrapping the return type in `Cow<str>` would only add ceremony (callers now deref or match instead of just using a `String`) without ever hitting the zero-allocation branch in practice.
- A good heuristic: if you can't articulate a common, realistic input for which the function would return `Cow::Borrowed`, don't reach for `Cow` — plain owned return types are simpler and just as fast in that case.

Another good-fit shape: functions taking `Cow` as a *parameter*, deferring the borrow-or-own decision to the caller:

```rust
use std::borrow::Cow;

fn log_message(msg: Cow<str>) {
    // Some paths call this with a cheap &str (Borrowed), others
    // with a computed String (Owned) — one function handles both
    // without an extra allocation for the common Borrowed case.
    println!("[LOG] {msg}");
}

fn main() {
    log_message(Cow::Borrowed("simple static message"));
    log_message(Cow::Owned(format!("dynamic message: {}", 42)));
}
```

- Accepting `Cow<str>` as a parameter (rather than `&str` or `String` alone, or worse, two overloaded functions) lets callers pass either a borrowed literal or a freshly computed `String` through the exact same function, with `Into<Cow<str>>` conversions (`"literal".into()`, `owned_string.into()`) making call sites ergonomic.
- This shape is common in logging/tracing-style APIs precisely because most call sites pass static string literals (free to wrap as `Borrowed`), while a minority construct dynamic messages (naturally `Owned`).

### What are similar stuff to this?

- **`Box<str>`/`Arc<str>` for reducing allocation overhead of many small immutable strings**: alike in being about optimizing string-handling costs; differs because these are about *storage* efficiency for immutable strings you already know you'll own (skipping `String`'s extra capacity field, or enabling cheap sharing), not about avoiding cloning altogether when the input might already be usable as-is; complementary rather than competing techniques — you might store a `Cow`'s eventual `Owned` output as a `Box<str>` for long-term storage.
- **Small-string-optimization (SSO) types from crates like `smartstring`/`compact_str`**: alike in reducing allocation costs for string handling; differs because SSO avoids heap allocation entirely for short strings by storing them inline, addressing a different cost (allocation *at all* for small data) than `Cow` addresses (allocation *conditionally*, based on whether transformation is needed); the two techniques can be combined (`Cow<CompactStr>`-style) for both benefits at once.
- **Returning `Result<T, E>` to signal "changed" vs. "unchanged"**: alike in also branching function output based on an internal condition; differs completely in purpose — `Result` communicates success/failure semantics to the caller (who must handle both explicitly), while `Cow` communicates a storage/ownership detail that callers can largely ignore thanks to `Deref`; don't reach for `Result` just to model "did this need to allocate," since that conflates an implementation detail with the function's actual success/failure contract.
