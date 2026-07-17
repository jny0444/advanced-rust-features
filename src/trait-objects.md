# Trait Objects and `dyn`

Generics with trait bounds give you static dispatch: the compiler knows the concrete type at every call site and generates specialized code. Sometimes you genuinely need to erase the concrete type — store a `Vec` of heterogeneous types behind one interface, or avoid code bloat from monomorphizing over dozens of types. That's what `dyn Trait` is for. This chapter covers how vtables work, object safety rules, and the sizedness issues that come with type erasure.

## `dyn Trait` and vtables

### What is it?

`dyn Trait` is a type-erased, dynamically-sized type representing "some type that implements `Trait`, I don't know which at compile time." Because the compiler can't know the concrete type's size or its method addresses ahead of time, `dyn Trait` is only ever used behind a pointer (`&dyn Trait`, `Box<dyn Trait>`, `Rc<dyn Trait>`, ...), and calls to its methods go through a vtable — a table of function pointers — instead of being resolved and inlined at compile time.

### How it works?

```rust
trait Speak {
    fn say(&self) -> String;
}

struct Dog;
struct Cat;

impl Speak for Dog {
    fn say(&self) -> String { String::from("Woof") }
}
impl Speak for Cat {
    fn say(&self) -> String { String::from("Meow") }
}

fn main() {
    let animals: Vec<Box<dyn Speak>> = vec![Box::new(Dog), Box::new(Cat)];
    for a in &animals {
        println!("{}", a.say()); // dynamic dispatch: resolved via vtable at runtime
    }
}
```

- `Vec<Box<dyn Speak>>` can hold `Dog`s and `Cat`s side by side because each `Box<dyn Speak>` is the same size (one pointer to data + one pointer to vtable — technically a **"fat pointer,"** new vocabulary explained just below) regardless of the concrete type inside.
- `a.say()` doesn't know at compile time whether `a` points to a `Dog` or a `Cat` — it loads the function pointer for `say` out of the vtable attached to that specific trait object and calls through it. This is one indirect (and generally non-inlinable) call per invocation.
- Contrast with `fn call_speak<T: Speak>(x: T) { x.say(); }` — that version gets a separate monomorphized copy of `call_speak` compiled for every concrete `T` used, with `x.say()` resolved and often inlined directly. `dyn` trades that specialization and inlining for a single shared function body and runtime flexibility.

"Fat pointer" is new vocabulary worth pausing on: an ordinary reference (`&T`) is one word — just an address. A **fat pointer** is any pointer that carries a second word of metadata alongside the address (a slice reference `&[T]` is the other common example, pairing an address with a length). For `dyn Trait`, that second word is the vtable pointer described below.

A `dyn Trait` fat pointer is, concretely, two words: a data pointer and a vtable pointer.

```text
&dyn Speak  ==  { data: *const (), vtable: *const VTable }
VTable      ==  { drop_in_place, size, align, say: fn(*const ()) -> String, ... }
```

- The vtable also stores the size, alignment, and a drop function for the concrete type — this is how `Box<dyn Speak>` knows how to correctly deallocate the underlying `Dog` or `Cat` even though the `Box`'s static type has no idea which one it is.
- Constructing `Box::new(Dog) as Box<dyn Speak>` (or the implicit coercion in the `vec![...]` above) is where the vtable pointer gets attached — this coercion is only valid if `Dog: Speak`, checked at the coercion site.
- Quick refresher: `Sized` is the marker trait meaning "the compiler knows this type's exact size at compile time" — almost every type you've used so far (`i32`, `String`, your own structs) is `Sized` automatically. Trait objects are one of the few types that *aren't* — the whole point of erasing the concrete type is that the compiler no longer knows how big it is, since a `Dog` and a `Cat` behind the same `dyn Speak` might be different sizes. You'll see this written as `dyn Trait: !Sized`; the `!` here is descriptive shorthand for "does not implement `Sized`," not a bound you'd write yourself. Because of this, you can never have a bare `dyn Trait` local variable or field — only behind `&`, `Box`, `Rc`, `Arc`, or similar pointer types that can carry the extra vtable word.

### Object safety

Not every trait can be turned into a trait object. A trait is **object-safe** only if all its methods can be called without knowing the concrete `Self` type at the call site — the `!Sized` nature of `dyn Trait` covered just above is exactly why size-dependent methods (below) are the ones that trip this up.

```rust
trait Cloneable {
    fn clone_it(&self) -> Self; // NOT object-safe: returns Self by value
}

trait Comparable {
    fn compare<T>(&self, other: &T) -> bool; // NOT object-safe: generic method
}

// Both of the above cannot be used as `dyn Cloneable` / `dyn Comparable`
```

