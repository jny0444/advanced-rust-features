# Generics and Monomorphization

Generics let you write one definition that works across many types, but Rust's implementation strategy — monomorphization — means "generic code" is a compile-time-only concept. By the time you have a binary, there is no generic `Vec<T>`; there's `Vec<i32>`, `Vec<String>`, and whatever else your program actually instantiated, each compiled as if you'd hand-written it. This chapter covers how that works, trait bounds and `where` clauses, and the const-generic extension to type-level generics.

## Monomorphization

### What is it?

Monomorphization is the compilation strategy where the compiler generates a separate, fully concrete copy of a generic function or type for every distinct set of type arguments it's used with. This is what people mean by **zero-cost abstraction**: an abstraction (here, "write one generic function") that costs nothing extra at runtime compared to writing the specialized version by hand. Rust generics achieve this because by the time codegen happens, there *is* no generic code left — only concrete instantiations, running exactly as fast as hand-written non-generic code would.

### How it works?

```rust
fn largest<T: PartialOrd + Copy>(list: &[T]) -> T {
    let mut largest = list[0];
    for &item in list {
        if item > largest {
            largest = item;
        }
    }
    largest
}

fn main() {
    let ints = vec![10, 25, 3, 47];
    let chars = vec!['y', 'm', 'a', 'q'];
    println!("{}", largest(&ints));  // instantiates largest::<i32>
    println!("{}", largest(&chars)); // instantiates largest::<char>
}
```

- The compiler sees two distinct call sites with two distinct types, so it emits two separate machine-code bodies: `largest::<i32>` and `largest::<char>`, each fully specialized — no generic branching, no type tags, no boxing.
- Both instantiations inline just as well as if you'd manually written `fn largest_i32` and `fn largest_char` — the generic parameter disappears entirely by the time LLVM sees the IR.
- The cost is paid at compile time and in binary size: each instantiation is a full copy of the function body, so calling a large generic function with ten different type arguments produces ten copies of that function in the binary. Concretely: if a generic function compiles to, say, 2KB of machine code, using it with ten different types adds roughly 20KB to your binary instead of 2KB — this is the often-cited reason generic-heavy libraries (like early template-heavy C++ code) can increase compile times and binary size.

Generic *types* work the same way — `Vec<T>` isn't one type at runtime, it's a family of types, one per `T` actually used:

```rust
fn main() {
    let a: Vec<i32> = vec![1, 2, 3];
    let b: Vec<String> = vec![String::from("x")];
    // Vec<i32> and Vec<String> are entirely distinct types with distinct layouts —
    // there is no shared "Vec" runtime representation between them.
}
```

