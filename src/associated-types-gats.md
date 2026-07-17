# Associated Types and GATs

Associated types let a trait declare "this implementer picks one specific type here," rather than making every caller specify it as a generic parameter. If you've used `type Item = ...;` while implementing `Iterator` in the Book, you've already used one without the mechanism being fully explained — that's exactly what this chapter unpacks. Generic Associated Types (GATs) extend this to associated types that are themselves generic — most notably over lifetimes — closing a long-standing gap that made certain iterator and borrowing patterns impossible to express. This chapter covers both, plus associated constants.

## Associated types

### What is it?

An associated type is a placeholder type declared inside a trait (`type Item;`) that each implementer fills in with one concrete type. It solves the problem of traits that logically produce or consume "a type determined by the implementation" without forcing every use site to spell that type out as a generic parameter — `Iterator` is the canonical example: every iterator has exactly one `Item` type, and callers shouldn't have to write `Iterator<i32>` everywhere.

### How it works?

```rust
trait Container {
    type Item;
    fn get(&self, index: usize) -> Option<&Self::Item>;
    fn first(&self) -> Option<&Self::Item> {
        self.get(0)
    }
}

struct Numbers(Vec<i32>);

impl Container for Numbers {
    type Item = i32;
    fn get(&self, index: usize) -> Option<&i32> {
        self.0.get(index)
    }
}

fn main() {
    let n = Numbers(vec![10, 20, 30]);
    println!("{:?}", n.first());
}
```

