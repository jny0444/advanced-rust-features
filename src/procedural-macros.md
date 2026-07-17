# Procedural Macros

Procedural macros are ordinary Rust functions that run at compile time, take a stream of tokens as input, and produce a stream of tokens as output — full programmatic control over code generation, instead of `macro_rules!`'s declarative pattern matching. They're how `#[derive(Serialize)]`, `#[tokio::main]`, and `sqlx::query!` all work. This chapter covers the three kinds of proc macros, the `TokenStream` type they operate on, the `syn`/`quote` ecosystem conventionally used to write them, and how their hygiene story differs from declarative macros.

## The three kinds of procedural macros

### What is it?

There are exactly three flavors of procedural macro, distinguished by how they're invoked: **derive macros** (`#[derive(MyTrait)]`, generate additional code alongside an item without modifying it), **attribute macros** (`#[my_attr]`, can arbitrarily rewrite the item they're attached to), and **function-like macros** (`my_macro!(...)`, invoked like a declarative macro but with full procedural power over parsing). You reach for whichever shape matches how callers should invoke your macro — derive for "generate a trait impl from a struct's shape," attribute for "transform this whole item," function-like for "custom syntax that isn't tied to any particular item."

### How it works?

All three live in a crate with `proc-macro = true` in `Cargo.toml`, and each is a function tagged with the corresponding attribute, taking and returning `proc_macro::TokenStream`.

In practice this means a **two-crate layout**: your proc macro logic lives in its own small crate (conventionally named with a `-macros`/`-derive` suffix, e.g. `my_crate_macros`), and your main-facing crate (`my_crate`) depends on it and re-exports what it needs. A minimal version of the macro crate's `Cargo.toml`:

```toml
# my_crate_macros/Cargo.toml
[lib]
proc-macro = true

[dependencies]
syn = "2"
quote = "1"
```

`proc-macro = true` is what tells `rustc` "compile this crate specially, as a procedural macro provider, and make its `#[proc_macro_derive]`/`#[proc_macro_attribute]`/`#[proc_macro]` functions available to crates that depend on it" — it's a hard, non-optional requirement for any crate defining proc macros, which is why you'll see this two-crate split (a macro-only crate plus a "real" crate that uses it) throughout the ecosystem.

```rust
// In a crate with `proc-macro = true`:
use proc_macro::TokenStream;

#[proc_macro_derive(MyTrait)]
pub fn derive_my_trait(input: TokenStream) -> TokenStream {
    // parse `input` (the struct/enum this was applied to),
    // generate a `impl MyTrait for ...` block, return it as tokens
    input // placeholder — a real impl generates and returns new tokens
}

#[proc_macro_attribute]
pub fn my_attribute(attr: TokenStream, item: TokenStream) -> TokenStream {
    // `attr` is whatever's inside the parens: #[my_attribute(THIS)]
    // `item` is the whole item this attribute is attached to.
    // Return value REPLACES the original item entirely.
    item // placeholder — often the item is modified before being returned
}

#[proc_macro]
pub fn my_function_macro(input: TokenStream) -> TokenStream {
    // `input` is everything inside my_function_macro!( THIS )
    input // placeholder
}
```

```rust
// Usage from a consuming crate:
// #[derive(MyTrait)]
// struct Point { x: f64, y: f64 }
//
// #[my_attribute(some_config)]
// fn annotated() {}
//
// my_function_macro!(arbitrary tokens here);
```

- Derive macros are strictly additive from the compiler's point of view — they can only *add* new items (typically a trait impl), never modify the struct/enum they're attached to; if you need to change the original item itself, you need an attribute macro instead.
- Attribute macros are the most powerful of the three with respect to a single item: the returned `TokenStream` completely *replaces* whatever they're attached to, so a buggy attribute macro can make the annotated function or struct vanish entirely (replaced by nothing, if you return an empty stream) with no warning.
- Function-like macros (`#[proc_macro]`) look like `macro_rules!` invocations syntactically but have none of the pattern-matching constraints — you get the raw token stream and total freedom (and total responsibility) for parsing it.
- Every procedural macro crate must be its own separate crate (`proc-macro = true` in `Cargo.toml`) — this is a hard requirement of the compilation model, unlike declarative macros which live inline in any crate; this is the most common structural surprise for people writing their first proc macro.

### What are similar stuff to this?

