# Error Handling Patterns

Rust has no exceptions — errors are values, and the type system forces you to acknowledge them at every call site that can fail. `Result<T, E>` and the `?` operator are the mechanical foundation; everything else in this chapter (`From`/`Into` conversions, `thiserror`, `anyhow`, custom error enums, `eyre`) is about making that foundation ergonomic at scale, for both libraries (which need precise, matchable error types) and applications (which mostly just need to propagate and report errors well). This chapter covers all of it, with an eye toward when to reach for which tool.

## `Result<T, E>` and the `?` operator

### What is it?

`Result<T, E>` is an enum with two variants, `Ok(T)` and `Err(E)`, representing an operation that either succeeded with a value or failed with an error — the core, universal vocabulary for fallible operations in Rust, used instead of exceptions or sentinel/null-like error signaling. The `?` operator is syntactic sugar for "return early with the error if this is `Err`, otherwise unwrap the `Ok` value," and it's what makes propagating `Result`s up a call chain not feel like manual, repetitive `match`ing at every step.

### How it works?

Without `?`, propagating an error means an explicit `match` (or `if let Err`) at every fallible call; `?` collapses that into a single postfix operator.

```rust
use std::num::ParseIntError;

fn parse_and_double_verbose(s: &str) -> Result<i32, ParseIntError> {
    let n = match s.parse::<i32>() {
        Ok(value) => value,
        Err(e) => return Err(e),
    };
    Ok(n * 2)
}

fn parse_and_double(s: &str) -> Result<i32, ParseIntError> {
    let n = s.parse::<i32>()?; // equivalent to the match above, far shorter
    Ok(n * 2)
}

fn parse_two(a: &str, b: &str) -> Result<i32, ParseIntError> {
    let x = a.parse::<i32>()?;
    let y = b.parse::<i32>()?;
    Ok(x + y)
}

fn main() {
    match parse_two("3", "4") {
        Ok(sum) => println!("sum: {sum}"),
        Err(e) => println!("error: {e}"),
    }
}
```

