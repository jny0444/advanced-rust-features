# Lifetimes

A lifetime is a name for a region of code over which a reference is guaranteed valid. Lifetimes are **erased** before **codegen** — "codegen" is the compiler phase that turns your code into actual machine instructions, and "erased" means lifetimes are stripped out before that phase even begins, leaving no trace in the compiled binary. They exist purely to let the borrow checker prove reference validity at compile time; at runtime, a reference is just a plain pointer with nothing extra attached. This chapter covers elision rules, struct lifetimes, `'static`, variance, and Higher-Ranked Trait Bounds (HRTB) — a more advanced corner covered later in the chapter, once the basics are solid.

## Lifetime annotations and elision

### What is it?

A lifetime parameter (`'a`) is a generic parameter over "how long," attached to a reference type to relate the lifetimes of multiple references to each other. It answers questions like "does the returned reference live as long as this input, that input, or neither?" Lifetime elision is the set of compiler rules that let you omit these annotations in common cases because the answer is unambiguous.

### How it works?

A function signature with references needs enough lifetime information to determine how long the *output* reference (if any) can be used relative to the inputs.

```rust
fn longest<'a>(x: &'a str, y: &'a str) -> &'a str {
    if x.len() > y.len() { x } else { y }
}

fn main() {
    let s1 = String::from("hello");
    let s2 = String::from("hi");
    let result = longest(&s1, &s2);
    println!("{result}");
}
```

- `'a` here means "some region that both `x` and `y` are valid for" — the signature says the returned reference is valid for at most the *shorter* of the two input borrows' lifetimes, whichever ends first.
- This isn't a runtime check — it's a promise the function body must satisfy (it does, since it returns one of the two params), and a constraint the caller must respect (the returned reference can't outlive either `s1` or `s2`).
- If `x` and `y` had different lifetime parameters (`'a`, `'b`), the return type couldn't just be `&'a str` without further constraints — the compiler wouldn't know which one bounds the output.

Elision rules (the "lifetime elision rules," applied when you omit `'_` entirely) are:

1. Each elided input reference lifetime gets its own fresh lifetime parameter.
2. If there's exactly one input lifetime (elided or not), it's assigned to all elided output lifetimes.
3. If one of the inputs is `&self` or `&mut self`, the lifetime of `self` is assigned to all elided output lifetimes.

```rust
struct Parser<'a> {
    input: &'a str,
}

impl<'a> Parser<'a> {
    fn rest(&self) -> &str { // elided — expands to: fn rest(&self) -> &'a str via rule 3... 
        self.input // actually borrows from `self`, not from `'a` directly — see note below
    }
}

fn first_word(s: &str) -> &str { // rule 2: single input lifetime applies to output
    s.split_whitespace().next().unwrap_or("")
}
```

- `first_word` desugars to `fn first_word<'a>(s: &'a str) -> &'a str` — rule 2 fires because there's exactly one reference input.
- `rest` desugars using rule 3 to borrow from `&self`'s lifetime, which in turn is constrained by `Parser<'a>`'s own `'a` — so transitively the returned `&str` is tied to the original `input` data, not just to `self`'s stack frame.
- Elision is purely a source-level convenience; the desugared, fully-annotated form is what the compiler actually type-checks against — there is no ambiguity or inference happening for elision itself, just mechanical expansion.

Elision does not apply when there are multiple input references and no `self` — the compiler refuses to guess, and you must annotate explicitly (as in `longest` above).

### Struct lifetimes

A struct holding a reference must carry a lifetime parameter, because the struct cannot outlive the data it borrows.

```rust
struct Excerpt<'a> {
    part: &'a str,
}

fn main() {
    let novel = String::from("Call me Ishmael. Some years ago...");
    let first_sentence = novel.split('.').next().unwrap();
    let excerpt = Excerpt { part: first_sentence };
    println!("{}", excerpt.part);
    // `excerpt` cannot outlive `novel` — the compiler enforces this at every use site
}
```