- **`macro_rules!` declarative macros**: alike in both being compile-time code generation; differs because declarative macros are pattern-matching-based, defined inline in any crate, hygienic essentially "for free," and can't inspect a type's shape (fields, generics) — proc macros require a dedicated crate and external parsing (`syn`) but can do arbitrary analysis, which is exactly why `#[derive(...)]` (which needs to iterate a struct's fields) is only possible as a proc macro (see [Declarative Macros](./declarative-macros.md)).
- **Build scripts (`build.rs`)**: alike in running arbitrary code at build time to affect compilation; differs because a build script runs *before* `rustc` even starts compiling your crate's source (generating files, linking libraries, setting env vars), while a proc macro runs *during* compilation, directly transforming the token stream of the specific code it's attached to.
- **Compiler plugins (historical, pre-stabilization)**: alike in the underlying goal (compile-time code transformation with full programmatic power); differs because old-style compiler plugins hooked directly into unstable internal compiler APIs (and only worked on nightly), whereas today's stable proc macro system operates through the well-defined `TokenStream` boundary — proc macros are the stable, supported descendant of that older, unstable mechanism.
- **Language Server / IDE codegen (macro-adjacent tools like `cargo expand`)**: alike in also "producing code from code"; differs because these are external developer tools operating *outside* the compiler on already-written source, used to *inspect* what a macro expanded to, rather than a compilation-time mechanism itself — `cargo expand` is in fact the standard way to debug what your own proc macro actually generated.

## `TokenStream`

### What is it?

`proc_macro::TokenStream` is the fundamental data type procedural macros consume and produce: an opaque, ordered sequence of tokens (identifiers, punctuation, literals, and nested groups like `(...)`/`{...}`/`[...]`) representing a piece of Rust source, before it's been parsed into an AST. It's the "raw material" every proc macro operates on — your macro function's entire job is transforming one `TokenStream` into another.

### How it works?

`proc_macro::TokenStream` itself is deliberately minimal — you almost never manipulate it directly token-by-token in real code. Instead, the ecosystem convention is: parse it into a structured representation with `syn`, transform that structure with normal Rust code, then serialize it back with `quote`.

```rust
// Conceptual pipeline inside a real derive macro (using syn + quote):
use proc_macro::TokenStream;
use quote::quote;
use syn::{parse_macro_input, DeriveInput};

#[proc_macro_derive(Describe)]
pub fn derive_describe(input: TokenStream) -> TokenStream {
    // Step 1: parse the raw TokenStream into a structured `syn` AST node.
    let ast = parse_macro_input!(input as DeriveInput);
    let name = &ast.ident;

    // Step 2: generate new tokens using the `quote!` templating macro,
    // interpolating parsed data (`#name`) into a token template.
    let expanded = quote! {
        impl Describe for #name {
            fn describe() -> &'static str {
                stringify!(#name)
            }
        }
    };

    // Step 3: convert the `quote`-produced `proc_macro2::TokenStream`
    // back into the compiler-facing `proc_macro::TokenStream`.
    expanded.into()
}
```

- `proc_macro::TokenStream` only exists in the context of an active procedural macro invocation — it can't be constructed or manipulated outside that context, which is why the ecosystem almost universally works with `proc_macro2::TokenStream` internally (a fully usable, independent reimplementation) and only converts to/from `proc_macro::TokenStream` at the function boundary, enabling proc macro logic to be unit-tested outside a real compilation.
- `parse_macro_input!` is a `syn` convenience macro that parses the incoming stream and, on failure, automatically converts the parse error into a compiler error `TokenStream` (a `compile_error!` invocation) — proc macro authors rarely handle parse failures manually because of this.
- `quote!` is a templating macro: it looks like you're writing literal Rust code inside it, but `#name`-style interpolation splices in actual `syn` AST fragments (or any type implementing `quote::ToTokens`) — this is what makes writing proc macros feel close to writing the code you want to generate, rather than manually constructing token sequences.
- The three-step "parse, transform, quote" pipeline above is close to universal across real-world proc macros — the *analysis* logic (what you do with the parsed `DeriveInput`) is where all the actual macro-specific work happens; the parse and emit steps are largely boilerplate.

### What are similar stuff to this?

