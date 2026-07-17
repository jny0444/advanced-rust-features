# API Design Patterns

Good Rust API design leans heavily on the type system to make illegal states unrepresentable and misuse fail to compile, rather than fail at runtime. The patterns in this chapter — newtypes, builders, typestate, sealed traits, extension traits, and zero-cost abstractions — are the standard vocabulary for that style of design, and they show up constantly in idiomatic crates and the standard library itself. This chapter also touches on the Rust API Guidelines, the closest thing the ecosystem has to a shared style bible for public API design.

## Newtype pattern

### What is it?

> **Term used ahead of its definition — the orphan rule:** Rust only lets you write `impl SomeTrait for SomeType` if either the trait or the type is defined in your own crate; if *both* are foreign (defined elsewhere), the `impl` is rejected, specifically to prevent two crates from each defining a conflicting impl of the same foreign trait for the same foreign type with no way to know about each other. This section's `CommaSeparated` example exists entirely to work around that rule.

The newtype pattern wraps an existing type in a single-field struct to create a *distinct* type with its own identity, trait implementations, and invariants — even though, underneath, it's just the wrapped type. You reach for it constantly: to avoid mixing up semantically different values that happen to share a representation (a `UserId` and an `OrderId` both being `u64`), to implement a foreign trait for a foreign type (working around the orphan rule), or to attach validation/invariants to an otherwise-unchecked primitive.

### How it works?

A newtype is just `struct Name(InnerType);` — the wrapping/unwrapping is manual (or via `From`/`Deref`), and the wrapper gets to define its own trait impls independent of the inner type's.

```rust
struct UserId(u64);
struct OrderId(u64);

fn charge_user(user: UserId, amount_cents: u64) {
    println!("charging user {} amount {}", user.0, amount_cents);
}

fn demo() {
    let user = UserId(42);
    let order = OrderId(42);
    charge_user(user, 1000);
    // charge_user(order, 1000); // compile error: OrderId is not UserId
    let _ = order;
}

// Orphan-rule workaround: implement a foreign trait (Display) for a
// foreign type (Vec<T>) by wrapping it in a local newtype.
struct CommaSeparated(Vec<i32>);

impl std::fmt::Display for CommaSeparated {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let parts: Vec<String> = self.0.iter().map(|n| n.to_string()).collect();
        write!(f, "{}", parts.join(", "))
    }
}

// A validating newtype: the only way to get one is through `new`,
// which enforces the invariant once and for all.
struct EmailAddress(String);

impl EmailAddress {
    fn new(raw: &str) -> Result<Self, &'static str> {
        if raw.contains('@') {
            Ok(EmailAddress(raw.to_string()))
        } else {
            Err("invalid email address")
        }
    }
}
```

- `UserId` and `OrderId` are both, at the machine level, a `u64` — but the type checker treats them as completely unrelated types, catching the `charge_user(order, ...)` mistake at compile time instead of as a runtime bug (e.g., a customer accidentally charged against the wrong ID).
- `CommaSeparated` demonstrates the orphan-rule workaround: you can't `impl Display for Vec<i32>` directly (neither the trait nor the type is local to your crate), but wrapping `Vec<i32>` in a local struct sidesteps the rule entirely, since the newtype itself *is* local.
- `EmailAddress::new` is the "validated newtype" variant of this pattern: because the inner `String` field is private, the *only* way to construct an `EmailAddress` from outside the module is through `new`, which enforces the `@`-check — once constructed, every function that takes an `EmailAddress` can trust the invariant without re-checking it.
- Newtypes are also the standard technique combined with `#[repr(transparent)]` when the wrapper additionally needs to be ABI-identical to its inner type for FFI purposes (see [Repr and Memory Layout](./repr-layout.md)).

### What are similar stuff to this?

- **Type aliases (`type UserId = u64;`)**: alike in both being ways to give a type a more meaningful name; differs completely in strength — a type alias is *not* a distinct type at all (it's fully interchangeable with the aliased type, so `charge_user(order_id_alias, ...)` would compile fine even if it's a bug), while a newtype is a genuinely separate type the compiler enforces; prefer a newtype whenever you actually want to prevent mixups, use an alias only for pure readability with no safety intent.
- **`PhantomData`-parameterized newtypes**: alike in extending the same idea; differs by adding a *generic* marker type parameter for compile-time-only distinctions (e.g., `Id<User>` vs. `Id<Order>` sharing one generic newtype definition) rather than writing a separate struct per domain concept — see [PhantomData and Variance](./phantomdata-variance.md) for the mechanics.
- **Validated constructors without a wrapper type (a free function returning `Result`)**: alike in also enforcing validation before use; differs because without a distinct wrapping type, nothing stops a caller from constructing an *unvalidated* value of the same underlying type elsewhere and passing it in anyway — the newtype's real strength is that private-field construction control makes bypassing validation impossible, not just discouraged.