- `'a` on `Excerpt` is a promise: "no `Excerpt<'a>` value can outlive the data referenced by its `part` field."
- Any function taking or returning `Excerpt<'a>` propagates that constraint — lifetimes compose through the type graph, not just through function signatures.
- This is why self-referential structs (a struct holding a reference to its own field) don't work with plain lifetimes — the struct would need a lifetime referring to itself, which the borrow checker rejects as a move would invalidate the internal pointer. `Pin` exists partly to solve this (see the Pin/Unpin chapter).

### `'static`

`'static` means "valid for the entire remainder of the program" — it's the longest possible lifetime, not a special "global" storage class annotation on its own (though string literals and `static` items do live in `'static` storage).

```rust
fn get_str() -> &'static str {
    "this is baked into the binary" // string literals are &'static str
}

fn needs_static<T: 'static>(_val: T) {}

fn main() {
    let s: &'static str = "literal";
    needs_static(String::from("owned, no borrows inside")); // String: 'static holds
}
```

- `&'static str` for a literal is valid because string literals are embedded in the binary's read-only data section and exist for the program's entire runtime.

> **Common trap:** `&'static T` and `T: 'static` mean different things, and conflating them is one of the most common lifetime mistakes. `&'static T` is a reference that's valid for the whole program. `T: 'static`, as a trait bound, does **not** mean "`T` is a string literal" or "`T` lives forever as a value" — it means "`T` contains no non-`'static` borrows." Owned types like `String` and `Vec<T>` satisfy `T: 'static` trivially because they own their data outright, with no lifetime-bounded references inside — even though a `String` can be created, mutated, and dropped well before the program ends.

- `T: 'static` bounds are extremely common on trait objects and spawned thread closures (`std::thread::spawn` requires `F: Send + 'static`) precisely because the spawned task must not hold a borrow into the parent's stack frame, which could be gone by the time the thread runs.

### What are similar stuff to this?

- **Region-based memory management (e.g. Cyclone, some research languages)**: alike in modeling validity via static regions; differs because Rust lifetimes are erased and exist only for borrow-check proof, with zero runtime representation, whereas some region systems keep runtime region handles; Rust's version is "free" at runtime by design.
- **Generic type parameters (`T`)**: alike in both being compile-time-only parameters on functions/types; differs because lifetimes constrain *validity duration* of references while type parameters constrain *what data* is stored; they're checked by different phases (borrow checker vs. type checker) but declared in the same angle-bracket list.
- **Garbage collector "reachability"**: alike in both answering "how long can this reference be used"; differs because GC reachability is a runtime, dynamic, whole-heap computation, while lifetimes are static, local, and per-reference — no runtime tracing ever happens.

## Variance, HRTB, and subtyping

### What is it?

Lifetime **subtyping** means a longer lifetime can be used where a shorter one is expected — `'long: 'short` (read "`'long` outlives `'short`") lets `&'long T` be used anywhere `&'short T` is needed. **Variance** determines how this subtyping propagates through generic types and references. **Higher-Ranked Trait Bounds (HRTB)** — written `for<'a>` — let you express "this works for *any* lifetime the caller picks," most commonly needed for function-pointer-like trait bounds such as closures.

### How it works?

You already rely on this, even if you've never named it: passing a `&'static str` anywhere a `&'a str` is expected — say, into a function taking `&str` — just works, because a reference valid for the entire program is trivially valid for any shorter borrow too. Variance is the general rule that explains exactly when substitutions like that are allowed to happen automatically, including through generic wrappers, not just for bare references.

Basic lifetime subtyping:

```rust
fn shortest_of<'a>(x: &'a str, y: &'a str) -> &'a str {
    if x.len() < y.len() { x } else { y }
}

fn main() {
    let long_lived = String::from("this outlives the block");
    {
        let short_lived = String::from("shorter");
        // &long_lived's lifetime is longer than &short_lived's,
        // but since 'long: 'short, it can be "shortened" to fit 'a here
        let result = shortest_of(&long_lived, &short_lived);
        println!("{result}");
    }
}
```