- **An AST (Abstract Syntax Tree)**: alike in both representing source code structurally; differs because a raw `TokenStream` is much flatter and less structured than a full AST — it just knows "these are the tokens, and how groups nest," with no concept of "this is a struct definition" or "this is a function call" until something (typically `syn`) parses it into that shape.
- **`syn::DeriveInput` / `syn::Item` / other `syn` types**: alike in representing parsed Rust code; differs because these are the *structured* representation one level up from `TokenStream` — you parse a `TokenStream` into a `syn` type specifically to get field names, generic parameters, attributes, etc. as addressable, typed data instead of an opaque token sequence.
- **`macro_rules!`'s implicit token matching**: alike in both fundamentally operating on token trees; differs because declarative macros match tokens *declaratively* against a pattern you write once, while proc macros hand you the raw `TokenStream` and require you to parse it *imperatively*, with full Rust code, however you choose.
- **Lexer output in a traditional compiler pipeline**: alike in being the token-level intermediate representation between raw source text and a parsed structure; differs in that a `TokenStream` already has balanced-group structure (nested `(...)`, `{...}`) built in, sitting slightly further along the pipeline than a flat lexer token list would.

## `syn` and `quote` (conceptually)

### What is it?

`syn` and `quote` are the de facto standard pair of crates for writing procedural macros: `syn` parses a `TokenStream` into richly-typed Rust syntax tree structures (structs, enums, functions, types, expressions — the actual Rust grammar), and `quote` does the reverse, letting you write Rust-code-shaped templates with `#variable` interpolation that get turned back into a `TokenStream`. Nearly every nontrivial proc macro in the ecosystem depends on both, to the point that they're considered part of the proc-macro "standard toolkit" even though they're not part of `std`.

### How it works?

`syn` gives you pattern-matchable Rust data types mirroring the language grammar; you write ordinary Rust logic (loops, matches, conditionals) over those types to decide what to generate, then hand the result to `quote!`.

A quick gloss on the `syn` types below before they show up in code: `DeriveInput` is the top-level parsed representation of "whatever item `#[derive(...)]` was attached to" (its name, generics, attributes, and its `data`); `Data` is an enum describing what *kind* of item that was — `Data::Struct`, `Data::Enum`, or `Data::Union`; and `Fields` (found inside a `Data::Struct`) is itself an enum distinguishing `Fields::Named` (`struct Foo { x: i32 }`), `Fields::Unnamed` (`struct Foo(i32)`), and `Fields::Unit` (`struct Foo;`) — exactly the field-shape information a derive macro typically needs to iterate over.

```rust
use syn::{Data, DeriveInput, Fields};
use quote::quote;

fn generate_field_names(ast: &DeriveInput) -> proc_macro2::TokenStream {
    let name = &ast.ident;

    // Pattern-match on the parsed struct's shape: is it a struct with
    // named fields? Extract each field's identifier.
    let field_names: Vec<_> = match &ast.data {
        Data::Struct(data_struct) => match &data_struct.fields {
            Fields::Named(fields) => fields
                .named
                .iter()
                .map(|f| f.ident.as_ref().unwrap())
                .collect(),
            _ => vec![],
        },
        _ => vec![],
    };

    let field_name_strings: Vec<_> = field_names.iter().map(|f| f.to_string()).collect();

    quote! {
        impl #name {
            fn field_names() -> Vec<&'static str> {
                vec![#(#field_name_strings),*]
            }
        }
    }
}
```

- `Data::Struct` / `Fields::Named` / etc. are `syn`'s typed representation of "what shape is this item" — this is precisely the analysis a `macro_rules!` macro could never do, since it has no way to introspect an arbitrary struct's field list at all.
- `quote!`'s `#(#field_name_strings),*` syntax is repetition-with-interpolation, directly analogous to `macro_rules!`'s `$(...)* ` repetitions — `quote` deliberately mirrors declarative macro repetition syntax so the mental model transfers.
- This function returns `proc_macro2::TokenStream`, not `proc_macro::TokenStream` — the convention (mentioned above) of working in the `proc_macro2` type throughout your logic, and only converting at the outermost `#[proc_macro_derive]` function boundary, is what allows this function to be called and unit-tested from a normal `#[test]`, entirely outside a real macro invocation.
- `syn` is feature-gated for performance — by default it only parses the syntax categories you enable via Cargo features (`derive`, `full`, etc.), so a derive-only macro crate can have a much smaller `syn` feature set (and faster compile times) than one parsing arbitrary expressions or whole files.

### What are similar stuff to this?