## Builder pattern

### What is it?

The builder pattern separates *constructing* a complex value (often with many optional fields or configuration options) from the value itself, via a dedicated builder type with chainable, self-consuming (or `&mut self`-returning) setter methods and a final `build()` step. It's the idiomatic Rust answer to "this struct has 8 fields, 6 of them optional, and I don't want 12 different constructor overloads" — a problem Rust's lack of default-argument overloading makes this pattern especially common for.

### How it works?

A builder struct mirrors the target type's fields (often with `Option<T>` for anything optional), setter methods return `Self` for chaining, and `build()` validates and assembles the final value.

```rust
#[derive(Debug)]
pub struct HttpRequest {
    url: String,
    method: String,
    headers: Vec<(String, String)>,
    timeout_ms: u64,
}

pub struct HttpRequestBuilder {
    url: String,
    method: String,
    headers: Vec<(String, String)>,
    timeout_ms: u64,
}

impl HttpRequestBuilder {
    pub fn new(url: impl Into<String>) -> Self {
        Self {
            url: url.into(),
            method: "GET".to_string(),
            headers: Vec::new(),
            timeout_ms: 30_000,
        }
    }

    pub fn method(mut self, method: impl Into<String>) -> Self {
        self.method = method.into();
        self
    }

    pub fn header(mut self, key: impl Into<String>, value: impl Into<String>) -> Self {
        self.headers.push((key.into(), value.into()));
        self
    }

    pub fn timeout_ms(mut self, timeout_ms: u64) -> Self {
        self.timeout_ms = timeout_ms;
        self
    }

    pub fn build(self) -> HttpRequest {
        HttpRequest {
            url: self.url,
            method: self.method,
            headers: self.headers,
            timeout_ms: self.timeout_ms,
        }
    }
}

fn demo() {
    let request = HttpRequestBuilder::new("https://example.com")
        .method("POST")
        .header("Content-Type", "application/json")
        .timeout_ms(5_000)
        .build();
    println!("{request:?}");
}
```

- Each setter takes `mut self` (by value, not `&mut self`) and returns `Self` — this "consuming builder" style allows fluent chaining (`.method(..).header(..).timeout_ms(..)`) in a single expression, at the cost of not being able to reuse a builder variable after a setter call without reassigning it, which is almost always the desired behavior anyway.
- `impl Into<String>` on setter parameters is a small but very common ergonomic touch — callers can pass a `&str` or an owned `String` interchangeably without the builder's API needing multiple overloads.
- `build()` is the natural place to enforce cross-field invariants that individual setters can't check in isolation (e.g., "if `method` is `GET`, `headers` shouldn't include a `Content-Length`") — for builders where `build()` can fail, it should return `Result<HttpRequest, BuildError>` rather than panicking, following the error-handling guidance from the previous chapter.
- Compare this to giving `HttpRequest` itself a constructor with four parameters (`HttpRequest::new(url, method, headers, timeout_ms)`) — callers would have to remember positional argument order and couldn't omit optional ones; the builder trades a bit of boilerplate for much better call-site readability and default handling.

### What are similar stuff to this?

- **`Default` + struct update syntax (`..Default::default()`)**: alike in also solving "many optional fields, don't want a giant constructor"; differs because it requires all fields to be public (or at least constructible via literal syntax) and offers no method chaining or validation step — a lighter-weight alternative that works well when there's no cross-field validation needed and the struct's fields are meant to be directly settable.
- **Named/keyword arguments (Python, Kotlin)**: alike in solving the same underlying UX problem (many optional, named parameters); differs because Rust has no native named-argument syntax at all — the builder pattern (or struct-literal-as-arguments) is the idiomatic Rust substitute for what other languages solve directly in their function-call syntax.
- **Typestate builders**: alike in being a builder; differs by using *distinct types* per builder stage to enforce, at compile time, that required fields are set before `build()` is even callable — a stricter, more type-heavy variant of the plain builder shown above, covered in detail next.