- A method returning `Self` by value can't be part of a vtable, because the vtable has no idea how large `Self` is at the call site — every concrete implementer might have a different size, but the call site only has a fat pointer, not a size.
- A generic method (`fn compare<T>`) can't be part of a vtable either, because a vtable is one fixed table of function pointers — it would need a separate entry for every possible `T` ever used, which is unbounded and unknowable at trait-object-construction time.
- The standard fixes: replace `-> Self` with `-> Box<Self>` (heap-allocate so size doesn't matter) — this is exactly why `Clone` isn't object safe but you'll see `dyn_clone`-style crates work around it by requiring `Box<dyn Trait>` returns instead. For generic methods, you can often move the generic parameter to the trait itself (making one trait object per instantiation) or provide a non-generic, `dyn`-compatible entry point.

`Self: Sized` bounds on individual methods opt them out of the vtable while keeping the rest of the trait object-safe:

```rust
trait Factory {
    fn build() -> Self where Self: Sized; // excluded from the vtable
    fn describe(&self) -> String;          // still object-safe
}

// `dyn Factory` is valid — it just can't call `build()` through the trait object
```

- `where Self: Sized` on a method tells the compiler "don't require this method to be callable dynamically" — since `dyn Factory` is never `Sized`, this bound can never be satisfied for a trait object, so the method is simply omitted from the vtable and uncallable via `dyn Factory` (a compile error if you try).
- This is how `Iterator` stays object-safe despite having provided methods like `collect::<Vec<_>>()` that are generic: `collect` itself has a `Self: Sized` bound (implicitly, via its signature), so it's simply excluded from `dyn Iterator`'s vtable. A non-generic method like `next(&mut self) -> Option<Self::Item>` has no such problem and works directly on a trait object:

```rust
fn sum_first_two(it: &mut dyn Iterator<Item = i32>) -> i32 {
    it.next().unwrap_or(0) + it.next().unwrap_or(0)
}

fn main() {
    let mut v = vec![1, 2, 3].into_iter();
    println!("{}", sum_first_two(&mut v)); // works: next() doesn't need Self: Sized
}
```

### Static vs. dynamic dispatch trade-offs

```rust
fn static_dispatch(items: &[impl Speak]) {
    for i in items { println!("{}", i.say()); } // monomorphized per concrete type
}

fn dynamic_dispatch(items: &[Box<dyn Speak>]) {
    for i in items { println!("{}", i.say()); } // one shared function body
}
```

- `impl Speak` in a parameter position is sugar for a generic `<T: Speak>` — `static_dispatch` gets compiled once per distinct type of slice passed in, enabling inlining and, often, autovectorization, at the cost of larger binary size if used with many types.
- `dynamic_dispatch` compiles to a single function regardless of how many `Speak` implementors exist — smaller code size, no per-type specialization, and each call goes through the vtable indirection.
- The rule of thumb: default to generics (`impl Trait`/`<T: Trait>`) for hot paths and library APIs where callers benefit from inlining; reach for `dyn Trait` when you need heterogeneous collections, plugin-style registries, or to cut compile times/binary size in cold paths with many implementors.

### `impl Trait` in argument and return position

`impl Trait` is a related but distinct feature from `dyn Trait` — it's compile-time, anonymous generics sugar, not type erasure.

```rust
fn make_speaker() -> impl Speak {
    Dog // caller gets "some concrete Speak-implementing type," compiler knows it's Dog
}

fn take_speaker(s: impl Speak) { // sugar for fn take_speaker<T: Speak>(s: T)
    println!("{}", s.say());
}
```

- `-> impl Speak` hides the concrete return type from callers (they can't name it or assume it's `Dog`) while the compiler fully knows the concrete type internally — this enables returning unnameable types like closures or `impl Iterator` chains without boxing.
- `impl Trait` in return position can only return *one* concrete type per function — you can't conditionally return `Dog` in one branch and `Cat` in another from a function declared `-> impl Speak` (that requires `Box<dyn Speak>` instead, paying the vtable cost for the flexibility).
- `impl Trait` in argument position is purely sugar for a generic parameter and still gets monomorphized — it is not related to dynamic dispatch at all, despite the syntactic similarity to `dyn Trait`.

### What are similar stuff to this?

- **Generics / static dispatch (`<T: Trait>`, `impl Trait`)**: alike in both being ways to write code polymorphic over trait implementers; differs because generics resolve at compile time via monomorphization (zero-cost, no vtable, larger binary), while `dyn` resolves at runtime via vtable (one shared body, indirect calls); prefer generics unless you specifically need type erasure or heterogeneous storage.
- **Virtual functions / vtables (C++)**: alike almost exactly in mechanism — both use a table of function pointers attached to (or alongside) the object; differs because C++ vtables are attached via a hidden pointer embedded *in* the object itself (every polymorphic object carries the vtable pointer inline), while Rust's vtable pointer lives in the *fat pointer* (`&dyn Trait`) rather than in the data, so plain data types stay vtable-free until you erase them.
- **Enums with variants (closed polymorphism)**: alike in letting one type represent several "shapes" of data; differs because an `enum` is a closed, exhaustively-matchable set known at compile time, while `dyn Trait` is open — any downstream crate can add a new implementer without modifying your code; prefer enums when the set of variants is fixed and known, `dyn Trait` for open-ended extensibility (e.g., plugin systems).

## Downcasting and auto-trait bounds on trait objects

### What is it?

`dyn Trait` erases the concrete type, but sometimes you need to recover it — `std::any::Any` provides exactly this, a safe, checked downcast from a type-erased trait object back to a concrete type. Separately, trait objects can carry extra **auto trait** bounds (`dyn Trait + Send + Sync`) that widen the vtable-less guarantees the compiler enforces about the erased type, since auto traits (`Send`, `Sync`, `Unpin`) aren't part of the vtable at all — they're checked structurally wherever the trait object is used.

Recall `Send` and `Sync` from the Book's concurrency chapter: `Send` means a type can be safely transferred to another thread, and `Sync` means it can be safely shared between threads via a reference. Those same two traits show up here because a trait object hides its concrete type, and with it, any automatic guarantee about thread-safety — so if you need one, you have to spell it out in the trait object's type itself.

### How it works?

```rust
use std::any::Any;

trait Component: Any {
    fn as_any(&self) -> &dyn Any;
}

struct Position { x: f32, y: f32 }
impl Component for Position {
    fn as_any(&self) -> &dyn Any { self }
}

fn try_get_position(c: &dyn Component) -> Option<&Position> {
    c.as_any().downcast_ref::<Position>()
}

fn main() {
    let p = Position { x: 1.0, y: 2.0 };
    let boxed: Box<dyn Component> = Box::new(p);
    if let Some(pos) = try_get_position(boxed.as_ref()) {
        println!("{} {}", pos.x, pos.y);
    }
}
```

- `Any::downcast_ref::<T>()` checks a hidden `TypeId` embedded per concrete type (computed from the type itself, not from any value) and returns `Some(&T)` only if the erased value's actual concrete type matches `T` exactly — it's a checked cast, never UB, and returns `None` on mismatch rather than crashing.
- `Any` itself requires `'static` (no borrowed data) because `TypeId` comparison alone can't account for differing lifetimes on otherwise-identical generic types — this is a common surprise when trying to downcast a type containing non-`'static` references.
- This pattern (a helper `as_any` method returning `&dyn Any`) is the idiomatic way to bolt downcasting onto a custom trait, since `Any` alone doesn't know about your trait's other methods — it's how entity-component-system libraries and plugin architectures recover concrete types from a heterogeneous `Vec<Box<dyn Component>>`.

Auto traits like `Send` and `Sync` aren't part of a trait's vtable — they're structural properties the compiler derives independently, and a `dyn Trait` type only implements them if you explicitly say so in the trait object's type:

```rust
fn spawn_worker(job: Box<dyn Fn() + Send + 'static>) {
    std::thread::spawn(job);
}

fn main() {
    let data = vec![1, 2, 3];
    spawn_worker(Box::new(move || println!("{data:?}")));
}
```

- `Box<dyn Fn() + Send + 'static>` bundles three requirements into the trait object's type: callable with no arguments, safely transferable across a thread boundary, and containing no non-`'static` borrows — `thread::spawn` requires exactly this combination.
- Without `+ Send`, the compiler would refuse to pass the boxed closure to `thread::spawn`, because a bare `dyn Fn()` gives no guarantee the underlying concrete type is thread-safe — `Send`/`Sync` bounds on a trait object are additive restrictions on which concrete types can be coerced into it, checked at the coercion site, not something inferred later.
- Omitting `Send`/`Sync` from the trait object type entirely doesn't make the erased type "less safe" — it just means the compiler can no longer assume those properties hold, so any code requiring them (like `thread::spawn`) won't accept the trait object until you widen its bounds.

### What are similar stuff to this?

- **`downcast_ref`/`downcast_mut` on `Any` vs. `match` on an enum**: alike in both recovering a concrete case from an abstracted value; differs because enum matching is exhaustive and compile-time-checked (the compiler ensures you handle every variant), while `Any` downcasting is an open-ended, runtime, one-type-at-a-time check with no exhaustiveness guarantee at all; prefer enums whenever the set of possible concrete types is closed and known.
- **Reflection (Java/C# `getClass()`, `instanceof`)**: alike in spirit — recovering runtime type information from an erased/boxed reference; differs because Rust's `Any` is deliberately minimal (just `TypeId` equality and safe casts), with no method enumeration, no runtime class metadata traversal, and no ability to downcast partially-erased generic parameters; it's reflection in the narrowest useful sense, not a general reflection API.