- **Hand-rolled `TokenStream` iteration**: alike in ultimately achieving the same result; differs because manually walking a `TokenStream`'s tokens (checking punctuation, grouping, etc.) is exactly the tedious, error-prone, unmaintainable work `syn` exists to replace — essentially nobody writes real proc macros without `syn` except as a learning exercise.
- **`darling`**: alike in also being a `syn`-adjacent parsing helper; differs by specializing specifically in parsing macro *attributes* (`#[my_macro(key = "value", flag)]`) into strongly-typed Rust structs via its own derive macro, layered on top of `syn` — reach for `darling` when your macro accepts complex, structured attribute arguments and you don't want to hand-parse them with raw `syn`.
- **`quote!` vs. building strings and `syn::parse_str`**: alike in both being ways to produce Rust code programmatically; differs because string-building is fragile (no token-level correctness, easy to produce invalid syntax, requires re-parsing text) while `quote!` operates at the token level the whole way, catching many mistakes (mismatched interpolation types) that string-based generation would only fail on far later.
- **Regular parser-combinator libraries (`nom`, `pest`) for a *different* grammar**: alike in the general technique (structured parsing into typed trees); differs because `syn` is specifically scoped to parsing *Rust's own grammar*, since that's the input a proc macro always receives — you'd use `nom`/`pest` if you were parsing some other custom language (e.g., inside a `proc_macro!` that accepts a DSL, you might use `syn` for the Rust-shaped outer parts and something else for a genuinely non-Rust inner syntax).

## Hygiene differences from declarative macros

### What is it?

> **Callout:** `quote!`'s default hygiene is the *opposite* of `macro_rules!`'s default. Declarative macros default to isolating a macro's own internal names from the caller (see the Declarative Macros chapter); `quote!`-generated code defaults to blending with the caller's scope instead. If you carry over the "macros protect me from their internals" intuition from `macro_rules!`, it will actively mislead you here.

Procedural macros have a fundamentally different, and generally *weaker*, hygiene story than `macro_rules!`: because a proc macro builds its output by constructing a `TokenStream` programmatically (often via `quote!`), the resulting identifiers' hygiene depends on *how* they were constructed, not on an automatic, uniform guarantee the way declarative macro expansion provides. Understanding this matters because it's a real, practical source of proc-macro bugs — generated code that "should" be invisible to the caller's scope can, in specific circumstances, actually collide.

### How it works?

`quote!`-generated identifiers get **call-site hygiene** by default for most purposes in stable proc macros — meaning they resolve names (like function/type paths) as if written at the macro's call site, which is actually the *opposite* default from `macro_rules!`'s hygienic local-variable behavior, and is a deliberate, necessary design choice so generated code can refer to things visible at the call site (the very struct being derived on, its fields, imports the caller has in scope).

```rust
// Conceptual: what a derive macro's quote! output actually needs.
use quote::quote;

fn generate(name: &syn::Ident) -> proc_macro2::TokenStream {
    quote! {
        impl std::fmt::Display for #name {
            fn fmt(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
                // `self` here must refer to the *caller's* instance —
                // call-site-style resolution is exactly what's wanted.
                write!(f, "{}", stringify!(#name))
            }
        }
    }
}
```

- If proc macro identifiers were fully hygienic the way `macro_rules!` locals are, this `impl` block's `self` and `#name` (referring to the actual struct the derive was applied to) wouldn't correctly bind to the caller's item — the whole point of a derive macro is to generate code that *does* interact with the call site's actual types and values, so full isolation would make derive macros useless.
- Where this bites: if your proc macro introduces a helper identifier (like a temporary variable inside a generated function body) using a plain, unhygienic name via `quote!`, it *can* collide with something the caller's code also defines, unlike the automatic protection `macro_rules!` gives local bindings — the common mitigation is generating deliberately obscure/prefixed names (`__my_macro_internal_temp`) or, where available, using `Span::mixed_site()` / hygiene-aware identifier construction to opt into stronger isolation for specific identifiers.
- `Span` (attached to every token in both `proc_macro` and `proc_macro2`) is the mechanism hygiene actually rides on under the hood — a `Span` carries both source-location information (for error messages) and hygiene context; proc macro authors mostly interact with this indirectly through `quote!`'s defaults, but library authors writing hygiene-sensitive macros do reach for spans explicitly (e.g., `Span::call_site()` vs. `Span::mixed_site()`) when they need to control it.
- This asymmetry — declarative macros hygienic-by-default for locals, proc macros call-site-by-default — is a genuine, easy-to-forget gotcha when moving from writing `macro_rules!` macros to proc macros; the mental model "macros protect my caller from my internals" does not transfer automatically.

### What are similar stuff to this?