## Typestate pattern

### What is it?

The typestate pattern encodes an object's *state* (not just its data) in its *type*, so that operations only valid in a particular state are only defined (compile) for that state's type — invalid state transitions or out-of-order operations become compile errors instead of runtime panics or silent bugs. It's the strongest tool in this chapter for "make invalid usage unrepresentable," at the cost of some extra types and less flexibility for genuinely dynamic state machines.

### How it works?

Each state gets its own (often zero-sized-data-bearing) struct type, and methods that transition between states consume `self` and return the *next* state's type — so you literally cannot call a "connected-only" method on a "disconnected" value, because that method doesn't exist on that type.

```rust
pub struct Disconnected;
pub struct Connected {
    session_id: u64,
}

pub struct Connection<State> {
    state: State,
    host: String,
}

impl Connection<Disconnected> {
    pub fn new(host: impl Into<String>) -> Self {
        Connection { state: Disconnected, host: host.into() }
    }

    pub fn connect(self) -> Connection<Connected> {
        println!("connecting to {}...", self.host);
        Connection { state: Connected { session_id: 1 }, host: self.host }
    }
}

impl Connection<Connected> {
    pub fn send(&self, data: &str) {
        println!("[session {}] sending: {data}", self.state.session_id);
    }

    pub fn disconnect(self) -> Connection<Disconnected> {
        println!("disconnecting session {}", self.state.session_id);
        Connection { state: Disconnected, host: self.host }
    }
}

fn demo() {
    let conn = Connection::new("db.example.com");
    let conn = conn.connect();
    conn.send("SELECT 1"); // only callable on Connection<Connected>
    let _conn = conn.disconnect();
    // conn.send("..."); // compile error: `conn` was consumed by disconnect()
}
```