- `type Item;` inside the trait is a declaration, not a definition — each `impl Container for X` must supply `type Item = ConcreteType;` exactly once, and that binding is fixed for that `impl` (a type can't implement `Container` twice with different `Item`s, since coherence requires one impl per `(Trait, Type)` pair).
- Inside the trait's default methods, `Self::Item` refers to whatever the eventual implementer chooses — the compiler type-checks the default body once, generically over "whatever `Item` turns out to be," the same way it does for ordinary generic type parameters.
- The alternative — making `Container` generic (`trait Container<Item>`) — would let one type implement `Container<i32>` *and* `Container<String>` simultaneously, which is sometimes desirable (see `From<T>`) but wrong for `Iterator`: an iterator over `Vec<i32>` has exactly one natural item type, and you don't want `for x in my_iter` to be ambiguous about what `x`'s type is.

This is the core distinguishing question when designing a trait: "can one type legitimately implement this trait multiple times with different type arguments?" If yes, use a generic parameter on the trait (like `From<T>`); if no — there's exactly one sensible choice per implementer — use an associated type (like `Iterator::Item`).

```rust
// Generic trait parameter: a type CAN implement this multiple times
trait Convert<T> {
    fn convert(&self) -> T;
}
// A struct could impl Convert<String> AND Convert<Vec<u8>> simultaneously.

// Associated type: exactly one Item per implementer, ever
trait Iterator {
    type Item;
    fn next(&mut self) -> Option<Self::Item>;
}
```

- `Convert<T>` as a generic parameter allows overlapping impls differentiated by `T` — useful for conversion-style traits where "convert to what" is a legitimate axis of choice per call.
- `Iterator::Item` as an associated type forbids that ambiguity — `impl Iterator for MyStruct` commits to exactly one `Item`, and every piece of code consuming `MyStruct: Iterator` can refer to `<MyStruct as Iterator>::Item` unambiguously without specifying it themselves.
- Associated types also let you write bounds like `T: Iterator<Item = String>`, constraining not just "T is an iterator" but "T is an iterator specifically over `String`s" — this syntax (`Item = X`) only exists for associated types, not generic trait parameters.

### Associated constants

Similar in spirit, a trait can declare an associated constant that each implementer must supply a concrete value for.

```rust
trait Shape {
    const SIDES: u32;
    fn describe() -> String {
        format!("This shape has {} sides", Self::SIDES)
    }
}

struct Triangle;
impl Shape for Triangle {
    const SIDES: u32 = 3;
}

fn main() {
    println!("{}", Triangle::describe());
}
```

- `const SIDES: u32;` in the trait declares the constant's type without a value; each impl must provide the value, and it becomes accessible as `Self::SIDES` inside default methods or `Triangle::SIDES` externally.
- Associated constants are resolved entirely at compile time — `Self::SIDES` inside a generic function is a compile-time constant specific to whichever concrete type gets monomorphized in, which means it can even be used in const contexts like array lengths (combining with const generics).

### What are similar stuff to this?

- **Generic trait parameters (`Trait<T>`)**: alike in both parameterizing a trait by a type; differs in cardinality — a type can implement `Trait<T>` for many different `T`s, but can only provide one associated type per implementation; choose generic parameters when multiple simultaneous implementations make sense, associated types when there's exactly one canonical choice.
- **Associated types in other languages (Swift's `associatedtype`, Haskell's type families)**: alike almost exactly in intent and mechanism; Rust's design is directly inspired by Haskell's associated type families; the main practical difference is Rust's stricter coherence rules and lack of built-in overlapping-instance resolution.
- **Trait objects and associated types**: worth flagging as a gotcha rather than a close alternative — `dyn Iterator` requires you to specify the associated type (`dyn Iterator<Item = i32>`) because a vtable can't leave a type parameter unresolved; you cannot write a bare `dyn Iterator` without pinning `Item`.

## Generic Associated Types (GATs)

### What is it?

A GAT is an associated type that itself takes generic parameters — most commonly a lifetime parameter. Stabilized in Rust 1.65 (2022), GATs close a gap that had no clean workaround before: expressing a trait method that returns a borrow whose lifetime depends on the *borrow of `self` used in that specific call*, rather than a single lifetime fixed for the whole trait implementation.

### How it works?

The classic motivating example is a "lending iterator" — one where the item borrowed out can alias the iterator's own internal state, so a new call to `next` must invalidate the previous item (unlike `std::iter::Iterator`, whose `Item` cannot borrow from `&mut self` per call because `Item` has no lifetime parameter to tie to it).

```rust
trait LendingIterator {
    type Item<'a> where Self: 'a;
    fn next<'a>(&'a mut self) -> Option<Self::Item<'a>>;
}

struct WindowsMut<'buf> {
    data: &'buf mut [u8],
    pos: usize,
    window: usize,
}

impl<'buf> LendingIterator for WindowsMut<'buf> {
    type Item<'a> where Self: 'a = &'a mut [u8];

    fn next<'a>(&'a mut self) -> Option<&'a mut [u8]> {
        if self.pos + self.window > self.data.len() {
            return None;
        }
        let slice = &mut self.data[self.pos..self.pos + self.window];
        self.pos += 1;
        Some(slice)
    }
}
```

- `type Item<'a>` is generic over a lifetime parameter, and its value (`&'a mut [u8]`) is tied to *that specific call's* borrow of `self`, not to some single lifetime fixed at `impl` time — this is exactly what plain associated types can't express, because `type Item;` has no way to accept a per-call lifetime input.
- With std's actual `Iterator::Item` (not generic over a lifetime), you cannot write a `next(&mut self) -> Option<&mut T>` method where the returned reference borrows from `self` — the signature `fn next(&mut self) -> Option<Self::Item>` requires `Item` to be a single, lifetime-independent type, forcing you to either return owned data or use unsafe/lifetime-extension tricks. GATs let `Item<'a>` legitimately vary per call.
- The `where Self: 'a` bound on the associated type is required boilerplate: it tells the compiler that `Self::Item<'a>` is only well-formed for lifetimes `'a` that `Self` itself outlives. Concretely, what breaks without it: `Item<'a>` here is `&'a mut [u8]`, a reference borrowed *from* `self`. If the compiler allowed some `'a` longer than `Self` itself lives, you could end up holding an `Item<'a>` that outlives the very `WindowsMut` it borrowed from — a dangling reference. `where Self: 'a` rules that out by construction, before it can ever compile.

GATs also enable "pointer-family" abstractions — traits generic over *what kind of pointer* wraps a value:

```rust
trait PointerFamily {
    type Pointer<T>: std::ops::Deref<Target = T>;
    fn new<T>(value: T) -> Self::Pointer<T>;
}

struct BoxFamily;
impl PointerFamily for BoxFamily {
    type Pointer<T> = Box<T>;
    fn new<T>(value: T) -> Box<T> {
        Box::new(value)
    }
}

struct RcFamily;
impl PointerFamily for RcFamily {
    type Pointer<T> = std::rc::Rc<T>;
    fn new<T>(value: T) -> std::rc::Rc<T> {
        std::rc::Rc::new(value)
    }
}
```

- `type Pointer<T>` here is generic over a *type* parameter rather than a lifetime — GATs support both kinds of genericity, and this pattern lets code be abstract over "which smart pointer wraps my data" (useful in library internals that want to support both single-owner and shared-owner modes without duplicating logic).
- Before GATs, this pattern required either a proliferation of separate traits, unsafe transmutation tricks, or associated-type-of-associated-type workarounds that didn't compose well; GATs make it a direct, safe expression.

### What are similar stuff to this?

- **Plain associated types**: alike in being trait-level type placeholders; differs because GATs add generic parameters (lifetimes or types) to that placeholder, letting the chosen type vary per invocation instead of being fixed once per `impl`; reach for GATs specifically when the associated type needs to borrow from a parameter that isn't known until the method is called.
- **Higher-Kinded Types (HKT, as in Haskell)**: in one clause, a higher-kinded type is a type-level abstraction over "things that take a type parameter" (like `Vec` or `Option` themselves, not `Vec<i32>`) — GATs approximate part of what HKTs provide (abstracting over "type constructors," like the `PointerFamily` example above); differs because Rust's GATs are still fundamentally associated *types* on a trait, not a first-class kind system — you can't write a fully generic "any type constructor of one argument" bound the way Haskell's `* -> *` kind allows; GATs cover many practical cases but aren't a complete HKT substitute. If this distinction is fuzzy, it's fine to skip it — the `PointerFamily` example above is the practical takeaway, not the theory.
- **`streaming-iterator` / `lending-iterator` crates**: alike in solving the exact "borrow tied to the current call" problem; before GATs stabilized, these crates simulated the pattern with unsafe code or macro-generated workarounds; post-GAT, the pattern can be expressed directly and safely in the trait definition itself, as shown above.

## `Iterator::Item` vs. a Lending Iterator's GAT `Item<'a>`

### What is it?
This section makes the comparison from the GAT section above fully explicit and concrete: `std::iter::Iterator::Item` is a plain associated type, chosen once per implementer and never varying across calls to `next`, while a `LendingIterator::Item<'a>` is a GAT that can produce a *different concrete lifetime* — and therefore a genuinely different borrowing relationship — on every single call. Understanding exactly where the line falls explains why `std::iter::Iterator` cannot be retrofitted into a lending iterator without breaking the entire ecosystem built on it.

### How it works?

```rust
// std::iter::Iterator (simplified): Item has NO lifetime parameter.
trait Iterator {
    type Item;
    fn next(&mut self) -> Option<Self::Item>;
}

// A GAT-based lending iterator: Item<'a> is tied to THIS call's borrow.
trait LendingIterator {
    type Item<'a> where Self: 'a;
    fn next(&mut self) -> Option<Self::Item<'_>>;
}
```

- With plain `Iterator`, `Self::Item` is one fixed type decided at `impl` time — `impl Iterator for Vec<String>::IntoIter { type Item = String; }` — and because it has no lifetime parameter, it is structurally impossible for `Item` to borrow from the specific `&mut self` used in a given `next()` call; any borrowing `Item` must instead borrow from something *outside* the iterator (e.g., data the iterator merely points into but doesn't own), which is exactly how `std::slice::Iter<'a, T>` works — its `Item = &'a T` borrows from the *original slice's* lifetime `'a`, fixed once for the whole iterator, not freshly per call.
- With `LendingIterator`, `Item<'a>` takes the lifetime of the *specific* `&mut self` borrow used in that call to `next`, meaning each returned item can safely alias the iterator's own internal state — and, critically, the borrow checker enforces that you cannot call `next()` again while a previous `Item<'a>` is still alive, since doing so would require two conflicting borrows of `self`.
- This is precisely why you cannot write `collect::<Vec<_>>()` generically over a `LendingIterator` the way you can for `Iterator` — collecting into a `Vec<Item>` requires all the yielded items to coexist simultaneously with independent, non-conflicting lifetimes, which a lending iterator's whole design explicitly forbids (each item is only valid until the next call).

The practical upshot for library design: retrofitting GATs onto `std::iter::Iterator` itself was seriously discussed and explicitly rejected, precisely because it would be a breaking change to the meaning of `Item` for the entire ecosystem — every existing `impl Iterator` and every generic function bounded by `Iterator` assumes `Item` has no lifetime tied to the call, and changing that assumption retroactively is not backward compatible. Lending iterators are, and will likely remain, a separate trait family (`lending-iterator` crate, or hand-rolled as above) rather than a modification to `std::iter::Iterator`.

### What are similar stuff to this?

- **`slice::Iter<'a, T>` / `slice::IterMut<'a, T>`**: the standard library's actual, non-lending solution to "an iterator that yields references" — the borrowed lifetime `'a` is fixed once, from the slice being iterated, and threaded through unchanged on every `next()` call; this works specifically because a slice's elements can be safely referenced concurrently (immutable) or safely handed out one at a time without re-borrowing `self` each time (mutable, since each `&mut T` yielded is a genuinely disjoint sub-borrow of the slice, not an overlapping borrow of the iterator's own state).
- **`Iterator::next` vs. `LendingIterator::next`'s signature shape**: the crucial visual tell — `fn next(&mut self) -> Option<Self::Item>` (no lifetime relationship expressible) vs. `fn next(&mut self) -> Option<Self::Item<'_>>` (the `'_` ties the returned item directly to this call's borrow); spotting that `<'_>` is the fastest way to recognize a lending-style API in unfamiliar code.
- **`Iterator::by_ref` and adapter chains**: worth noting as *not* a solution to the lending problem — `by_ref` lets you reuse an iterator without consuming it across multiple partial iterations, but it doesn't let `Item` borrow from the iterator's own mutable state; it solves a different, ownership-related problem (reusing an iterator value) rather than the aliasing problem GATs address.

## Return-Position `impl Trait` in Traits (RPITIT) and Async Fn in Traits

### What is it?
RPITIT (stabilized in Rust 1.75, 2023) lets a trait method's return type be `impl Trait` — an opaque, compiler-chosen concrete type — rather than a named associated type. It's the mechanism that made `async fn` directly usable in trait definitions on stable Rust, because `async fn`'s desugared return type (some anonymous future) is exactly the kind of thing you can't easily name as an ordinary associated type without extra ceremony.

### How it works?

Before RPITIT, a trait method could return `impl Trait` in a *free function*, but not inside a trait definition — that gap is what forced `async fn` in traits to wait for language support, since `async fn foo() -> T` is sugar for `fn foo() -> impl Future<Output = T>`, and traits couldn't express that return position at all until RPITIT landed.

```rust
trait DataSource {
    // RPITIT: the concrete iterator type is opaque, chosen by each impl.
    fn read_all(&self) -> impl Iterator<Item = u8>;
}

struct StaticSource(Vec<u8>);

impl DataSource for StaticSource {
    fn read_all(&self) -> impl Iterator<Item = u8> {
        self.0.iter().copied()
    }
}
```

```rust
// Native async fn in traits, stable since Rust 1.75 — desugars to
// something conceptually equivalent to RPITIT under the hood.
trait Fetcher {
    async fn fetch(&self, key: &str) -> String;
}

struct Remote;
impl Fetcher for Remote {
    async fn fetch(&self, key: &str) -> String {
        format!("value for {key}")
    }
}
```

- `fn read_all(&self) -> impl Iterator<Item = u8>` lets `StaticSource` return whatever concrete iterator chain (`iter().copied()`, or a totally different chain in a different impl) it wants, without the trait having to name that concrete type — this is exactly the same ergonomic win `-> impl Iterator` gives free functions, now available on trait methods.
- Before RPITIT, the *only* stable way to express "this trait method returns some iterator/future whose exact type varies per impl" was to add a generic associated type (`type Output;`) that every impl must fill in explicitly, or box everything into a `Box<dyn Iterator<Item = u8>>`/`Pin<Box<dyn Future<...>>>`, paying for a heap allocation and dynamic dispatch even when unnecessary — RPITIT removes that forced trade-off for statically-dispatched (generic, non-`dyn`) use of the trait.
- **The catch**: traits using RPITIT or native `async fn` are, by default, *not* usable as `dyn Trait` objects, because the opaque return type's concrete size isn't knowable through a vtable the way a fixed-size return type is — this is the same **object safety** concept from the Trait Objects chapter (a trait's methods must be callable without knowing `Self`'s concrete type or size), just applied to a return type instead of a `Self`-by-value return; "dyn-compatible" is simply another name for "object-safe," used interchangeably in more recent Rust documentation. It's why the `async-trait` crate's boxing-based macro approach remains relevant for code that needs trait objects specifically.

### What are similar stuff to this?

- **`-> impl Trait` in free functions**: the direct ancestor feature — RPITIT is literally "the same opaque-return-type mechanism, now also legal on trait methods"; anything you already know about `impl Trait` in ordinary function signatures (one concrete type per call site, no way to name it explicitly, auto trait leakage rules) carries over.
- **Associated types (plain, non-generic)**: an older, more explicit alternative for the same "return type varies by implementer" need — an associated type must be named and filled in by every `impl`, giving callers a way to refer to it explicitly (`T::Output`), whereas RPITIT's opaque type has no nameable path at all; choose an associated type when callers need to constrain or reference the returned type by name, RPITIT when they just need to iterate/await/consume it structurally.
- **`Box<dyn Trait>` return types**: the long-standing workaround RPITIT was designed to make often-unnecessary — boxing erases the type at the cost of an allocation and dynamic dispatch; prefer RPITIT for statically-dispatched generic code, keep boxing for genuine `dyn`-object use cases where erasure across heterogeneous implementers is the actual goal.
- **Async GATs (a status note, not a shipped feature)**: combining GATs with async trait methods — e.g., a trait method whose returned future's type depends on a lifetime parameter of an associated type — remains an area of active work in the language; as of this writing, native `async fn` in traits (via RPITIT's machinery) covers the common non-generic-lifetime cases well, but fully general "GAT of a future" patterns still sometimes need the `async-trait` crate or manual `impl Future` machinery to get exactly the lifetime flexibility a hand-written GAT-based trait could express; treat this corner as evolving rather than a settled part of the language.

## Bounding a GAT's Output (`where Self::Item<'a>: Send`)

### What is it?
Because a GAT's concrete type can vary per lifetime (or type) parameter, you sometimes need to constrain *that produced type* — not just `Self` — with a trait bound, e.g., "whatever `Item<'a>` turns out to be for any `'a`, it must be `Send`." This is expressed with a `where` clause on the GAT declaration itself or on a method using it, and it is one of the more failure-prone corners of GATs to get the syntax right on.

### How it works?

```rust
trait AsyncLendingIterator {
    type Item<'a> where Self: 'a;

    // Bound the GAT's own associated type, for every possible 'a:
    fn next(&mut self) -> Option<Self::Item<'_>>
    where
        for<'a> Self::Item<'a>: Send;
}
```

- Read `for<'a> Self::Item<'a>: Send` in two steps. First, `Self::Item<'a>: Send` alone would just say "for *this specific* `'a`, the resulting type must be `Send`" — too narrow, since `next` gets called with a fresh `'a` every time. Second, wrapping it in `for<'a> ...` upgrades that to "for *every possible* `'a`, not just one" — this is itself a higher-ranked trait bound (see the Lifetimes chapter), because the constraint must hold universally across all lifetimes, not just the one lifetime active in this particular method call.
- Without such a bound, generic code that wants to, say, spawn a task holding `Self::Item<'a>` has no way to know whether that's sound — the GAT's *definition* doesn't promise `Send` just because `Self` might be `Send`, since the associated type could be instantiated as something entirely different per implementer.
- This pattern shows up most in library code building generic combinators over lending-style or async traits — application code consuming a single, concrete implementer rarely needs to write these bounds explicitly, since the compiler already knows the concrete `Item<'a>` type at that point and checks `Send`/whatever directly.

### What are similar stuff to this?

- **Plain associated type bounds (`T::Output: Send`)**: the non-generic version of the same idea — bounding a plain associated type is unconditional (there's only one `Output` per impl), whereas bounding a GAT needs the `for<'a>` quantifier specifically because the type varies by the parameter; the extra ceremony is the direct cost of the extra flexibility GATs provide.
- **Higher-ranked trait bounds on closures**: structurally the same "for all lifetimes, this holds" shape covered in depth in the Lifetimes chapter — GAT output bounds are HRTB applied to associated types instead of to `Fn`-family traits, reinforcing that HRTB is a general quantification tool, not a closure-specific feature.
- **`where Self: Sized` on trait methods**: a different but related "constrain the implementer, not just the caller" technique — used to exclude a method from `dyn` compatibility rather than to bound a GAT's output, but both are examples of `where` clauses on trait items doing work beyond ordinary generic-parameter bounding.
