# Traits Deep Dive

Traits are Rust's answer to interfaces, but with more machinery: default methods, supertraits, blanket implementations, coherence rules, and operator overloading are all traits underneath. This chapter goes into how trait resolution actually works, why coherence exists, and where default methods and specialization-adjacent patterns get tricky.

## Defining and implementing traits

### What is it?

A trait is a named set of method signatures (and optionally associated types/constants) that a type can implement, letting you write code that's generic over "any type that can do X" rather than one concrete type. It solves the same problem interfaces solve in other languages, but resolution happens at compile time via monomorphization or a vtable — never through dynamic method lookup on an arbitrary object unless you explicitly opt into `dyn`.

### How it works?

```rust
trait Summary {
    fn summarize(&self) -> String;

    fn preview(&self) -> String { // default method
        format!("Preview: {}", self.summarize())
    }
}

struct Article {
    title: String,
    body: String,
}

impl Summary for Article {
    fn summarize(&self) -> String {
        format!("{}: {}...", self.title, &self.body[..20.min(self.body.len())])
    }
}

fn main() {
    let a = Article { title: String::from("Rust"), body: String::from("Rust is a systems language.") };
    println!("{}", a.summarize());
    println!("{}", a.preview()); // uses the default impl, which calls our summarize
}
```

- `impl Summary for Article` only needs to provide `summarize` — `preview` has a default body and is inherited automatically unless `Article` overrides it.
- Default methods can call other trait methods (including required ones) through `self`, exactly as if `self` were any type implementing the trait — this is how traits like `Iterator` provide dozens of methods (`map`, `filter`, `fold`, ...) on top of a single required `next`.
- There's no runtime dispatch happening here: because `a` is a concrete `Article`, `a.summarize()` is a direct, statically-resolved, inlinable call — traits alone don't imply dynamic dispatch (that's `dyn Trait`, covered in its own chapter).

### Coherence and the orphan rule

Rust enforces **coherence**: for any given `(Trait, Type)` pair, there must be at most one `impl` in the entire compiled program. This is what lets the compiler pick a trait impl unambiguously without any runtime resolution or import-order sensitivity. The **orphan rule** is the mechanism that enforces this across crate boundaries: you can only implement a trait for a type if you own the trait, the type, or both.

You've already used this rule without necessarily naming it — the Book's `impl Display for MyStruct` (or `impl fmt::Display for MyStruct`) pattern is legal precisely because `MyStruct` is a type you own, even though `Display` is a foreign trait from `std`. The orphan rule is just the formal statement of *why* that combination is allowed, and why the reverse — implementing a foreign trait for a foreign type — is not.

```rust
// In your crate:
use std::fmt;

struct Meters(f64);

impl fmt::Display for Meters { // OK: you own `Meters` (local type, foreign trait)
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}m", self.0)
    }
}

// impl fmt::Display for f64 {} // ERROR: orphan rule violation —
// neither `Display` nor `f64` is local to this crate
```

- The orphan rule exists because without it, two crates could each implement the same foreign trait for the same foreign type, and a program depending on both would have no principled way to choose which impl applies — coherence would be broken globally, not just locally.
- "You own the trait" or "you own the type" means: the trait is defined in your crate, or the type is defined in your crate (with some additional nuance for generic type parameters, called the "fundamental type" rules, e.g. `Box<T>` and `&T` get special dispensation).
- This is why the common workaround for "I want to implement a foreign trait for a foreign type" is the **newtype pattern**: wrap the foreign type in a local tuple struct (`struct Meters(f64)` wrapping `f64`), and implement the foreign trait for your new local type instead.

### Blanket implementations

A blanket impl implements a trait for every type satisfying some bound, in one declaration.

```rust
trait Describe {
    fn describe(&self) -> String;
}

impl<T: std::fmt::Debug> Describe for T {
    fn describe(&self) -> String {
        format!("{:?}", self)
    }
}

fn main() {
    println!("{}", 42.describe());
    println!("{}", vec![1, 2, 3].describe());
}
```

- `impl<T: Debug> Describe for T` gives every `Debug` type a `describe` method for free — this is the same technique `impl<T: Iterator> IntoIterator for T` and blanket `From`/`Into` conversions use in std.
- Blanket impls interact with coherence strictly: you can't later add a specific `impl Describe for i32` in the *same* crate, because that would conflict with the blanket impl covering `i32` already — the compiler doesn't do specificity-based overload resolution between overlapping impls. "Specialization" is the (still-unstable) feature that would add exactly that: letting a more-specific impl override a more-general blanket one instead of conflicting with it.
- A classic std example: `impl<T: Display> ToString for T` — this is why every `Display` type automatically gets `.to_string()`, without each type needing its own impl.

### Supertraits

A supertrait declares that implementing your trait requires the type to *also* implement another trait — letting your trait's default methods and documentation rely on that other trait's functionality.

```rust
use std::fmt;

trait Shape: fmt::Display {
    fn area(&self) -> f64;

    fn describe(&self) -> String {
        format!("{self} has area {:.2}", self.area()) // uses Display via supertrait bound
    }
}

struct Circle { radius: f64 }

impl fmt::Display for Circle {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "Circle(r={})", self.radius)
    }
}

impl Shape for Circle {
    fn area(&self) -> f64 { std::f64::consts::PI * self.radius * self.radius }
}
```

- `trait Shape: fmt::Display` means "you may only implement `Shape` for types that already implement `Display`" — the compiler enforces this as a precondition, and it's a compile error to `impl Shape` for a type lacking `Display`.
- Inside `Shape`'s default methods, `self` can be used anywhere a `Display` bound would be required (like `{self}` in `format!`), because the supertrait bound guarantees it — this is exactly analogous to how a generic function's `where T: Display` bound works.
- Supertraits are not inheritance in the OO sense: there's no shared storage, no virtual dispatch relationship, and no way to "override" a supertrait's methods from the subtrait — it's purely a compile-time capability requirement.

### What are similar stuff to this?

- **Interfaces (Java/C#/Go)**: alike in specifying a contract of methods a type must implement; differs because Rust traits can be implemented for foreign types (respecting the orphan rule), carry default methods with access to the full trait hierarchy, and never imply a vtable unless you use `dyn`; prefer traits + generics when you want static dispatch and zero-cost abstraction, matching Go interfaces most closely only when you reach for `dyn Trait`.
- **Abstract classes**: alike in providing default method bodies; differs because traits have no fields and no constructors, and a type can implement any number of traits (no single-inheritance limitation); Rust deliberately has no type-level inheritance at all — composition via multiple trait impls replaces it.
- **Type classes (Haskell)**: alike almost exactly in intent and mechanism — both are compile-time-resolved, ad-hoc-polymorphism constructs with a single-impl-per-type coherence rule; differs mainly in surface syntax and in Rust's additional runtime option (`dyn Trait`) for cases where static dispatch isn't feasible.
- **Duck typing (Python, JS)**: alike in "if it has the right methods, it satisfies the requirement"; differs because Rust's version is checked at compile time and requires an explicit `impl Trait for Type` declaration — there's no implicit structural satisfaction; you cannot pass an arbitrary struct with a matching method name where a trait bound is expected without writing the `impl`.

## Operator overloading and conversion traits

### What is it?

Operators like `+`, `==`, indexing (`[]`), and implicit-ish conversions (`From`/`Into`, `TryFrom`/`TryInto`) are not special compiler magic in Rust — they're ordinary traits (`Add`, `PartialEq`, `Index`, `From`, ...) that the compiler desugars operator syntax into calls to. This means you can overload them for your own types using the same trait mechanism as everything else.

### How it works?

> `type Output = Point;` below is an **associated type** — a placeholder type that each trait implementer fills in, here naming "whatever `add` returns." For now, just read it as "the result type of this operation"; the full mechanics (why traits use these instead of plain generics, and how to define your own) are covered in the Associated Types chapter.

```rust
use std::ops::Add;

#[derive(Debug, Clone, Copy)]
struct Point { x: i32, y: i32 }

impl Add for Point {
    type Output = Point;
    fn add(self, other: Point) -> Point {
        Point { x: self.x + other.x, y: self.y + other.y }
    }
}

fn main() {
    let a = Point { x: 1, y: 2 };
    let b = Point { x: 3, y: 4 };
    let c = a + b; // desugars to Add::add(a, b)
    println!("{c:?}");
}
```

- `a + b` is exactly `Add::add(a, b)` under the hood — the `+` token is purely syntax sugar resolved via the `Add` trait, with `Output` as an associated type determining the result type (it doesn't have to be `Self`).
- Because `Add::add` takes `self` by value, `a` and `b` are moved into the call unless the type is `Copy` (as here) — this trips people up when overloading operators for non-`Copy` types like `Vec`-wrapping structs, where `a + b` consumes both operands.
- You can implement `Add<Rhs>` with a *different* right-hand type (e.g. `impl Add<i32> for Point`) to support mixed-type addition — the generic parameter on `Add<Rhs = Self>` is what makes this possible, defaulting to `Self` when omitted.

`From`/`Into` provide infallible conversions, and implementing `From` gets you `Into` for free via a blanket impl in std.

```rust
struct Celsius(f64);
struct Fahrenheit(f64);

impl From<Celsius> for Fahrenheit {
    fn from(c: Celsius) -> Self {
        Fahrenheit(c.0 * 9.0 / 5.0 + 32.0)
    }
}

fn main() {
    let c = Celsius(100.0);
    let f: Fahrenheit = c.into(); // works because From<Celsius> for Fahrenheit exists
    println!("{}", f.0);
}
```

- `impl<T, U> Into<U> for T where U: From<T>` is a blanket impl in std — implementing `From` is strictly preferred over implementing `Into` directly, because you get both directions of the API for free.
- `?` on function boundaries with `Result` relies on `From` too: `From<E1> for E2` lets `?` automatically convert an inner error type into the function's declared error type — this is why custom error enums implementing `From<io::Error>` (etc.) make `?` "just work" across error types.
- `TryFrom`/`TryInto` are the fallible counterparts, returning `Result` — used when the conversion can fail (e.g., `i32::try_from(some_u64)` fails if the value doesn't fit).

### What are similar stuff to this?

- **Operator overloading (C++, Python `__add__`)**: alike in letting user types hook into built-in syntax; differs because Rust's version is trait-based and coherence-checked, so there's no ambiguity about which overload applies, and each operator maps to exactly one trait method, not a family of dunder methods with subtly different semantics; prefer Rust's explicit `Output` associated type when you need asymmetric operand/result types.
- **Implicit conversions (C++ converting constructors, Kotlin extension functions)**: alike in reducing boilerplate at call sites; differs because Rust never performs an *implicit* `From`/`Into` conversion at a call site — you must call `.into()` or annotate the target type; Rust deliberately avoids C++-style implicit conversion chains, which are a well-known source of surprising overload resolution.
- **`AsRef`/`AsMut`**: alike to `From`/`Into` in being conversion traits; differs because `AsRef`/`AsMut` convert *by reference*, cheaply, and are meant for generic function parameters (`fn print(s: impl AsRef<str>)`) accepting multiple string-like types without allocating, whereas `From`/`Into` typically produce a new owned value.
