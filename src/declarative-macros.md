# Declarative Macros

Declarative macros (`macro_rules!`) let you write code that writes code, matching patterns of token trees against rules and expanding into new syntax at compile time — without the general-purpose Turing-complete machinery of procedural macros. They're the mechanism behind `vec!`, `println!`, `matches!`, and most of the macro-shaped conveniences you use daily. This chapter covers `macro_rules!` syntax, macro hygiene, fragment specifiers, the "token-tree muncher" recursion pattern, and `$crate`.

## `macro_rules!` basics

### What is it?

`macro_rules!` is Rust's built-in, pattern-matching macro system: you define one or more *rules*, each a pattern (a "matcher") paired with an expansion (a "transcriber"), and invoking the macro tries each rule in order until one matches, then substitutes the expansion. You reach for it whenever you find yourself wanting to abstract over *syntax* itself — repeating a structural shape of code with small variations — in situations a plain function can't express because a function can't take "an arbitrary number of comma-separated expressions" or "a type name" as an argument.

### How it works?

A macro definition is a set of `(matcher) => { transcriber };` rules. The matcher uses a mix of literal tokens and `$name:fragment_specifier` captures.

```rust
macro_rules! square {
    ($x:expr) => {
        $x * $x
    };
}

macro_rules! max {
    ($a:expr, $b:expr) => {
        if $a > $b { $a } else { $b }
    };
}

macro_rules! print_all {
    () => {}; // base case: no arguments
    ($first:expr $(, $rest:expr)*) => {
        println!("{}", $first);
        print_all!($($rest),*);
    };
}

fn demo() {
    let s = square!(5);
    println!("{s}"); // 25

    let m = max!(3, 7);
    println!("{m}"); // 7

    print_all!("a", "b", "c"); // prints a, b, c on separate lines
}
```