- `Vec<i32>`'s buffer stores `i32`s inline, contiguous, 4 bytes apart; `Vec<String>`'s buffer stores `String`s (24 bytes each on a 64-bit target) inline. The generic parameter directly determines memory layout — there's no boxing or indirection inserted by genericity itself.
- This is the key difference from type-erased generics (Java's pre-generics-erasure model, or `dyn Trait`): a Rust `Vec<T>` never stores a `T` behind a pointer or a tag unless `T` itself is something like `Box<U>`.
- Because each instantiation is independent, methods called on `Vec<i32>` vs `Vec<String>` are separately monomorphized too — `a.push(4)` and `b.push(String::from("y"))` are different concrete function bodies at the machine-code level, even though you wrote `push` once.

### Trait bounds and `where` clauses

Recall the Book's `fn notify<T: Summary>(item: &T)`-style examples (Chapter 10): you were told bounds let you call trait methods inside the function body, but here's *why* that restriction exists at all. Monomorphization generates real, concrete machine code for `notify::<Article>`, `notify::<Tweet>`, and so on — and to generate that code, the compiler needs to know, at the point it's compiling the generic function body, exactly which `summarize` (or whatever method) to call. A bound is what supplies that guarantee: without `T: Summary`, the compiler has no method to call for *any* possible `T`, so it refuses to compile the call at all.

Trait bounds constrain what a generic parameter must be capable of, which is also what determines which operations you're allowed to write inside the generic function body.

```rust
use std::fmt::Display;

fn print_all<T>(items: &[T]) where T: Display {
    for item in items {
        println!("{item}");
    }
}

// equivalent, less readable for multiple/complex bounds:
fn print_all_inline<T: Display>(items: &[T]) { /* ... */ }
```

- `T: Display` is a promise-and-requirement pair: the *caller* must only pass types satisfying `Display`, and in exchange, the *function body* is allowed to use `{item}` formatting, because the compiler has proven every possible `T` supports it.
- `where` clauses are purely a readability tool for complex bounds (multiple bounds, bounds on associated types, bounds involving multiple generic parameters) — they carry no different meaning from inline bounds, just better formatting for long constraint lists.
- Without any bound, `T` in a generic function can only be moved, dropped, and have its address taken — no method calls, no comparisons, nothing that isn't guaranteed for literally every possible type. This is why "just make it generic" alone doesn't work until you add the bounds your logic actually needs.

Multiple bounds combine with `+`:

```rust
fn describe<T: std::fmt::Debug + Clone + PartialEq>(a: &T, b: &T) -> String {
    if a == b {
        format!("{a:?} equals {b:?}, and could be cloned: {:?}", a.clone())
    } else {
        format!("{a:?} != {b:?}")
    }
}
```

- Each `+`-joined bound adds a capability: `Debug` for `{:?}`, `Clone` for `.clone()`, `PartialEq` for `==`. Remove any one, and the corresponding operation in the body becomes a compile error.
- The compiler checks bound satisfaction at every call site, not at the definition — `describe` itself never runs unless every concrete `T` used to call it actually satisfies all three bounds.
- Over-constraining (bounding on more than you use) needlessly restricts callers; under-constraining is simply a compile error in the body — there's no way to "sneak by" without a needed bound the way duck-typed languages might at runtime.

### Turbofish and explicit instantiation

Type inference usually determines generic arguments from context, but sometimes there's nothing to infer from, and you need `::<T>` ("turbofish") syntax.

```rust
fn main() {
    let parsed = "42".parse::<i32>().unwrap(); // no way to infer target type otherwise
    let v = Vec::<u8>::with_capacity(10);
    let collected = (1..5).collect::<Vec<_>>();
}
```

- `"42".parse()` alone is ambiguous — `str::parse<T>` is generic over its return type, and without an assignment target or turbofish, the compiler has no type to unify against.
- `collect::<Vec<_>>()` demonstrates partial inference: you pin down the container (`Vec`) while letting the compiler infer the element type (`_`) from the iterator's `Item`.
- Turbofish is purely a disambiguation tool for the type checker — it has zero runtime cost and doesn't change which monomorphized instantiation gets picked beyond what the types already implied.

### Generic structs, enums, and impls

```rust
struct Pair<T> {
    first: T,
    second: T,
}

impl<T: PartialOrd + std::fmt::Display> Pair<T> {
    fn cmp_display(&self) {
        if self.first >= self.second {
            println!("Largest is first = {}", self.first);
        } else {
            println!("Largest is second = {}", self.second);
        }
    }
}

impl<T> Pair<T> { // a separate, less-constrained impl block
    fn new(first: T, second: T) -> Self {
        Pair { first, second }
    }
}
```

- You can have multiple `impl` blocks for the same generic struct with *different* bounds — methods needing extra capabilities (`cmp_display` needs ordering and display) live in a more-constrained block, while methods that work for any `T` (like `new`) live in a bare `impl<T> Pair<T>`.
- This lets `Pair::new(1, 2)` work for any `T`, while `.cmp_display()` is only callable when `T` actually satisfies `PartialOrd + Display` — the compiler checks per-method-call, using whichever `impl` block provides that method.
- This pattern is exactly how std structures things — e.g., `Vec<T>` has core methods requiring nothing, while methods like `sort` require `T: Ord` and live in a separately bounded `impl` block (`sort_unstable` vs. `sort_by` with a custom comparator, etc.).

### What are similar stuff to this?

- **C++ templates**: alike almost exactly in the monomorphization strategy — both generate a specialized copy per instantiation; differs because C++ templates are checked at *instantiation* time (errors can surface deep in a generic function's body, referencing the caller's types — the notorious template error wall), while Rust checks a generic function's body once, against its bounds, independent of any specific instantiation — this is why Rust generic error messages are dramatically more localized and readable.
- **Java/C# generics (type erasure / reified generics)**: alike in surface syntax (`<T>`); differs fundamentally in implementation — Java erases generics to `Object` (with casts inserted by the compiler) or, in C#, reifies them via runtime type metadata, while Rust monomorphizes at compile time with no runtime type representation at all; this is why Rust generics have no boxing overhead for value types the way Java's `List<Integer>` does (autoboxing every `int`).
- **`dyn Trait`**: alike in both being ways to write "code that works over multiple types implementing a trait"; differs because `dyn Trait` erases the type at runtime behind a vtable (one shared function body, indirect calls), while generics monomorphize (many specialized bodies, direct calls, larger binary); see the trait objects chapter for the full trade-off.
- **Const generics**: alike in being compile-time parameters that get "baked in" per instantiation; differs because const generics parameterize over *values* (like array lengths) rather than *types* — see the const generics chapter for the full mechanism.

## Mitigating monomorphization bloat: the erasure-boundary pattern

### What is it?

A common performance/binary-size tension: a generic function with a large body, called with many distinct type arguments, produces many large copies of that body. The standard mitigation is to split the function into a thin generic "shim" and a large non-generic (or `dyn`-based) "worker," so only the shim gets duplicated per instantiation and the expensive logic is compiled exactly once.

### How it works?

```rust
// Bad: the entire, potentially large body gets duplicated per T.
fn process_bad<T: AsRef<str>>(input: T) -> usize {
    let s = input.as_ref();
    // ...imagine 200 lines of string processing logic here...
    s.len()
}

// Better: only the tiny shim is monomorphized; the real work is compiled once.
fn process_good<T: AsRef<str>>(input: T) -> usize {
    process_inner(input.as_ref())
}

fn process_inner(s: &str) -> usize {
    // ...the same 200 lines, compiled exactly once, regardless of caller types...
    s.len()
}
```

- `process_bad` generates one full copy of its (hypothetically large) body for every distinct `T` — `String`, `&str`, `Cow<str>`, and so on — each duplicating whatever logic lives inside.
- `process_good` converts `T` to a concrete `&str` immediately, then delegates to `process_inner`, which is an ordinary, non-generic function compiled exactly once; only the trivial one-line shim gets duplicated per `T`.
- This pattern is throughout std and popular crates (e.g., `Path`/`AsRef<Path>`-taking functions in `std::fs` funnel into a single non-generic inner implementation) — it's worth applying any time a generic function's body is large and is likely to be instantiated with many different concrete types.

The same tension appears with generic constructors that immediately box their result — sometimes it's cheaper to erase to `dyn` at the boundary rather than let monomorphization multiply a large downstream call graph. (This leans on `dyn Trait` and object safety from the Trait Objects chapter — a quick recall if it's been a few chapters: `dyn Trait` erases the concrete type behind a vtable, trading monomorphized specialization for one shared function body.)