- `?` only works inside a function whose return type is itself `Result` (or another type implementing `std::ops::FromResidual`, notably `Option`) — this is enforced at compile time, so you can never accidentally use `?` in a context with nowhere for the early return to go.
- `?` doesn't just unwrap — it also *converts* the error type via `From::from` (covered next section), which is what lets you propagate errors of different concrete types through a chain of calls as long as they all convert into your function's declared `E`. Concretely, `expr?` desugars roughly to `match expr { Ok(v) => v, Err(e) => return Err(Into::into(e)) }` — that `Into::into(e)` call (equivalently, `From::from(e)` from the target type's side) is what runs on *every* `?`, even when the source and target error types are already identical, in which case it's just the identity conversion; the very first example in this chapter, `parse_and_double`, already has one `?` calling this conversion, it's just invisible there because `ParseIntError` converts into itself.
- `main` itself can return `Result<(), E>` where `E: Debug` (as of stable Rust), letting you use `?` directly in `main` too — the runtime prints the `Debug` representation of the error and exits with a nonzero code if `main` returns `Err`. For example, `fn main() -> Result<(), ParseIntError> { let n = "abc".parse::<i32>()?; println!("{n}"); Ok(()) }` prints this to stderr and exits with status 1, with no `println!` output at all since the `?` returns before reaching it:

  ```text
  Error: ParseIntError { kind: InvalidDigit }
  ```

- `println!` output would appear before this if the function got that far — the terminal output above is specifically what you see when `main` returns `Err` *before* producing any of its own output, which is the common case for a failure near the start of a program.
- `?` on `Option<T>` behaves analogously (`None` short-circuits a `None` return) — useful for chains of "this might not exist" lookups in a function that itself returns `Option`.

> **Where to find the panic-vs-`Result` decision:** now that you've seen `Result` and `?` in action, the natural next question is *when* to use them versus `panic!`. That guidance is covered in full at the end of this chapter (see "`eyre` (conceptually) and when to panic vs. return `Result`"), once you've also seen custom error types and `thiserror`/`anyhow` — but the short version, worth internalizing right away, is: **panic for bugs, return `Result` for expected failure conditions a caller might legitimately trigger.**

### What are similar stuff to this?

- **Exceptions (Java/Python/C++)**: alike in the goal (signal and propagate failure); differs fundamentally because exceptions are an invisible, out-of-band control flow path (a function's signature doesn't have to declare what it throws, in most of those languages) — `Result` is visible in the type signature, checked exhaustively by the compiler, and can never be "silently uncaught" the way an exception can propagate past a forgotten catch block.
- **`panic!`**: alike in both being ways something can go wrong; differs categorically — `Result`/`?` is for *expected, recoverable* failure conditions callers should handle (a file not existing, invalid user input), while `panic!` is for *bugs* / unrecoverable invariant violations where continuing would be unsound or meaningless (see the "when to panic vs. return Result" guidance later in this chapter).
- **C's return-code + `errno` convention**: alike in being value-based, explicit error signaling; differs because C's convention is a *convention*, not enforced by the type system (nothing stops you from ignoring a return code), while `Result` is a real type the compiler forces you to at least acknowledge (via `#[must_use]`, covered below) — a huge ergonomic and safety upgrade over the same basic idea.
- **`Option<T>`**: alike in being another "possibly nothing here" wrapper, and sharing `?`'s short-circuiting behavior; differs semantically — `Option` communicates *absence* with no explanation, `Result` communicates *failure* with a reason (the `E`); use `Option` when there's nothing meaningful to say about *why* something is missing, `Result` the moment callers might want to know why or act differently based on the failure kind.

## `From`/`Into` for error conversion

### What is it?

`From<T> for E` lets you define how one error type converts into another, and `?` automatically calls that conversion via `Into` whenever the error type returned by an expression doesn't already match the function's declared error type. This is the mechanism that lets a function return one unified error type while calling into several libraries that each have their own, different error types — without manual `.map_err(...)` at every single call site.

### How it works?

Implement `From<SourceError> for YourError` once per source error type, and every `?` in scope that produces a `SourceError` inside a function returning `Result<_, YourError>` will convert automatically.

```rust
use std::fmt;
use std::num::ParseIntError;

#[derive(Debug)]
enum ConfigError {
    Parse(ParseIntError),
    Missing(String),
}

impl fmt::Display for ConfigError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            ConfigError::Parse(e) => write!(f, "failed to parse config value: {e}"),
            ConfigError::Missing(key) => write!(f, "missing config key: {key}"),
        }
    }
}

impl std::error::Error for ConfigError {}

// This is exactly what `?` needs to convert ParseIntError -> ConfigError.
impl From<ParseIntError> for ConfigError {
    fn from(e: ParseIntError) -> Self {
        ConfigError::Parse(e)
    }
}

fn load_port(raw: Option<&str>) -> Result<u16, ConfigError> {
    let raw = raw.ok_or_else(|| ConfigError::Missing("port".to_string()))?;
    let port = raw.parse::<u16>()?; // ParseIntError auto-converts via From
    Ok(port)
}
```

- `raw.parse::<u16>()?` produces a `ParseIntError` on failure, but the function's declared return type is `Result<u16, ConfigError>` — `?` bridges the gap by calling `ConfigError::from(parse_error)` automatically, because we implemented `From<ParseIntError> for ConfigError`.
- This scales: as `load_port` grows to call into more fallible operations with different error types, you add one `impl From<...>` per source error type, and every `?` site involving that source type gets the conversion for free, with no repeated boilerplate at each call site.
- `Into` is the flip side of the same coin (`impl Into<B> for A` is automatically available whenever `impl From<A> for B` exists) — `?` technically calls `Into::into` under the hood, but you almost always implement the `From` direction since it's more natural to write ("this is how a `ParseIntError` becomes a `ConfigError`").
- This is also exactly the mechanism `thiserror`'s `#[from]` attribute automates (see below) — understanding this manual version first makes `thiserror`'s generated code far less mysterious.

### What are similar stuff to this?

- **`.map_err(|e| ...)`**: alike in also converting an error type inline; differs because `map_err` is an explicit, per-call-site transformation you write every time, while a `From` impl is written once and then applies automatically via `?` everywhere in scope — prefer `From` for conversions you'll need repeatedly, and `map_err` for one-off, call-site-specific error wrapping (e.g., adding context that's only relevant at that particular call).
- **`TryFrom`/`TryInto`**: alike in being part of the same conversion-trait family; differs because `TryFrom` is for *fallible* value conversions (e.g., `i64` to `i32`, which might not fit) unrelated to error-type unification — don't confuse "converting an error type via `From`" with "converting a value that might fail via `TryFrom`," even though both appear in error-handling-adjacent code.
- **`anyhow::Error`'s blanket conversion**: alike in also letting `?` absorb many different error types into one; differs because `anyhow::Error` achieves this via a blanket `impl<E: std::error::Error> From<E> for anyhow::Error` rather than per-type impls you write — the trade-off is you lose the ability to `match` on which specific error occurred (covered later in this chapter), gaining convenience in exchange.