- **`macro_rules!` hygiene**: covered in the [Declarative Macros](./declarative-macros.md) chapter — the direct point of comparison; the key difference to remember is *direction of default*: declarative macros default to isolating the macro's internals from the caller, procedural macros (via `quote!`) default to blending with the caller's scope, and each is the right default for what that macro system is typically used for.
- **Lexical vs. dynamic scoping (general PL theory)**: alike as a broader analogy — hygiene questions are fundamentally about "which binding does this name resolve to, given where it was *written* vs. where it's *used*"; differs because hygiene is specifically about compile-time, macro-expansion-time name resolution, not a runtime scoping model.
- **C++ template instantiation name lookup (two-phase lookup)**: alike in also having subtle, easy-to-misunderstand rules about which names resolve at definition time vs. instantiation time; differs in mechanism entirely (templates vs. token-stream macros) but the *category* of bug (a generated/templated piece of code accidentally resolving a name against the wrong scope) rhymes closely with proc-macro hygiene mistakes.

## Function-like, attribute, and derive macros in practice

### What is it?

Beyond the mechanical definitions above, each proc macro kind has a distinct *practical niche* in real codebases shaped by what it's good at: derive macros for trait-impl boilerplate driven by a type's shape, attribute macros for wrapping/rewriting a function or module's behavior, and function-like macros for embedding a custom mini-language or DSL. Recognizing which niche your problem fits is what tells you which kind to reach for.

### How it works?

Real-world, widely-used examples of each, and what makes them a good fit for that macro kind:

```rust
// Derive: generates a trait impl from the shape of a struct/enum.
// #[derive(serde::Serialize, serde::Deserialize)]
// struct Config { name: String, retries: u32 }

// Attribute: transforms the function it's attached to, often wrapping
// its body or changing its signature entirely.
// #[tokio::main]
// async fn main() { /* ... */ }
// (expands to a synchronous `fn main` that spins up a runtime and
// blocks on the async body — a full rewrite of the item)

// Function-like: a custom syntax, checked and expanded at compile time,
// not tied to decorating any particular item.
// let result = sqlx::query!("SELECT id, name FROM users WHERE id = $1", id);
// (parses SQL at compile time against a real schema, generating a
// strongly-typed result struct — impossible with declarative macros)
```

- `serde`'s derive macros are the textbook case for choosing *derive*: the generated code (a `Serialize`/`Deserialize` impl) is fundamentally *about* the struct's field shape, additive, and conceptually "just another trait impl" from the caller's point of view — exactly what derive macros are built for.
- `#[tokio::main]` is the textbook case for *attribute*: it needs to completely restructure the item (turning an `async fn main` into a sync one that bootstraps a runtime) — something a derive macro's additive-only model can't do.
- `sqlx::query!` is the textbook case for *function-like*: there's no "item" to attach an attribute to and no struct shape to derive from — it's a standalone expression position that needs entirely custom syntax (raw SQL text) and does real compile-time work (checking the query against a live/cached database schema).
- Choosing the wrong kind is a common design mistake: trying to force a "rewrite the whole function" behavior into a derive macro, or a "just add a trait impl" behavior into a heavyweight attribute macro, usually signals you should re-examine which of the three shapes actually matches your macro's real job.

Spot-the-difference, side by side:

| | Derive | Attribute | Function-like |
|---|---|---|---|
| Invocation | `#[derive(MyTrait)]` | `#[my_attr]` | `my_macro!(...)` |
| Attached to | An existing struct/enum | Any item (fn, struct, module, ...) | Nothing — stands alone |
| Can modify the original item? | No — additive only | Yes — fully replaces it | N/A, there's no "original item" |
| Typical output | A new `impl` block | A rewritten version of the item | Arbitrary generated code/expression |
| Canonical example | `#[derive(Serialize)]` | `#[tokio::main]` | `sqlx::query!(...)` |

### What are similar stuff to this?

- **Trait default methods**: alike to derive macros in "reducing boilerplate for common trait implementations"; differs because default methods live in the trait definition itself and require no code generation — prefer a default method whenever the shared logic doesn't need per-type customization derived from field/variant shape; reach for a derive macro only when the generated code genuinely differs per type (e.g., each type's `Debug` impl prints different field names).
- **Decorators in Python / annotations in Java**: alike to attribute macros in the surface idea (`@decorator` / `@Annotation` modifying or wrapping a function/class); differs because those run at *runtime* (Python decorators) or are processed by external tooling/reflection (Java annotations), not at compile time transforming source code directly the way a Rust attribute macro does.
- **Domain-specific embedded languages via function-like macros (`html!` in `maud`, `json!` in `serde_json`)**: alike in providing custom, non-Rust-shaped syntax within Rust source; differs from `macro_rules!`-based DSLs (which can also do this, to an extent) by supporting arbitrary, Turing-complete parsing/validation logic at compile time — reach for a proc macro DSL specifically when the syntax needs semantic checks (like `sqlx::query!`'s schema validation) beyond what token-tree pattern matching can express.