```rust
trait Handler {
    fn handle(&self, input: &str) -> String;
}

fn register(handlers: &mut Vec<Box<dyn Handler>>, h: impl Handler + 'static) {
    handlers.push(Box::new(h)); // erase to dyn once, at registration time
}
```

- `register` itself is still generic (and monomorphized per concrete `Handler` type registered), but everything *after* registration — iterating `handlers` and calling `.handle()` — operates on `dyn Handler` and is compiled exactly once, regardless of how many concrete handler types exist.
- This is the general shape of "generic at the edges, erased in the middle": accept concrete/generic types where callers benefit from inlining and type safety, but collapse to `dyn Trait` at storage or dispatch boundaries where heterogeneity or compile-time/binary-size concerns dominate.

### What are similar stuff to this?

- **`dyn Trait` type erasure (see the trait objects chapter)**: alike in that both are direct tools for controlling the generic-vs-erased trade-off; differs because this pattern uses erasure surgically at a single boundary within an otherwise generic API, rather than making the whole API `dyn`-based; prefer the shim pattern when you want callers to keep getting generics' ergonomics and inlining while still bounding compiled code size internally.
- **Link-time / cross-crate generic deduplication**: alike in addressing code bloat; differs because this is a compiler/linker-level optimization (identical monomorphized instances across compilation units can sometimes be merged), not something you control directly in source — the shim pattern is a source-level technique that helps regardless of whether the linker can deduplicate.