## Custom error enums

### What is it?

A custom error enum is a hand-written `enum` with one variant per distinct failure mode a function or module can produce, giving callers a concrete, matchable type they can inspect and branch on — the idiomatic pattern for **library** code, where callers genuinely need to distinguish "file not found" from "permission denied" from "invalid format" and react differently to each.

### How it works?

Each variant typically carries whatever data is relevant to that specific failure, and the type implements `Display` (for human-readable messages) and `std::error::Error` (the standard trait tying it into the broader error ecosystem, including `?`, `Box<dyn Error>`, and error-reporting tools).

```rust
use std::fmt;

#[derive(Debug)]
pub enum DatabaseError {
    ConnectionFailed { host: String, reason: String },
    QueryTimeout { seconds: u64 },
    RecordNotFound { id: u64 },
}

impl fmt::Display for DatabaseError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            DatabaseError::ConnectionFailed { host, reason } => {
                write!(f, "failed to connect to {host}: {reason}")
            }
            DatabaseError::QueryTimeout { seconds } => {
                write!(f, "query timed out after {seconds}s")
            }
            DatabaseError::RecordNotFound { id } => {
                write!(f, "no record found with id {id}")
            }
        }
    }
}

impl std::error::Error for DatabaseError {}

fn handle(err: DatabaseError) {
    // Callers can match on the specific failure and react differently —
    // this is the entire point of a custom enum over a generic error type.
    match err {
        DatabaseError::RecordNotFound { .. } => println!("returning default value"),
        DatabaseError::QueryTimeout { .. } => println!("retrying..."),
        DatabaseError::ConnectionFailed { .. } => println!("failing fast"),
    }
}
```