- `&long_lived` technically has a lifetime that outlives the inner block, but the compiler implicitly coerces (subtypes) it down to the shorter `'a` required by the call — this is always safe because a reference valid for longer is trivially valid for less time too.
- This coercion is why you almost never write explicit lifetime bounds like `'a: 'b` in everyday code — the compiler infers and applies subtyping automatically at call sites.
- Variance is what makes this coercion sound *through* generic wrappers, not just for bare references — which is the subtlety below.

`&'a T` is **covariant** in both `'a` and `T`: if `'long: 'short` and `U: Sub` for some subtype relation, then `&'long U` can be used where `&'short T` is expected (informally). `&mut T` is covariant in `'a` but **invariant** in `T` — you cannot substitute `&mut Sub` for `&mut Super` even if `Sub` is a "subtype," because writing through the reference could then write a `Super` where a `Sub` was expected.

```rust
fn assign_static<'a>(r: &mut &'a str, s: &'static str) {
    *r = s; // if this compiled with r: &mut &'short str, we'd be storing a longer-lived
            // ref where a shorter one was promised — actually fine here since 'static
            // outlives everything, but the general principle is the mutation hazard
}
```

- `&mut T` being invariant in `T` is what prevents a large class of unsoundness: if `&mut &'long str` could coerce to `&mut &'short str`, you could write a `'short`-only reference through it, then read it back out as `'long` after the short-lived data is gone — a use-after-free.
- `Cell<T>` and other interior-mutability types are also invariant in `T` for the same reason — anything that allows writing through a shared path must be invariant to stay sound.
- `Vec<T>`, `Box<T>`, and immutable containers are covariant in `T` because they don't expose a way to write a "wrong-variance" value back through a shared reference to the container itself.

HRTB — `for<'a>` — shows up whenever a trait bound must hold for *every* possible lifetime, not one fixed lifetime chosen by the caller:

```rust
fn apply<F>(f: F) -> String
where
    F: for<'a> Fn(&'a str) -> String,
{
    f("input")
}

fn main() {
    let result = apply(|s: &str| s.to_uppercase());
    println!("{result}");
}
```

- Without `for<'a>`, writing `F: Fn(&'a str) -> String` would require a concrete `'a` fixed at `apply`'s own definition site — but `apply` doesn't have any particular string lifetime in scope; it needs to accept a closure that works for *whatever* lifetime a caller's string happens to have.
- `for<'a> Fn(&'a str) -> String` says "for every possible lifetime `'a`, this closure can be called with a `&'a str`" — this is exactly what a plain `fn` pointer or generic closure needs to be usable with borrowed data of any lifetime.
- In practice, you rarely write `for<'a>` explicitly for `Fn` traits because the compiler infers it automatically for closure bounds — you mostly encounter the *concept* when reading a compiler error like the one below, or when implementing traits like `serde::de::Deserialize` that need HRTB by nature.