- Each rule is tried top-to-bottom, and the *first* matcher that matches the invocation's tokens is used — order matters, and this is exactly how `print_all!`'s recursion terminates (the empty-args rule only matches when there's truly nothing left).
- `$x:expr` captures an entire expression as a single, opaque unit — the macro expander doesn't let you pick it apart token-by-token afterward; it's inserted into the expansion exactly as parsed, which is why `square!(1 + 2)` correctly expands to `(1 + 2) * (1 + 2)`-equivalent behavior (`expr` fragments are automatically parenthesized when substituted, precisely to avoid operator-precedence bugs). To see exactly what that protection buys you, imagine `square!`'s transcriber had been written to do naive textual substitution *without* that automatic parenthesization — `$x * $x` substituting `1 + 2` directly as text would produce `1 + 2 * 1 + 2`, which (by normal operator precedence) evaluates to `1 + 2 + 2 = 5`, not `9`. `macro_rules!` never actually does this — the automatic parenthesization around `expr` captures is exactly what prevents it — but it's the classic C-preprocessor-macro bug this design sidesteps entirely.
- `$(, $rest:expr)*` is a repetition — `$(...)*` matches zero or more repetitions of the inner pattern, with `,` as a required separator between them; this is the fundamental building block for "macro that takes a variable number of arguments," mirroring `vec![1, 2, 3]`'s own definition.
- Macros must be defined (or imported via `use`) *before* they're invoked in the normal top-to-bottom module reading order that `macro_rules!` uses (textual scoping), which differs from how items like functions can be used before their definition appears later in the file.

### What are similar stuff to this?

- **Functions**: alike in "reusable, parameterized code"; differs because functions operate on *values* at runtime with a fixed arity and fully type-checked signature, while macros operate on *syntax* at compile time with flexible arity and no type checking until after expansion — prefer a function whenever it can express what you need, since macros are harder to debug, document, and reason about.
- **Generics**: alike in "write it once, use it for many shapes"; differs because generics abstract over *types* within one consistent piece of syntax, while macros abstract over the *syntax itself* — reach for generics when the variation is "which type," and macros when the variation is "which code structure" (e.g., a different number of arguments, a different set of derived impls).
- **Procedural macros**: alike in both being compile-time code generation; differs enormously in power and complexity — `macro_rules!` is pattern matching over token trees with a constrained, declarative syntax, while proc macros are arbitrary Rust functions operating on token streams, letting you parse, analyze, and emit essentially anything (see [Procedural Macros](./procedural-macros.md)); prefer declarative macros when a matching-and-substitution model is sufficient, since they need no extra crate, no `syn`/`quote`, and compile faster.
- **C preprocessor macros (`#define`)**: alike in the surface idea (text/token substitution before "real" compilation); differs enormously in safety — C macros are naive textual substitution with no hygiene and no fragment-type awareness (leading to classic bugs like unparenthesized macro arguments breaking precedence), while `macro_rules!` operates on token trees, respects fragment boundaries, and enforces hygiene automatically.

## Fragment specifiers

### What is it?

A fragment specifier is the `:kind` part of a macro pattern variable (`$x:expr`, `$t:ty`, `$p:pat`) that tells the macro parser what *grammatical category* of Rust syntax to parse at that position — not just "grab some tokens," but "parse exactly one valid expression / type / pattern / etc., and treat it as an indivisible unit." Fragment specifiers exist because macro matching happens before full parsing of the invocation's contents, and the specifier is how the matcher knows where one capture ends and the literal tokens (or next capture) begin.

### How it works?

The full menu of fragment specifiers, with the ones you'll use constantly highlighted:

```rust
macro_rules! demo_fragments {
    (expr: $e:expr) => { println!("expr: {}", $e) };       // an expression
}

macro_rules! make_struct {
    ($name:ident { $($field:ident : $ty:ty),* $(,)? }) => {
        struct $name {
            $($field: $ty,)*
        }
    };
}

make_struct!(Point { x: f64, y: f64 });

fn demo() {
    demo_fragments!(expr: 1 + 2);
    let p = Point { x: 1.0, y: 2.0 };
    println!("{}, {}", p.x, p.y);
}
```

- The fragment specifiers you'll actually reach for, one at a time:
  - `ident` — an identifier (`x`, `Point`)
  - `ty` — a type (`f64`, `Vec<u8>`)
  - `expr` — an expression
  - `pat` — a pattern (for use in `match` arms)
  - `block` — a `{ ... }` block
  - `stmt` — a statement
  - `path` — a module path (`std::collections::HashMap`)
  - `literal` — a literal
  - `vis` — a visibility modifier (`pub`, `pub(crate)`, or nothing)
  - `lifetime` — a lifetime (`'a`)
  - `tt` — a single token tree, the most general "anything" specifier (covered in more depth below)
- `$(,)?` is the standard idiom for "optionally allow a trailing comma" — a repetition of zero or one commas, used constantly in macros that accept comma-separated lists so callers can format them however they like.
- Once something is captured as a specific fragment kind (especially `expr`, `ty`, `pat`), it becomes an opaque AST node from the macro's perspective — you cannot later match sub-pieces of it in a nested macro call; this is a deliberate hygiene/stability boundary, and the usual workaround is to capture as the more granular `tt` if you need to inspect structure, at the cost of having to re-implement your own mini-parser via recursive `tt`-munching.
- The `tt` specifier is the escape hatch when no other specifier fits — it matches exactly one token or one bracketed group (`(...)`, `[...]`, `{...}`) as a single unit, and is the basis of the token-tree-muncher pattern covered below.

### What are similar stuff to this?

- **Proc-macro `TokenStream` + `syn` parsing**: alike in ultimately parsing Rust syntax into structured pieces; differs because fragment specifiers are a small, fixed, built-in vocabulary matched declaratively, while `syn` gives you a full, extensible, hand-written-Rust parser you can drive imperatively — reach for `syn` when you need to inspect or transform *inside* a captured fragment (e.g., iterate a struct's fields), something `macro_rules!` fundamentally cannot do once something is captured as `expr`/`ty`/etc.
- **Regex capture groups**: alike in the general shape ("name a piece of the input, use it later"); differs because fragment specifiers understand Rust grammar (an `expr` capture can't accidentally split a `2 * (3 + 4)` in the wrong place), whereas regex is purely textual and knows nothing about balanced parens or operator precedence.
- **Function parameter types**: alike in constraining "what's allowed here"; differs because a function parameter type constrains *values* (checked after macro expansion, during normal type checking), while a fragment specifier constrains *syntax shape* (checked during macro matching, before type checking even begins) — a `$x:expr` can accept any well-formed expression regardless of its eventual type; type errors in it only surface after expansion.

## Hygiene

### What is it?

Macro hygiene is the property that identifiers introduced *inside* a macro's expansion don't accidentally collide with identifiers at the macro's call site, and vice versa — even if both happen to use the same name. `macro_rules!` macros are hygienic by default with respect to local variables and labels, which is what makes them dramatically safer than C's textual `#define` macros; you care about this because it's the reason you can write a macro that introduces a temporary variable named `x` without any risk of shadowing a caller's own `x`. (A quick definition, since "labels" is easy to gloss over: a loop label is the `'name:` prefix you can attach to a `loop`, `while`, or `for` — as in `'outer: for i in 0..n { break 'outer; }` — letting `break`/`continue` target a specific enclosing loop instead of just the innermost one. Labels share the `'a`-style syntax with lifetimes but are a completely separate concept; hygiene protects a macro's own internal labels from colliding with a caller's, exactly the same way it protects local variable names.)

### How it works?

Each macro expansion gets its own "hygiene context" — think of it as an invisible tag attached to every identifier the macro *itself* wrote, distinguishing it from identifiers the *caller* wrote, even when the text is identical.

```rust
macro_rules! using_temp {
    ($val:expr) => {{
        let temp = $val * 2; // this `temp` is hygienically distinct...
        temp + 1
    }};
}

fn demo() {
    let temp = 100; // ...from this `temp`, even though both are named `temp`
    let result = using_temp!(5);
    println!("{temp}");   // still 100 — untouched by the macro's internal `temp`
    println!("{result}"); // 11
}
```

- Without hygiene, `using_temp!`'s internal `let temp = ...` would shadow the caller's `temp` for the rest of the scope — exactly the class of bug that made C macros notoriously dangerous (`#define SWAP(a, b) { int t = a; a = b; b = t; }` breaks the instant a caller has a variable named `t`).
- Hygiene applies to items and local bindings the macro introduces, but **arguments passed into the macro** (like `$val`) still refer to whatever the caller meant by them — hygiene protects the macro's *own* internal names, not the caller's expressions passed in.
- Hygiene is not perfect or absolute — it's specifically about avoiding *accidental* capture; a macro can still deliberately refer to something from the call site's scope if that's the intended design (e.g., a macro meant to define a method inside an `impl` block the caller is writing).
- Procedural macros have a different, generally *weaker* hygiene story by default (see [Procedural Macros](./procedural-macros.md)) — `quote!`-generated identifiers get a mix of call-site and def-site hygiene depending on how they're constructed, which is one of the real practical differences between the two macro systems.

### What are similar stuff to this?

- **C preprocessor macros**: alike in both being compile-time text/token substitution; differs starkly — C's `#define` is *unhygienic*, pure textual substitution with zero scoping awareness, which is precisely the problem Rust's hygiene system was designed to avoid; this is one of the most-cited reasons `macro_rules!` is considered fundamentally safer than `#define`.
- **Lexical scoping in general**: alike conceptually — both are about "which binding does this name resolve to"; differs because ordinary lexical scoping is a property of *where code is written*, while macro hygiene is a property of *which expansion introduced this specific identifier*, letting two syntactically-identical names written at "the same place" in the expanded output still resolve differently.
- **Scheme/Racket's `syntax-rules`**: alike in being the direct ancestor/inspiration for Rust's approach — pattern-matching, hygienic macros; differs mostly in surface syntax and the surrounding language's feature set, but the core hygiene guarantee (macro-introduced bindings don't capture call-site bindings) is the same foundational idea in both.

## `$crate`

### What is it?

`$crate` is a special macro metavariable that always resolves to the crate in which the macro was *defined*, regardless of which crate is invoking it. It exists to solve a specific, common problem: a macro's expansion often needs to refer to other items in its own defining crate (helper functions, types), but if it just wrote the plain path, that path would be resolved *relative to the caller's crate* once the macro is exported and used elsewhere, breaking as soon as anyone outside the defining crate invokes it.

### How it works?

Anywhere your macro's expansion needs to reference something from its own crate, write `$crate::path::to::item` instead of a bare path.

```rust
// Inside crate `my_utils`:
pub fn helper(x: i32) -> i32 {
    x + 1
}

#[macro_export]
macro_rules! do_thing {
    ($x:expr) => {
        $crate::helper($x) // resolves to `my_utils::helper` no matter who calls this
    };
}

// In a *different* crate that depends on `my_utils` and imports the macro:
// use my_utils::do_thing;
// fn main() {
//     let result = do_thing!(5); // expands using $crate = my_utils, correctly
// }
```

- Without `$crate`, writing `helper($x)` directly in the macro body would work fine when *tested inside `my_utils` itself*, but break the moment another crate imports and invokes `do_thing!`, because plain `helper` would then be looked up in the *caller's* crate, where it doesn't exist.
- `$crate` even correctly handles the case where the defining crate is the invoking crate too (i.e., using your own macro within the same crate that defines it) — it transparently resolves to the right thing either way, so you should use it unconditionally for any crate-internal reference inside an exported macro, never conditionally.
- `#[macro_export]` is what makes a `macro_rules!` macro visible outside its defining crate at all — mechanically, it does this by inserting the macro's name into the *crate root's* namespace, regardless of which module it was textually defined in (a macro defined deep inside `mod internal { mod detail { macro_rules! ... } }` still ends up reachable as `my_crate::do_thing`, not `my_crate::internal::detail::do_thing`, the moment it's marked `#[macro_export]`). That crate-root placement is exactly what lets a downstream crate reach it via `my_utils::do_thing!(...)` or pull it in with `use my_utils::do_thing;` — `$crate` is specifically relevant for macros marked this way, since purely-internal, unexported macros don't have this cross-crate resolution problem.
- This is the direct macro-system analogue of writing fully-qualified paths in generated code, and it's the single most common thing beginners forget when publishing their first macro-exporting crate — a macro that works in its own tests but breaks for downstream users is very often a missing-`$crate` bug.

### What are similar stuff to this?

- **`crate::` paths (regular, non-macro code)**: alike in both meaning "relative to a specific crate root"; differs because plain `crate::` always means "the crate this source file is compiled as part of," which is exactly the ambiguity `$crate` resolves for macros — a macro's expanded code is textually "in" the caller's crate but must still mean "the defining crate" for its own internal references.
- **Absolute paths with the crate's published name (`my_utils::helper`)**: alike in also being unambiguous; differs because hardcoding the crate name breaks if the crate is ever renamed (via `Cargo.toml`'s `package.rename` / dependency aliasing) or if the macro is used from *within* the defining crate itself (where the crate's own name isn't in scope the same way) — `$crate` handles both cases automatically, which is why it's preferred over hardcoding.
- **Procedural macro crate-referencing (`proc_macro_crate` / the `find_crate` pattern)**: alike in solving the exact same underlying problem (a macro needs to reliably reference its own support crate) for proc macros; differs in mechanism — proc macros don't get an automatic `$crate`-equivalent metavariable, so they typically rely on a crate like `proc-macro-crate` to look up the right path at expansion time, a more manual version of the same guarantee.

## Token-tree munchers (`tt` recursion)

### What is it?

A "token-tree muncher" is a recursive macro pattern that processes an input a piece at a time — matching and handling the first token(s), then recursively re-invoking itself on "the rest" — used when you need to parse or transform a sequence of tokens in a way no single fragment specifier or repetition pattern can express directly. It's the `macro_rules!` equivalent of writing a recursive-descent parser by hand, and it's how the declarative macro system achieves parsing power beyond simple repetition.

### How it works?

Each rule peels off a recognizable prefix, does something with it, and recurses on the remainder — until a base-case rule (usually "no tokens left") stops the recursion.

```rust
macro_rules! count_idents {
    () => { 0usize };
    ($head:ident $(, $tail:ident)*) => {
        1usize + count_idents!($($tail),*)
    };
}

macro_rules! build_map {
    ($map:expr;) => {}; // base case: nothing left to insert
    ($map:expr; $key:expr => $val:expr $(, $rest_key:expr => $rest_val:expr)* $(,)?) => {
        $map.insert($key, $val);
        build_map!($map; $($rest_key => $rest_val),*);
    };
}

fn demo() {
    let n = count_idents!(a, b, c, d);
    println!("{n}"); // 4

    let mut m = std::collections::HashMap::new();
    build_map!(m; "a" => 1, "b" => 2, "c" => 3);
    println!("{:?}", m.get("b")); // Some(2)
}
```

- `count_idents!` is the canonical minimal muncher: the recursive rule matches "at least one `ident`, then optionally more separated by commas," peels off exactly one (`$head`), and recurses on `$($tail),*` — the base case (`()`) is what makes the recursion terminate instead of matching forever.
- This pattern is how you implement things a single repetition (`$(...)*`) can't express alone — like accumulating a *running computation* (a count, nested structure, or state) across the elements rather than just substituting each one independently.
- Recursive `macro_rules!` macros have a real, enforced recursion limit (default 128 in recent compilers) — a muncher over a very long input, or a bug that fails to shrink the remaining tokens each step, will hit "recursion limit reached while expanding this macro," a common and initially confusing error for macro authors. If you've confirmed the input is just genuinely long rather than looking at an infinite-recursion bug, raise the limit crate-wide with an attribute at the top of your crate root (`main.rs`/`lib.rs`):

  ```rust
  #![recursion_limit = "256"]
  ```

  Treat raising the limit as a last resort after checking the muncher actually terminates — it's a real limit for a reason (a runaway recursive macro can make the compiler itself hang or exhaust memory during expansion), not just an arbitrary default to bump past.
- Because each recursive step is a fresh macro invocation with its own hygiene context, munchers compose fine with the hygiene guarantees discussed above — internal temporaries introduced at each recursion level won't collide with each other or the caller.

### What are similar stuff to this?

- **Recursive-descent parsers (hand-written)**: alike in the literal algorithmic shape — consume a prefix, recurse on the rest; differs because a hand-written parser operates on a data structure you fully control (tokens, an AST) with arbitrary logic, while a `tt` muncher is constrained to what `macro_rules!`'s matching and substitution can express, no arbitrary computation (no loops, no mutable accumulator variables — recursion *is* the only "loop").
- **`fold`/`reduce` over an iterator**: alike in "process a sequence, accumulate a result, one element affects the next"; differs because that's a runtime, value-level operation over an already-parsed, homogeneous collection, while a muncher operates at compile time over heterogeneous *syntax* before it's even fully parsed into values.
- **Procedural macros for the same task**: alike in solving equivalently hard parsing problems; differs because a proc macro can just... write normal iterative Rust code with a `syn` parser and a `Vec` accumulator, which is almost always easier to read and debug than an equivalent `tt`-muncher — munchers are the tool you reach for specifically when you want to stay in the `macro_rules!` world (no extra crate/build cost) but still need more than simple repetition.