- The whole value proposition over a generic `Box<dyn Error>` or string-based error is right here in `handle`: a caller can `match` and take genuinely different action per failure mode, which is impossible (without downcasting) if all you handed them was an opaque, type-erased error.
- `#[derive(Debug)]` plus a manual `Display` impl plus `impl Error for X {}` (with an empty body, since `Error`'s only required nothing beyond `Debug + Display` in the common case) is the standard, minimum-boilerplate shape for a hand-written error type — and it's exactly what `thiserror` generates for you automatically, covered next.
- Struct-style enum variants (`ConnectionFailed { host, reason }`) are preferred over tuple variants once you have more than one field, purely for readability at both the definition and the `match` site — `ConnectionFailed(String, String)` forces readers to remember field order.
- This is the recommended default for **public library APIs**: callers of a library crate benefit enormously from being able to match on specific failure modes, which is precisely what makes custom enums (or `thiserror`-generated equivalents) the standard recommendation over `anyhow`-style opaque errors at a library's public boundary.

### What are similar stuff to this?

- **`thiserror`-derived enums**: alike in being the exact same *shape* of type (an enum implementing `Error` + `Display`); differs only in *how* the boilerplate is produced — `thiserror`'s `#[derive(Error)]` generates the `Display` and `Error` impls from attributes instead of you writing them by hand; there's no runtime behavioral difference, purely a boilerplate-reduction tool (see below).
- **String-based errors (`Result<T, String>`)**: alike in being simple to reach for; differs because a `String` carries no structure a caller can match on — only a human-readable message; acceptable for quick scripts or truly unrecoverable internal errors, but a poor choice for any library boundary where callers might want to branch on failure kind.
- **HTTP status codes / gRPC status codes**: alike in also being a fixed enumeration of failure categories a caller can branch on; differs because those are cross-*process*, wire-protocol-level error taxonomies (standardized across languages), while a custom Rust error enum is in-process and specific to your crate's domain — many services map their internal custom error enum *onto* an HTTP/gRPC status code at the API boundary, showing how the two concerns compose rather than compete.

## `thiserror`

### What is it?

`thiserror` is a derive-macro crate that generates the `Display` and `std::error::Error` boilerplate for a custom error enum (or struct) from declarative attributes, removing the repetitive hand-written `impl fmt::Display` and `impl Error` blocks from the previous section while producing the exact same kind of concrete, matchable error type. It's the de facto standard choice for **library** error types specifically because it produces zero runtime overhead and a fully concrete type, unlike `anyhow` (covered next), which trades that concreteness for convenience.

### How it works?

Add it as a dependency first:

```toml
# Cargo.toml
[dependencies]
thiserror = "2"
```

`#[derive(thiserror::Error)]` plus per-variant `#[error("...")]` message templates (which can interpolate fields) and optional `#[from]` / `#[source]` attributes for automatic conversions and error-chain linkage.

```rust
use thiserror::Error;

#[derive(Error, Debug)]
pub enum ConfigError {
    #[error("missing config key: {0}")]
    Missing(String),

    #[error("failed to parse config value")]
    Parse(#[from] std::num::ParseIntError),

    #[error("io error while reading config")]
    Io(#[from] std::io::Error),
}

fn load_port(raw: Option<&str>) -> Result<u16, ConfigError> {
    let raw = raw.ok_or_else(|| ConfigError::Missing("port".to_string()))?;
    let port = raw.parse::<u16>()?; // #[from] generates the From impl automatically
    Ok(port)
}
```

- This is the exact same public API and matching behavior as the hand-written `ConfigError` from the previous section's `From` example — `thiserror` is purely a code-generation convenience, it introduces no new runtime concept.
- `#[error("...")]`'s message string can interpolate fields by position (`{0}`) or name (for named-field variants), generating the `Display` impl automatically — equivalent to the `write!` calls you'd otherwise hand-write per variant.
- `#[from]` on a variant's field does two things at once: it generates the `From<SourceType> for ConfigError` impl (so `?` auto-converts, exactly like the manual example earlier), *and* it implies that field is the `source()` of the error for `std::error::Error::source`, enabling error-chain traversal (useful for logging/reporting tools that want to print "caused by: ...caused by: ..." chains).
- `thiserror` compiles down to essentially the exact hand-written code shown in the custom-enum section — there's no hidden runtime cost, which is why it's recommended unconditionally for library error types instead of writing the boilerplate by hand.

### What are similar stuff to this?

- **Hand-written error enums (previous section)**: alike in the end result — differs purely in who writes the boilerplate (you vs. the derive macro); once you understand the manual pattern, `thiserror` is simply "don't write this by hand," with no conceptual difference.
- **`anyhow`**: alike in both being extremely popular error-handling crates; differs completely in intent — `thiserror` produces *concrete*, matchable types (for libraries), `anyhow` produces one *opaque*, type-erased container (for applications) — they're frequently used together in the same codebase, `thiserror` at library boundaries, `anyhow` in the application code that consumes several libraries.
- **`displaydoc`**: alike in also generating `Display` from an attribute-annotated enum; differs by *only* generating `Display` (not the full `Error` impl or `#[from]`/`#[source]` machinery) — a narrower tool, occasionally combined with manually written `Error` impls when you want `thiserror`'s message templating without its opinions on `source`/`from`.

## `anyhow`

### What is it?

`anyhow` provides a single, type-erased `anyhow::Error` type (plus the `anyhow!` macro and a `Context` trait) designed for **application** code — code that mostly just needs to propagate errors up to a top-level handler (which logs them or exits) and doesn't need to `match` on specific failure variants. It exists because writing a bespoke error enum for every internal function in an application (as opposed to a published library) is often pure overhead with no payoff, since nothing downstream ever pattern-matches on it.

### How it works?

Add it as a dependency first:

```toml
# Cargo.toml
[dependencies]
anyhow = "1"
```

`anyhow::Result<T>` is a type alias for `Result<T, anyhow::Error>`; any error type implementing `std::error::Error` (which includes ones from `thiserror`, and virtually everything in the ecosystem) converts into `anyhow::Error` automatically via `?`, and `.context(...)` lets you attach human-readable, layered context as the error propagates.

```rust
use anyhow::{Context, Result, anyhow};

fn read_config(path: &str) -> Result<String> {
    std::fs::read_to_string(path)
        .with_context(|| format!("failed to read config file at {path}"))
}

fn parse_port(raw: &str) -> Result<u16> {
    raw.trim()
        .parse::<u16>()
        .with_context(|| format!("invalid port value: {raw:?}"))
}

fn startup(path: &str) -> Result<u16> {
    let contents = read_config(path)?;
    if contents.is_empty() {
        return Err(anyhow!("config file at {path} is empty"));
    }
    parse_port(&contents)
}

fn main() {
    if let Err(e) = startup("config.txt") {
        eprintln!("Error: {e:#}"); // {:#} prints the full context chain
        std::process::exit(1);
    }
}
```

- `.with_context(...)` wraps the original error (a `std::io::Error` or `ParseIntError` here, neither of which `startup` had to know about ahead of time) with an additional, human-readable layer — printing with `{:#}` shows the *whole chain*, e.g. "invalid port value: ... caused by: invalid digit found in string," which is enormously more useful for debugging than either error alone.
- `anyhow!("...")` is the equivalent of `format!`, but produces an `anyhow::Error` directly for ad hoc failure cases that don't correspond to any existing error type — the application-code analogue of a custom enum's simplest variant.
- The cost of `anyhow::Error`'s convenience is that callers of `startup` cannot `match` on *why* it failed the way they could with a custom enum — this is a deliberate, acceptable trade-off in application/binary code, where the only thing that happens with an error is "log it and exit" or "log it and retry," never "branch on the specific failure kind."
- `anyhow::Error` internally boxes the underlying error (roughly `Box<dyn Error + Send + Sync>` plus a backtrace and context chain), so it's a single, fixed-size, easy-to-store type regardless of how many different concrete error types actually flow through your application — this is exactly what makes it convenient to use as a blanket return type everywhere.
- That backtrace isn't captured by default at runtime, though — set the `RUST_BACKTRACE=1` environment variable (`RUST_BACKTRACE=1 cargo run`, or export it for the session) to have `anyhow::Error` actually capture and print one when you request it (e.g., via `{:?}` or a dedicated `.backtrace()` call); without it, `anyhow` skips the (non-trivial) cost of capturing a backtrace on every error, which matters on a hot error-creation path.

### What are similar stuff to this?

- **`thiserror`**: covered above — the standard library-vs-application split (`thiserror` for public, matchable library errors; `anyhow` for internal, "just propagate and log" application errors) is the most important practical guidance in this whole chapter.
- **`eyre`**: alike in being essentially a fork/reimagining of `anyhow` with the same core API shape (`eyre::Result`, `.wrap_err` instead of `.context`); differs by supporting a pluggable "error report" renderer (`color-eyre` for colorized, pretty-printed terminal error reports being the most popular) — choose `eyre` over `anyhow` specifically when you want customizable/prettier error output for end users (e.g., CLI tools), otherwise they're close to interchangeable.
- **`Box<dyn std::error::Error>`**: alike in also being a type-erased catch-all error type; differs because it's the plain standard-library primitive with none of `anyhow`'s ergonomics (`.context`, backtraces, the `anyhow!` macro, blanket `?` conversion niceties) — `anyhow::Error` is essentially "`Box<dyn Error>` with a much better API," and there's rarely a reason to hand-roll the boxed-trait-object version once `anyhow` is an option.

## `eyre` (conceptually) and when to panic vs. return `Result`

### What is it?

> This section covers two things: `eyre` itself, and — more important for your day-to-day Rust — the panic-vs-`Result` decision flagged earlier in this chapter. If you only read one paragraph of this section, make it the panic-vs-`Result` guidance below.

`eyre` mirrors `anyhow`'s API almost exactly (an opaque `eyre::Report`/`Result` type, `.wrap_err` context, blanket conversion from any `std::error::Error`) but decouples the error *type* from the error *report format*, letting you (or a downstream consumer of your binary) plug in a custom renderer — most commonly `color-eyre`, which produces colorized, structured terminal output including source spans and suggestions. Separately, and just as important for writing idiomatic Rust: knowing *when* to reach for `Result` at all versus `panic!` is a design decision every function author has to make, and it's worth treating as its own topic here.

### How it works?

`eyre` usage is close to line-for-line identical to `anyhow`; the difference shows up in setup (installing a report handler) and in the final rendered output, not in your day-to-day `?`/`.wrap_err` code.

```rust
use eyre::{Result, WrapErr};

fn read_config(path: &str) -> Result<String> {
    std::fs::read_to_string(path).wrap_err_with(|| format!("failed to read {path}"))
}

fn main() -> Result<()> {
    // color_eyre::install()?; // sets up the pretty report handler, typically once in main
    let _contents = read_config("config.txt")?;
    Ok(())
}
```

The panic-vs-`Result` decision, illustrated by contrast:

```rust
fn get_config_value(map: &std::collections::HashMap<String, String>, key: &str) -> Option<String> {
    // Absence is an expected, everyday outcome here — Option, not a panic.
    map.get(key).cloned()
}

fn get_first_element(slice: &[i32]) -> i32 {
    // A genuinely *impossible* precondition violation for this function's
    // contract (documented: "caller must pass a non-empty slice") is a
    // reasonable candidate for a panic, since it signals a caller bug,
    // not a recoverable runtime condition.
    assert!(!slice.is_empty(), "get_first_element requires a non-empty slice");
    slice[0]
}

fn divide(a: f64, b: f64) -> Result<f64, &'static str> {
    // A condition an external caller can trivially trigger with normal
    // input (dividing by a user-supplied zero) should be a Result, not a panic.
    if b == 0.0 {
        return Err("division by zero");
    }
    Ok(a / b)
}
```

- The general rule of thumb: **panic for bugs (broken invariants, violated preconditions that are the *caller's* fault and always avoidable), return `Result` for expected failure modes (bad input, missing files, network errors) that a caller might legitimately trigger and want to handle gracefully.**
- Library code should almost never panic on bad *input* — a library that panics when handed malformed user data takes the choice of "how to handle this" away from its caller entirely; that's the `Result`-returning `divide` pattern, not the `assert!`-based one.
- `assert!`/`debug_assert!`/`unreachable!` remain the right tool for encoding invariants the *author* is claiming are always true given correct usage — the same category discussed as "preconditions" in the [Unsafe Rust](./unsafe.md) chapter, just at the safe-Rust logic-error level instead of the memory-safety level.
- `#[must_use]` on `Result`-returning functions (which the compiler applies automatically to `Result` itself) is what turns "silently ignored the error" into a compiler warning — a small but important safety net that string/code-based error conventions in other languages typically lack entirely.

### What are similar stuff to this?

- **`anyhow`**: covered above — nearly identical API, the practical choice between them mostly comes down to whether you want `eyre`'s pluggable, prettier report rendering (common in user-facing CLIs) versus `anyhow`'s slightly larger ecosystem footprint and default simplicity.
- **`unwrap()`/`expect()`**: alike to panicking in producing an abrupt, unrecoverable termination on `Err`/`None`; differs from a deliberate `panic!`/`assert!` in that `unwrap`/`expect` are usually a sign of *deferred* error handling (prototyping, tests, or "this genuinely cannot fail here and I've verified it") rather than an intentional invariant check — `expect("reason")` is strongly preferred over bare `unwrap()` in real code specifically because it documents *why* the author believed the failure was impossible.
- **`catch_unwind`**: alike in being related to panics; differs because it's about *containing* an unwinding panic at a specific boundary (commonly FFI, see the [FFI](./ffi.md) chapter, or thread pool workers) rather than a decision about whether to panic in the first place — it's a defensive backstop, not a substitute for choosing `Result` where `Result` is the right design.