```text
error[E0308]: mismatched types
  = note: expected a closure that implements `for<'r> Fn(&'r str) -> String`
             found a closure that implements `Fn(&'0 str) -> String`, for some specific lifetime `'0`
```

If you see `for<'r>` (or `for<'a>`, `for<'0>`) in an error like this, don't panic — it's just the compiler spelling out "works for every possible lifetime" vs. "works for one specific lifetime," in its own notation. It's telling you a closure or function is *too specific* about a lifetime it captured, not that anything is fundamentally broken with your code.

### What are similar stuff to this?

- **Subtyping in OO languages (`Dog` is-a `Animal`)**: alike in the "usable wherever a less-specific thing is expected" intuition; differs because Rust's lifetime subtyping is about *duration of validity*, not a type hierarchy, and it's the *only* form of subtyping in the language (Rust has no nominal type subtyping otherwise); prefer thinking of it as "outlives" rather than "is-a."
- **Variance in other type systems (Kotlin's `out`/`in`, Java wildcards `? extends`/`? super`)**: alike in solving the same soundness problem for generic containers; differs because those are explicit, opt-in annotations at each use site, while Rust's variance is derived automatically from a type's structure and is invisible unless you dig for it (e.g. via the nomicon or `PhantomData` markers — see that chapter); prefer relying on the compiler's derivation and only think about variance explicitly when writing unsafe generic containers.
- **`dyn Fn(&str) -> String` (trait objects instead of HRTB generics)**: alike in also abstracting over "a callable that borrows its argument"; differs because a `dyn Fn` trait object bundles the HRTB requirement into a single erased vtable pointer with a fixed calling convention, avoiding monomorphization, at the cost of an indirect call and no inlining; prefer generics with HRTB for performance-critical code, trait objects when you need to store heterogeneous callables or reduce compile-time code bloat.

## Anonymous Lifetimes (`'_`)

### What is it?

`'_` is the "anonymous" or "placeholder" lifetime — syntax that tells the compiler "infer this lifetime, but let me still write something in this position" rather than fully eliding it. It exists to bridge the gap between "no lifetime annotation at all" (which sometimes fails to compile, or is ambiguous to a human reader) and "a fully named lifetime parameter" (which is often more ceremony than the situation needs).

### How it works?

`'_` is legal anywhere a lifetime is expected and lets the compiler apply the same elision rules it would use if you'd omitted the lifetime entirely — the difference is purely about making the *existence* of a lifetime visible in the signature, for readability and clippy-lint purposes, without forcing you to invent and thread through an explicit name.

```rust
struct Parser<'a> {
    input: &'a str,
}

// Fully explicit — verbose, and the name `'a` carries no extra information
// here since there's only one lifetime in play.
impl<'a> Parser<'a> {
    fn head(&'a self) -> &'a str {
        &self.input[..1]
    }
}

// Idiomatic modern style: elide inside the impl header, use `'_` on `&self`
// return types to make "this borrows from self" visible without a named param.
impl Parser<'_> {
    fn tail(&self) -> &str {
        &self.input[1..]
    }
}

fn takes_parser(p: &Parser<'_>) {
    println!("{}", p.tail());
}
```

- `impl Parser<'_>` says "implement for `Parser` with some lifetime I don't need to name" — this compiles to exactly the same thing as `impl<'a> Parser<'a>`, but you don't need `'a` in scope for methods that don't otherwise need to refer to it explicitly in their bodies.
- `fn takes_parser(p: &Parser<'_>)` is preferred by `clippy::needless_lifetimes`-style conventions over either fully eliding (which for a type with a lifetime parameter like `Parser<'a>` sometimes isn't even legal without at least a `'_` or a named lifetime) or fully naming a lifetime nobody else in the signature needs to reference.
- The rule of thumb: use `'_` whenever a lifetime is required syntactically (e.g., a struct with a lifetime parameter appearing in a function signature) but no *relationship* between multiple named lifetimes needs to be expressed; switch to an explicit `'a` the moment you need to say "this output's lifetime is tied to *that specific* input," which is exactly the `longest`-style case from the elision section above.

### What are similar stuff to this?

- **Full elision (omitting the lifetime entirely)**: alike in letting the compiler infer everything; differs because full elision isn't always legal syntactically (a generic type with a lifetime parameter, like `Parser<'a>`, generally requires *something* in that slot — `'_` or a name — once you're past the very simplest reference-only positions) and is less self-documenting than an explicit `'_`.
- **Named lifetime parameters (`'a`, `'b`)**: alike in both being real lifetime annotations the compiler checks identically; differs only in whether the lifetime needs a name because it's related to another lifetime elsewhere in the same signature; `'_` and a named parameter are interchangeable wherever no such relationship needs expressing.
- **`_` as a wildcard pattern**: a similar naming convention used for a similar purpose elsewhere in Rust (ignoring a value you must still acknowledge syntactically) — `'_` for "some lifetime, don't care which, infer it" is the lifetime-level sibling of `_` for "some value, don't care which, don't bind it."

## Higher-Ranked Trait Bounds: Deeper Examples

### What is it?
Beyond the closure-argument case already covered, HRTB shows up any time a trait bound needs to hold for *every* lifetime a caller might supply, rather than one lifetime fixed by the definition site. This section works through two more realistic cases: a function accepting two independently-borrowed arguments, and trait objects that must accept borrowed input of unknown lifetime.

### How it works?

A common real-world HRTB trigger is a closure or function that must be called with two separately-borrowed strings that don't share a lifetime:

```rust
fn run_twice<F>(f: F, a: &str, b: &str) -> (String, String)
where
    F: for<'a> Fn(&'a str) -> String,
{
    (f(a), f(b))
}

fn main() {
    let result = run_twice(|s: &str| s.to_uppercase(), "hello", "world");
    println!("{result:?}");
}
```

- `a` and `b` here have two *different*, unrelated lifetimes (they're separate borrows with no relationship declared between them) — a bound like `Fn(&'a str) -> String` for one fixed `'a` chosen at `run_twice`'s definition couldn't accept both, since neither caller-supplied string's lifetime is known when `run_twice` itself is defined; `for<'a>` says the bound must hold no matter which specific lifetime shows up at each call.
- This is the general shape behind why `Fn`/`FnMut`/`FnOnce` bounds involving borrowed arguments are almost always implicitly higher-ranked — the compiler infers the `for<'a>` for you in ordinary closure bounds, which is why you rarely type it out explicitly, but it's always semantically present the moment a closure's *argument* (not its captures) is a reference.
- Contrast this with a bound like `F: Fn() -> &'a str` (returning a reference tied to an *outer* `'a`) — that is emphatically *not* higher-ranked; the lifetime there is fixed once, at the call site of whatever generic function declared `'a`, not chosen fresh per invocation of `F`.

A second, subtler case: trait objects that must work across arbitrary lifetimes need `for<'a>` spelled out explicitly, because trait object types don't get the same automatic inference closures do:

```rust
trait Visitor {
    fn visit(&self, item: &str);
}

fn apply_visitor(visitor: &dyn for<'a> Fn(&'a str), items: &[String]) {
    for item in items {
        visitor(item);
    }
}
```

- `dyn for<'a> Fn(&'a str)` is required here (rather than, say, `dyn Fn(&str)` alone) in contexts where the compiler needs the higher-ranked bound spelled out unambiguously as part of a trait object type; in practice, `dyn Fn(&str)` desugars to the higher-ranked form automatically in most ordinary usage — the explicit `for<'a>` spelling becomes necessary mainly when you're writing generic code *about* such bounds (e.g., a helper generic over "any HRTB-bounded closure type") rather than using a `dyn Fn` value directly.
- The underlying reason trait objects need more explicit treatment is that a `dyn Trait` erases the concrete implementing type behind a vtable — the higher-rankedness has to be baked into the trait object's *type* itself (part of what the vtable's function pointer signature commits to), rather than inferred per call the way a generic parameter can be.

### What are similar stuff to this?

- **Ordinary generic lifetime parameters on a function**: alike in both quantifying over lifetimes; differs in *when* the lifetime is chosen — a plain `<'a>` on the function is chosen once, by the caller, for that entire call; a `for<'a>` bound is chosen fresh, internally, for every invocation of the bounded callable, potentially many times within a single outer call.
- **Universal vs. existential quantification (a logic/type-theory framing)**: `for<'a> Fn(&'a str)` is universal quantification ("works for all `'a`"); an existential framing would be closer to `dyn Trait` erasing *which* concrete type implements it — HRTB and trait objects solve genuinely different quantification problems (over lifetimes vs. over types) that happen to both show up around closures and trait objects.
- **Rank-2 polymorphism in Haskell (`RankNTypes`)**: the direct type-theoretic ancestor of Rust's HRTB — a function argument that itself must be polymorphic over a variable the outer function doesn't fix is exactly what both features express; if you've seen `forall a. a -> a`-style Haskell signatures, `for<'a> Fn(&'a str) -> String` is the lifetime-flavored Rust cousin.

## Lifetimes of Temporaries

### What is it?
A "temporary" is a value produced by an expression that has no named binding — the intermediate `String` from a `format!()` call, the `Vec` returned by a method chain before `.iter()` is called on it. Temporaries still have a lifetime and a well-defined drop point, and misunderstanding *when* a temporary's scope ends is one of the most common sources of confusing "borrowed value does not live long enough" errors.

### How it works?

The default rule: a temporary lives until the end of the enclosing *statement* (not the enclosing block) — this is sometimes summarized as "temporaries drop at the semicolon."

```rust
fn get_string() -> String {
    String::from("temporary")
}

fn main() {
    // let r = &get_string(); // if this compiled, `r` would dangle: the
    // temporary String is dropped at the end of THIS statement, before
    // `r` could ever be used on a later line.

    let owned = get_string();
    let r = &owned; // fine — `owned` is a real binding, not a bare temporary
    println!("{r}");
}
```

- The commented-out line is rejected by the borrow checker precisely because it *would* create a dangling reference under the "temporary dies at end of statement" rule — the compiler catches this at compile time rather than letting it become a runtime use-after-free.
- Binding the temporary to a name (`let owned = get_string();`) extends its lifetime to the enclosing *block*, following ordinary variable-scope rules instead of the tighter temporary-scope rule — this is the standard fix whenever you hit a temporary-lifetime error: give the intermediate value an explicit `let`.

Temporaries created *inside* a larger expression that itself gets bound can, confusingly, still be extended to cover the whole `let` statement, via "temporary lifetime extension" — but only in specific syntactic positions:

```rust
fn main() {
    // The temporary produced by `String::from("x")` is extended to live as
    // long as `r` itself, because it directly initializes a `let` binding
    // through a reference expression.
    let r: &String = &String::from("temporary lifetime extension");
    println!("{r}");
} // temporary dropped here, at the end of the block, not at the semicolon above
```

- This works because the `&expr` directly appears as the initializer of a `let` — the compiler special-cases this specific pattern to extend the temporary's scope to match the binding's scope, rather than dropping it at the statement's end, which would otherwise make this an extremely common and surprising footgun.
- Temporary lifetime extension is narrow and syntactic — it applies to the *outermost* temporary directly referenced in specific `let`/`const`/`static` initializer positions, not to temporaries nested inside function calls or method chains; `let r = some_fn(&String::from("x"));` does **not** get the extension, and the temporary there still drops at the end of the statement (which is fine in that specific example only because `some_fn` presumably doesn't return something borrowing from it).
- A frequent real-world trap: chained builder-style method calls (`SomeBuilder::new().field(&temp).build()`) where `temp` is itself a temporary — if `.build()` returns something that borrows from `&temp`, the whole chain can fail to compile or, worse in older/unsafe code, silently produce a dangling reference, because none of the intermediate temporaries get extended the way a direct `let r = &temp;` would.

### What are similar stuff to this?

- **Named variable scope (ordinary `let` bindings)**: the "normal" rule temporaries deviate from — named bindings live until the end of their enclosing block; temporaries live only until the end of their statement unless the narrow extension rule applies; the mental model "give it a name if you need it to live longer" resolves the vast majority of temporary-lifetime compiler errors.
- **C++ temporary materialization and lifetime extension**: C++ has a broadly similar concept (temporaries normally die at the end of the full expression, with an analogous extension rule when binding a temporary to a reference), and Rust's design here is a deliberate, close cousin of C++'s rules, adapted to fit the borrow checker's compile-time enforcement.
- **RAII guard patterns (e.g. `MutexGuard`)**: a related but distinct gotcha in the same neighborhood — `let _ = mutex.lock().unwrap();` drops the guard *immediately* (the temporary binds to `_`, which has no meaningful scope-extension), unlocking right away, whereas `let _guard = mutex.lock().unwrap();` keeps the lock held for the rest of the block; this is a temporary/binding lifetime mistake specifically, not a lifetime-annotation mistake, but stems from the same "temporaries don't automatically live as long as you might assume" family of bugs.