- **Naming the trick:** `Disconnected` and `Connected` here are sometimes called "phantom state types" or "marker types" in typestate write-ups — `Disconnected` is a genuinely zero-sized unit struct that exists purely to be a distinct type for the generic parameter to latch onto, while `Connected` happens to also carry real data (`session_id`) alongside its role as a state marker. Whether a given state type stores real data or stays zero-sized is a per-state design choice; what makes the pattern "typestate" is that `State` in `Connection<State>` selects which *methods* are available, not just what data is present.
- `send` simply does not exist on `Connection<Disconnected>` — there's no runtime "are we connected?" check anywhere in this code, because the *type* `Connection<Disconnected>` has no `send` method at all; the compiler rejects misuse before the program ever runs.
- `connect`/`disconnect` take `self` by value and return a *different* generic instantiation of `Connection<State>` — this consumes the old state's value entirely, so you can't accidentally keep using a stale `Connection<Disconnected>` handle after calling `.connect()` on it (it's moved).
- This is a heavier-weight pattern than a plain builder or a runtime `enum State { Disconnected, Connected(u64) }` field — it's worth the extra type machinery specifically when getting the sequencing wrong would be a real bug you want caught at compile time (protocol implementations, hardware/session handles, builders with required-field ordering).
- The standard library's own `std::process::Command` doesn't use full typestate, but crates like embedded HAL libraries (GPIO pin state: `Input`/`Output` modes) and HTTP client builders often do — it's especially popular wherever a physical or protocol-level state machine has real "this operation is nonsensical in that state" constraints.

### What are similar stuff to this?

- **Runtime state enums (`enum State { Disconnected, Connected }`)**: alike in tracking the same underlying concept (what state is this in); differs because a runtime enum requires a runtime check (`match`/`if let`) before every state-dependent operation, and a wrong check is a runtime bug, not a compile error — prefer typestate when misuse should be *impossible* to compile, prefer a runtime enum when the state genuinely needs to be inspected/branched on dynamically (e.g., stored in a collection of mixed-state connections) since typestate types can't easily be stored homogeneously in one `Vec`.
- **The builder pattern**: alike in also structuring a sequence of construction steps; differs because a plain builder's setters don't usually prevent calling `build()` before required fields are set (that's typically a runtime check inside `build()`) — a "typestate builder" merges the two patterns, using distinct builder types per set of fields-so-far to make `build()` itself only callable once all required setters have run.
- **Session types / protocol state machines in other languages**: alike conceptually (type-level protocol enforcement) — this is a well-known pattern outside Rust too (e.g., session types in academic PL research, or phantom-typed builders in Java/Scala); Rust's ownership model (consuming `self` on transition) makes it particularly natural to express compared to languages without move semantics, where you'd need extra discipline to prevent reuse of a "consumed" state object.

## Sealed traits

### What is it?

A sealed trait is a public trait that other crates can *use* (call its methods, write bounds against it) but cannot *implement* for their own types — achieved by making the trait depend on a private, crate-internal "seal" that downstream crates have no way to satisfy. You reach for this when you want to expose a trait as part of your public API (for extensibility within your crate, or for expressing "this closed set of types") while retaining full control over which types can ever implement it, so you're free to add methods to the trait later without it being a breaking change for downstream implementers (since there are none).

### How it works?

The standard technique: a private (or `pub(crate)`) marker trait/module that the public trait requires as a supertrait bound; external crates can see the public trait but cannot name or satisfy the private seal.

```rust
mod sealed {
    pub trait Sealed {}
}

pub trait Shape: sealed::Sealed {
    fn area(&self) -> f64;
}

pub struct Circle {
    pub radius: f64,
}

pub struct Square {
    pub side: f64,
}

impl sealed::Sealed for Circle {}
impl Shape for Circle {
    fn area(&self) -> f64 {
        std::f64::consts::PI * self.radius * self.radius
    }
}

impl sealed::Sealed for Square {}
impl Shape for Square {
    fn area(&self) -> f64 {
        self.side * self.side
    }
}

// In a downstream crate:
// struct Triangle { base: f64, height: f64 }
// impl Shape for Triangle { ... }
// ERROR: the trait bound `Triangle: sealed::Sealed` is not satisfied.
// Note this isn't just "Sealed happens to not be implemented" — the
// downstream crate has no *path* to `sealed::Sealed` at all (the module
// is private), so it cannot write `impl sealed::Sealed for Triangle`
// to fix this even if it wanted to. That unreachability is the seal.
```

- The `sealed` module (and its `Sealed` trait) is never made `pub` outside the crate — external code can see `Shape` in the docs and call `.area()` on values of types that implement it, but has no syntactic way to write `impl sealed::Sealed for MyType` since the path itself isn't reachable.
- This is exactly the technique the standard library and many popular crates (`serde`, tokio's internals) use to expose "implement this for these specific known types only" traits without an unstable/private-API workaround — it's a fully stable, safe-Rust pattern, not a compiler feature.
- The main benefit over an unsealed public trait: you can add a new method to `Shape` in a later version with a default implementation, and it's *guaranteed* non-breaking, because you also control every existing implementation (there are no external ones to break) — without sealing, adding a method to a public trait without a default is always a breaking change for any external implementer.
- Sealing is a one-way design decision to communicate clearly in documentation — it deliberately closes off extensibility, so use it when "only these types should ever implement this" is a real design intent (e.g., modeling a fixed, closed set of variants), not merely a default you forgot to reconsider.

### What are similar stuff to this?

- **Private/`pub(crate)` traits entirely**: alike in also restricting implementation; differs because a fully private trait can't even be *named* or used in downstream trait bounds at all — sealing specifically preserves the ability for external code to use the trait (call its methods, bound generics on it) while only blocking new implementations, a more surgical restriction.
- **Enums as a closed set of variants**: alike in the underlying design goal ("this is a fixed, known set of possibilities, don't let anyone add more"); differs because an enum's "closed set" is a set of *variants* within one type, while a sealed trait's closed set is a set of *implementing types* — prefer an enum when the alternatives are truly just data variants, prefer a sealed trait when each alternative needs genuinely different associated behavior/methods or already exists as separate types you don't want to collapse into one enum.
- **`#[non_exhaustive]`**: alike in also being about controlled forward-compatibility for public API evolution; differs because it targets enums/structs (preventing exhaustive `match` or struct-literal construction from downstream crates, so you can add variants/fields later) rather than traits — both patterns share the same underlying motivation (let the API evolve without breaking downstream code) applied to different kinds of items.

## Extension traits

### What is it?

An extension trait adds new methods to a type you don't own (often a foreign type like `str`, `Iterator`, or a type from another crate) by defining a new trait with those methods and a blanket `impl` for the target type — working within the orphan rule (you can't `impl` a foreign trait for a foreign type, but you *can* define your own local trait and implement it for a foreign type). This is how the ecosystem adds ergonomic, method-call-syntax functionality to types like `Iterator` (`itertools`) or `str` (various string-utility crates) without needing changes to the standard library itself.

### How it works?

Define a trait with the desired method(s), provide a default implementation in terms of the target type's existing capabilities, and `impl` it for the target type(s) — callers just `use` the trait to get the new methods via method-call syntax.

```rust
trait StrExt {
    fn is_palindrome(&self) -> bool;
}

impl StrExt for str {
    fn is_palindrome(&self) -> bool {
        let cleaned: String = self.chars().filter(|c| c.is_alphanumeric()).collect();
        let lowered = cleaned.to_lowercase();
        lowered.chars().eq(lowered.chars().rev())
    }
}

trait IteratorExt: Iterator {
    fn second(mut self) -> Option<Self::Item>
    where
        Self: Sized,
    {
        self.next();
        self.next()
    }
}

impl<T: Iterator> IteratorExt for T {}

fn demo() {
    println!("{}", "A man a plan a canal Panama".is_palindrome()); // true
    println!("{}", "hello".is_palindrome()); // false

    let v = vec![10, 20, 30];
    println!("{:?}", v.into_iter().second()); // Some(20)
}
```

- `impl StrExt for str` is legal even though neither `StrExt` nor `str` is... wait, `StrExt` *is* local (we defined it), which is exactly what makes this compile — the orphan rule only blocks implementing a *foreign* trait for a *foreign* type; a local trait for a foreign type is always fine.
- `IteratorExt: Iterator` with a *blanket* `impl<T: Iterator> IteratorExt for T {}` is the idiomatic way to extend an entire trait's worth of types at once (every `Iterator` implementor automatically gets `.second()`) rather than extending one concrete type at a time.
- `impl<T: Iterator> IteratorExt for T {}` has a genuinely empty body, and that's legal Rust, not a typo: a trait `impl` block only needs to provide bodies for methods that don't already have a default in the trait definition. Since `IteratorExt::second` is defined with a full body directly in the `trait` declaration, every type satisfying the `impl`'s bounds automatically gets that default method for free — the `impl` block's only remaining job is asserting "yes, `T: Iterator` holds," with nothing left to fill in. This is the standard shape for extension traits, since there's usually nothing type-specific to customize per implementor.
- Callers need to bring the extension trait into scope with `use` for the methods to be visible (`use crate::StrExt;`) — this is a real ergonomic cost of the pattern (an extra import), and it's exactly why crates like `itertools` document "add `use itertools::Itertools;`" prominently.

### What are similar stuff to this?

- **Free functions (`fn is_palindrome(s: &str) -> bool`)**: alike in providing equivalent functionality; differs entirely in call-site ergonomics — a free function requires `is_palindrome(my_string)`, while an extension trait enables `my_string.is_palindrome()`, chaining naturally with other method calls (`s.trim().is_palindrome()`); prefer extension traits specifically when method-chaining ergonomics matter, prefer free functions when you don't want to force callers to add an extra `use` import for one-off usage.
- **Inherent methods (if you owned the type)**: alike in also being methods; differs because inherent methods require you to own the type (defined in the same crate as the type, or via a newtype) — extension traits exist specifically to work around *not* owning the type, at the cost of needing an explicit trait import at every call site.
- **Monkey-patching (Ruby, JavaScript prototype extension)**: alike in the surface goal (add behavior to a type you didn't define); differs enormously in safety — monkey-patching mutates the type globally and can silently conflict across libraries or override existing methods, while a Rust extension trait is scoped, requires explicit opt-in via `use`, and can never silently collide with or override another crate's inherent or trait methods on the same type.

## Zero-cost abstractions

### What is it?

A zero-cost abstraction is a language feature or pattern that provides ergonomic, high-level structure at compile time while compiling down to code that's just as efficient as the low-level equivalent you'd have written by hand — "zero-cost" meaning you don't pay a *runtime* penalty for the abstraction, though you may pay in compile time or binary size. This is a foundational design philosophy in Rust (iterators, generics via monomorphization, newtypes, smart pointers with no vtable when unboxed) rather than a single pattern — but it's worth naming explicitly because it's the underlying justification for *why* Rust API designers reach for types and abstraction layers as liberally as they do.

### How it works?

The classic demonstration: a hand-written loop versus an iterator chain compiling to equivalent (often identical) machine code, because generics are monomorphized (a fresh, specialized copy of the code is generated per concrete type, with no runtime dispatch overhead) and iterator adapters are aggressively inlined.

```rust
fn sum_manual(data: &[i32]) -> i32 {
    let mut total = 0;
    for i in 0..data.len() {
        if data[i] % 2 == 0 {
            total += data[i];
        }
    }
    total
}

fn sum_iterator(data: &[i32]) -> i32 {
    data.iter().filter(|&&x| x % 2 == 0).sum()
}

// Both typically compile to the same machine code once optimized —
// the iterator version is not "slower but nicer to read," it's the
// same generated instructions with better ergonomics and safety
// (no manual indexing, so no possibility of an off-by-one bug).
```

Don't just take "compiles to the same code" on faith — it's directly checkable. Paste both functions into [godbolt.org](https://godbolt.org) (the Compiler Explorer) with the Rust compiler and `-O` optimizations on, and compare the generated assembly for `sum_manual` and `sum_iterator` side by side; or, locally, install `cargo-show-asm`/`cargo-asm` and run `cargo asm your_crate::sum_iterator` to see the same thing without leaving your terminal. Making a habit of checking claims like this against the actual generated assembly, rather than trusting "the compiler probably optimizes this," is a genuinely useful skill once you start caring about performance.

- The newtype pattern from earlier in this chapter is itself zero-cost: `UserId(u64)` has *exactly* the same runtime representation and performance characteristics as a bare `u64` — the extra type-safety is entirely a compile-time construct, with the wrapper erased by the time you have machine code.
- Generic functions are monomorphized (a distinct compiled copy per concrete type substitution) rather than using runtime dispatch — this is precisely what makes `Vec<T>::push` for a `Vec<i32>` just as fast as a hand-written `i32`-specific push function would be, at the cost of larger binaries when a generic function is instantiated with many different types (a real, non-runtime cost of the abstraction).
- Contrast with `dyn Trait` (trait objects, see [Trait Objects and dyn](./trait-objects.md)): dynamic dispatch through a vtable is a small, real runtime cost (an indirect call, no inlining across the call) — it's a deliberate, *not* zero-cost trade-off you make explicitly by writing `dyn` or `Box<dyn Trait>`, precisely because sometimes you need runtime polymorphism (heterogeneous collections, plugin systems) and are willing to pay a small, predictable cost for it.
- "Zero-cost" is always relative to "the best hand-written equivalent for this specific job" — it doesn't mean *free* in an absolute sense (allocation, IO, and algorithmic complexity still cost what they cost), it means the abstraction layer itself adds nothing beyond what the underlying operation already required.

### What are similar stuff to this?

- **C++ templates**: alike in being the direct historical inspiration — template instantiation is also a monomorphization-style, zero-runtime-cost generics mechanism; differs mainly in ergonomics and error messages (Rust's trait bounds produce much clearer constraint errors than C++ template SFINAE-era error messages, though C++20 concepts closed much of this gap) — the underlying zero-cost mechanism is genuinely very similar between the two languages.
- **`dyn Trait` / dynamic dispatch**: covered above as the explicit *non*-zero-cost alternative — the important thing to internalize is that Rust makes you opt into the costed version syntactically (`dyn`, `Box<dyn ...>`), so the *default* path (generics, `impl Trait`) stays zero-cost unless you deliberately reach for dynamic dispatch.
- **Java/C# generics (type erasure)**: alike in surface syntax (`List<T>`); differs fundamentally in mechanism — those languages erase generic type information at compile time and use runtime casts/checks instead, meaning their generics are *not* zero-cost in the same sense (there's real runtime overhead and, historically, boxing costs for primitives) — Rust's monomorphization trades larger binaries for the absence of that runtime tax.
- **Rust API Guidelines' "predictability" and "flexibility" checklists**: not a runtime-cost concept, but a related design-philosophy touchstone — the [Rust API Guidelines](https://rust-lang.github.io/api-guidelines/) (covering naming conventions, trait implementation checklists like deriving `Debug`/`Clone`/`Default` where sensible, and documentation norms) codify the broader ecosystem consensus on what "idiomatic" public API design looks like, of which zero-cost abstraction is one pillar among several (naming, dependability, and documentation being the others) — worth skimming in full once you're designing a public-facing crate, since it catches many small inconsistencies (like inconsistent `new` vs. `with_*` constructor naming) that this chapter's patterns don't individually address.
