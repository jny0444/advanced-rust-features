# Pin and Unpin

## Why Self-Referential Structs Are a Problem

### What is it?

A self-referential struct is one that holds a pointer or reference into its own fields — e.g., a struct with a `String` field and another field that points at bytes inside that `String`. In most languages this is unremarkable, but in Rust it collides head-on with a fact that's normally invisible: values are free to **move**. When you move a struct (assign it, return it, pass it by value, `Vec::push` it and trigger a reallocation), Rust does a shallow, bit-for-bit copy of its fields to the new location and considers the old location dead — it does **not** know to walk into the struct and fix up any internal pointer that happened to point at the old address. After a move, a self-referential pointer inside the struct becomes a **dangling pointer to the old, now-invalid location** — dereferencing it is undefined behavior.

### How it works?

This exact problem is why `async fn` needed a real solution before async/await could exist safely, because compiler-generated `async` state machines are routinely self-referential (a local variable borrowed across an `.await` point becomes a reference stored inside the same generated struct that owns the borrowed data).

```rust
struct SelfReferential {
    value: String,
    // Pretend this points into `value`'s buffer — Rust has no built-in
    // way to express "a pointer into a sibling field" safely, so real
    // code uses a raw pointer here, which is precisely the danger zone.
    // (`*const u8` is a raw pointer — a plain address with none of a
    // reference's compile-time guarantees; fully covered in the Raw
    // Pointers chapter. For this example, just read it as "an address
    // that doesn't get updated when the struct moves.")
    pointer_into_value: *const u8,
}

fn illustrate_the_problem() {
    let mut a = SelfReferential {
        value: String::from("hello"),
        pointer_into_value: std::ptr::null(),
    };
    a.pointer_into_value = a.value.as_ptr();

    let b = a; // MOVE: `b`'s `value` buffer may live at a new address...
    // ...but `b.pointer_into_value` still holds the OLD address from `a`.
    // Dereferencing b.pointer_into_value here would be UB: it may now
    // point at freed or logically-invalid memory.
}
```

- `String`'s actual character buffer is heap-allocated, so in this *specific* toy example the pointer would coincidentally often still work (the heap allocation itself doesn't move even though the `String` struct's stack slot does) — but that's an implementation-detail coincidence, not a guarantee, and it breaks completely once the self-reference points at genuinely inline/stack data rather than through another level of heap indirection.
- The real danger case (and the one `async fn` actually hits) is a struct with an inline buffer or local variable *and* a reference to that same inline data within the same struct — moving the whole struct moves the data too, invalidating the internal reference for real, every time.
- This is precisely why the compiler will not let you write ordinary safe Rust that creates this shape directly (you can't easily get a *safe* reference into a sibling field and store it as a field) — the danger shows up specifically when `unsafe` raw pointers are used to build such a structure, or when the compiler itself generates one (as it does for `async fn`).

### What are similar stuff to this?

- **Iterator invalidation in C++**: a similar "the world shifted under a pointer I was holding" bug class — a `std::vector` reallocating invalidates iterators/pointers into it; Rust's borrow checker actually prevents *that specific* case for external borrows, but self-referential structs slip through because the reference and the referent move *together*, so the borrow checker sees no conflict at the point of the move.
- **Dangling pointers after `free`**: the general category of bug (a pointer outliving the validity of what it points to); a moved self-referential struct is a specific, subtle flavor where the "invalidation" is caused by relocation rather than deallocation.
- **`async fn` state machines** (see the Async/Await chapter): the single most important real-world source of self-referential types in ordinary Rust code — every `.await` point that keeps a reference alive across it forces the compiler-generated state machine to be self-referential, which is the entire reason `Pin` exists in the standard library rather than being a niche unsafe-code-only concern.

## `Pin<P>`

### What is it?

`Pin<P>` is a wrapper around a pointer type `P` (like `&mut T`, `Box<T>`, or `Rc<T>`) that adds exactly one guarantee: as long as the pinned pointee is not `Unpin`, the value it points to will **never be moved again** for the rest of its lifetime, until it is dropped. It doesn't pin memory in the OS sense (nothing to do with virtual memory paging) — "pinned" here means "guaranteed not to move in the Rust sense of being relocated to a different address by ordinary Rust code." This guarantee is exactly what makes it safe to build and use self-referential structures: once a value is behind a `Pin` and known to be `!Unpin`, code that only has access through that `Pin` cannot get an owned `T` or `&mut T` out of it to move it elsewhere.

### How it works?

1. `Pin<P>` only restricts *moving the pointee*; you can still move the `Pin<P>` wrapper itself around freely (moving a `Box` around doesn't move the heap allocation it points to — this is exactly why `Pin<Box<T>>` is easy and common).
2. For `P: Deref<Target = T>` where `T: !Unpin`, `Pin<P>` does **not** implement `DerefMut`... unless `T: Unpin`. This is the actual enforcement mechanism: no safe way to get `&mut T` out means no safe way to `mem::replace`/`mem::swap`/move it out.
3. Constructing a `Pin` around data that is *not* already guaranteed immovable (like a plain stack variable) requires either a safe helper that guarantees it structurally, like `Box::pin` or the `pin!` macro (stack pinning, covered below), or the `unsafe` escape hatch, `Pin::new_unchecked`. Calling `Pin::new_unchecked` is exactly the kind of unsafe promise the Unsafe Rust chapter covers in general: you are personally asserting — with nothing the compiler checks — that the value will never move again for as long as the resulting `Pin` (and anything derived from it) exists. If that promise turns out to be false, the result is undefined behavior, not a panic.
4. Once something is genuinely pinned, safe code exposes controlled ways to get *at* the data without ever handing out a way to move it out from under the pin. `Pin::as_mut(&mut self)` is one such method: it takes a `Pin<P>` you hold (or a `&mut Pin<P>`) and returns a new, shorter-lived `Pin<&mut T>` borrowing from it — reborrowing the pin rather than consuming it, which is exactly what lets you call a `Pin`-taking method (like `poll`) more than once on the same pinned value. Contrast with `Pin::get_mut()`, which only compiles when `T: Unpin` and hands back a plain `&mut T` with the pin guarantee dropped entirely, since there was never anything to protect.

```rust
use std::pin::Pin;

fn takes_pinned_box<T>(pinned: Pin<Box<T>>) {
    // We can read through it, call methods, etc...
    let _ = pinned; // ...but we cannot move `T` out of `pinned` safely.
}

fn make_and_pin<T>(value: T) -> Pin<Box<T>> {
    Box::pin(value) // safe: Box::pin guarantees the heap allocation is stable
}
```

- `Box::pin(value)` is the easiest, always-safe way to get a `Pin` — it moves `value` onto the heap once (a normal, ordinary move, fine because nothing self-referential exists yet at that point) and returns a `Pin<Box<T>>` that will never let it move again.
- Nothing about `Pin<Box<T>>` prevents you from *reading* fields, calling `&self`/`&mut self` methods (through `Pin::as_mut`), or dropping the whole thing — it specifically and only prevents extracting an owned, movable `T`.
- **UB note**: `Pin::new_unchecked` is the sharp, unsafe escape hatch — calling it on data that *can* still move (e.g., a plain local variable you haven't otherwise guaranteed immobility for) and then treating it as truly pinned is undefined behavior the moment something moves it; the "unchecked" name is a direct warning that the compiler is trusting you, not verifying anything.

### What are similar stuff to this?

- **`Box<T>`**: the pointer type most commonly wrapped by `Pin`; alike in providing heap-stable storage, differs in that plain `Box<T>` never actually promised the pointee wouldn't move (you can always `*box` to take the `T` out) — `Pin<Box<T>>` adds the actual immovability guarantee on top.
- **`&mut T`**: `Pin<&mut T>` is the ubiquitous form seen in `Future::poll`'s signature; alike in being a temporary, non-owning handle, differs by additionally promising the referent won't be moved for as long as that pin exists, which is a strictly stronger guarantee than a plain `&mut T` gives.
- **`RefCell`/`Mutex` runtime checks**: both are "the type system alone can't statically prove this, so we add a wrapper with runtime-checked or structurally-enforced rules"; `Pin` is closer to a compile-time-enforced discipline than a runtime check, since (outside of the `unsafe` escape hatches) there's no runtime flag being checked — the guarantee comes from what methods are and aren't exposed.

## `Unpin`

### What is it?

`Unpin` is an auto trait — almost the mirror image of `Send`/`Sync` in mechanism — that means "this type has no problem being moved even while pinned; pinning it is a complete no-op for safety purposes." The overwhelming majority of types in Rust are `Unpin`, including every type you'd write in ordinary code that doesn't involve internal self-references. `Unpin` isn't about opting into something special — it's the default, and the *rare* exception is a type that must stay in place, which opts out.

### How it works?

1. Like `Send`/`Sync`, `Unpin` is auto-derived structurally: a type is `Unpin` unless one of its fields is `!Unpin`, or it explicitly opts out.
2. When `T: Unpin`, `Pin<P>` for that `T` provides essentially no extra restriction — `Pin::get_mut()`/`DerefMut` become available, letting you get a plain `&mut T` back out, because moving `T` around was never actually dangerous.
3. To make a type genuinely `!Unpin` (which is what you need for the self-referential-safety story to mean anything), you either give it a field of a known `!Unpin` type (the standard trick is `std::marker::PhantomPinned`), or use `negative_impls` on nightly.
4. `async fn`-generated state machines are `!Unpin` automatically whenever they contain a self-reference across an `.await` point — the compiler does this for you; you never write `PhantomPinned` by hand for ordinary async code, only when hand-implementing a self-referential `Future` or similar structure yourself.

```rust
use std::marker::PhantomPinned;
use std::pin::Pin;

struct MustStayPut {
    data: String,
    self_ptr: *const String,
    _pin: PhantomPinned, // opts this struct out of Unpin
}

impl MustStayPut {
    fn new(data: String) -> Pin<Box<Self>> {
        let mut boxed = Box::pin(MustStayPut {
            data,
            self_ptr: std::ptr::null(),
            _pin: PhantomPinned,
        });
        let ptr: *const String = &boxed.data;
        // SAFETY: we only ever access self_ptr through the pinned value,
        // which we guarantee (via PhantomPinned + Pin) never moves again.
        unsafe {
            let mut_ref: Pin<&mut Self> = boxed.as_mut();
            Pin::get_unchecked_mut(mut_ref).self_ptr = ptr;
        }
        boxed
    }
}
```

- `PhantomPinned` is a zero-sized marker whose only job is to be `!Unpin`, which — exactly like `PhantomData<*const ()>` forcing `!Send` in the Send/Sync chapter — propagates structurally into `MustStayPut`, making the whole struct `!Unpin`.
- Once `MustStayPut` is `!Unpin` and only ever handed out as `Pin<Box<Self>>`, the self-reference `self_ptr` is sound: nothing outside `unsafe` code can move the `data` field out from under it, because `Pin` (for a `!Unpin` type) refuses to expose a safe way to do so.
- **UB note**: everything inside that `unsafe` block is only correct *because* of the `PhantomPinned` + always-`Pin`-wrapped discipline; if this type were `Unpin`, or if you ever obtained a plain owned `MustStayPut` (e.g., by pattern-matching it out of the box) and moved it, `self_ptr` would dangle — dereferencing it afterward is undefined behavior.
- **What if you just left `PhantomPinned` out?** The struct would compile identically in every other respect, but it would auto-derive `Unpin` (since every one of its remaining fields — `String`, `*const String` — is itself `Unpin`). A `Pin<Box<Self>>` around an `Unpin` type grants no immovability guarantee at all: `Pin::get_mut()`/`DerefMut` would happily hand out a plain `&mut MustStayPut`, `mem::swap` or `mem::take` could relocate it, and `self_ptr` would silently dangle the moment that happened — with no compiler warning, since nothing you wrote was technically wrong from the type system's point of view. `PhantomPinned` is the only thing standing between "this code is sound" and "this code is silently unsound."

### What are similar stuff to this?

- **`Send`/`Sync`**: the direct structural cousins — all three are auto traits, all three are opt-out-able with a marker field or `unsafe impl`/`negative_impls`, but `Send`/`Sync` are about cross-thread safety while `Unpin` is about move-safety; a type can be any combination of `Send`, `Sync`, and `Unpin` independently.
- **`PhantomData<T>`**: the general-purpose "borrow a marker property without storing real data" tool; `PhantomPinned` is really just `PhantomData` specialized to the one property of being `!Unpin` (it's defined essentially as a zero-sized type that isn't `Unpin`).
- **C++ `std::mutex`/non-movable types**: C++ has types that are non-movable *by design* (deleted move constructor) as its equivalent concept; the difference is Rust's `Unpin`/`Pin` combo is opt-out-by-default and enforced structurally through the type system and trait bounds, whereas C++ non-movability is a property checked at the point of the (deleted) constructor call.

## Pin Projections

### What is it?

"Pin projection" is the problem of going from `Pin<&mut Struct>` to a `Pin<&mut Field>` (or plain `&mut Field`) for one of the struct's fields, safely. It's necessary because working with a pinned struct's *individual fields* — say, polling an inner future stored as a field — requires a pinned reference to that field, not just a pinned reference to the whole struct. Doing this correctly (and safely) requires care: projecting a field out of a pin is only sound if you either know that field can't be moved on its own, or you preserve the "never move again" guarantee for it too.

### How it works?

1. For an `Unpin` field, projection is trivial and safe: you can freely get `&mut Field` out and it's fine, because `Unpin` means moving it was never a hazard.
2. For a `!Unpin` field, you must produce a `Pin<&mut Field>`, not a bare `&mut Field` — handing out a bare mutable reference would let someone `mem::replace` the field and move it, breaking the very guarantee `Pin` exists to uphold.
3. Doing this manually requires `unsafe` (`Pin::get_unchecked_mut` plus rewrapping in `Pin::new_unchecked`), because the compiler can't itself verify that you're upholding the "structurally pinned" invariant for that particular field — that's exactly the gap the `pin-project`/`pin-project-lite` crates (conceptually) fill, generating this unsafe boilerplate correctly and consistently from safe-looking field annotations.
4. The rule of thumb, often phrased as "structural pinning": you (the struct's author) decide, per field, whether pinning the struct implies pinning that field too. Fields you structurally pin must never be moved out even internally; fields you don't structurally pin can be freely accessed by `&mut` even while the outer struct is pinned. In practice, the litmus test is simple: **does this field get polled, or does something else rely on its address staying fixed?** A nested `Future` you call `.poll()` on needs structural pinning (you must hand it a `Pin<&mut F>`); a plain counter, flag, or owned `String` you only ever read/write by value does not — pin the fields that need the immovability guarantee, and leave everything else as ordinary, freely-movable data.

```rust
use std::pin::Pin;
use std::task::{Context, Poll};
use std::future::Future;

struct Wrapper<F> {
    inner: F, // structurally pinned: projecting to Pin<&mut F>
    poll_count: u32, // NOT structurally pinned: plain field, freely movable
}

impl<F: Future> Future for Wrapper<F> {
    type Output = F::Output;
    fn poll(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<F::Output> {
        // SAFETY: `inner` is structurally pinned — we never move it out,
        // and Wrapper<F> is only ever exposed as Unpin if F: Unpin, which
        // this manual impl is careful about (a real impl would also bound
        // Wrapper's own Unpin-ness on F's, left out here for brevity).
        let this = unsafe { self.get_unchecked_mut() };
        this.poll_count += 1; // fine: poll_count isn't structurally pinned
        let inner = unsafe { Pin::new_unchecked(&mut this.inner) };
        inner.poll(cx)
    }
}
```

- `poll_count` is updated through a plain `&mut` with no `unsafe` ceremony needed conceptually, because it was never structurally pinned — moving it around would never invalidate anything.
- `inner`'s projection re-wraps a raw `&mut F` in `Pin::new_unchecked`, which is sound here specifically *because* we never move `this.inner` anywhere else in this method and `self` itself came in as a `Pin`, transitively preserving the "won't move again" guarantee down into the field.
- This is exactly the boilerplate `pin-project`'s `#[pin]` field attribute generates for you automatically and audits for correctness at compile time — hand-writing it is instructive but error-prone in real code, which is why that crate is a near-universal dependency once you're hand-implementing non-trivial `Future`s.

### What are similar stuff to this?

- **Struct field borrowing (`&mut self.field`)**: the ordinary, `unsafe`-free version of "get a reference to part of a struct"; pin projection is the same idea with an extra invariant (immovability) layered on top that the compiler can't check for you across a field boundary.
- **`pin-project`/`pin-project-lite`** (external crates, conceptually): exist purely to make this section's `unsafe` block unnecessary in application code, by generating the correct projection logic from a declarative `#[pin]` attribute; prefer them over hand-writing projections in any real codebase — the manual version here is for understanding, not for copying into production.
- **Variance and `PhantomData`**: unrelated to Pin mechanically, but similarly "invisible type-level bookkeeping that changes what the compiler allows," reinforcing a broader theme in advanced Rust where zero-sized markers encode properties (variance, pinning, thread-safety) that have no runtime representation.

## Stack Pinning vs. `Box::pin`

### What is it?

There are two different places a pinned value can live: on the stack (pinned in place using `Pin::new` on a local combined with never moving it again, or more ergonomically the `std::pin::pin!` macro) or on the heap (`Box::pin`, which allocates and returns an owning, heap-backed `Pin<Box<T>>`). Choosing between them is a trade-off between allocation cost and flexibility — stack pinning is free but inherently tied to one lexical scope, while `Box::pin` costs a heap allocation but produces an owned, freely-returnable, storable-in-a-struct value.

### How it works?

1. **`Box::pin(value)`**: allocates `value` on the heap and returns `Pin<Box<T>>`. This value can be returned from functions, stored in other structs, sent across threads (if `T: Send`) — it behaves like any other owned heap value, just with the immovability guarantee attached.
2. **Stack pinning via `std::pin::pin!`**: the `pin!` macro (stabilized in Rust 1.68) takes a local expression and produces a `Pin<&mut T>` referring to a value living in the *current stack frame*, with no heap allocation at all. The catch: because it's a reference into the current frame, it fundamentally cannot outlive that frame — you can't return it or store it somewhere that outlives the function.
3. Before `pin!` existed, stack pinning required manual `unsafe { Pin::new_unchecked(&mut local) }` plus a personal guarantee that `local` is never moved again for the rest of its scope (typically enforced by shadowing the original binding so it can no longer be named) — `pin!` packages that unsafe discipline safely.
4. Async runtimes use both: `.await`ing a future directly typically pins it on the stack of the enclosing `async fn`'s generated state machine (no allocation), while `tokio::spawn`, `Box::pin`, or trait-object futures (`Pin<Box<dyn Future<...>>>`) go through heap allocation because the future must outlive or escape its creating scope.

```rust
use std::pin::pin;
use std::future::Future;
use std::task::{Context, Poll};

// Illustrative: assumes a `Waker` is already available from `cx_source`,
// e.g. supplied by whatever executor is driving this poll.
fn poll_once<F: Future>(fut: F, cx: &mut Context<'_>) -> Poll<F::Output> {
    let mut fut = pin!(fut); // stack-pinned, zero allocation
    fut.as_mut().poll(cx)
}
```

- `pin!(fut)` shadows `fut` with a `Pin<&mut F>` bound to this stack frame — trying to return that pinned reference from `poll_once` would be a lifetime error, exactly as it should be, since the underlying `F` is a local that dies at the end of the function.
- No heap allocation happened here at all — for a hot path that polls many short-lived futures, this matters; it's a large part of why async Rust can be so much cheaper than allocating a heap object per concurrent operation.
- Contrast with needing to store a future in a `struct` field for later, independent polling (like a hand-written combinator holding onto sub-futures across multiple method calls) — there, the future typically needs to be owned by the struct directly (structurally pinned, as in the projection section above) rather than referenced from a vanishing stack frame.

### What are similar stuff to this?

- **`Box<T>` vs a stack local**: the general heap-vs-stack trade-off this section specializes for pinning — heap gives ownership/portability at allocation cost, stack gives zero-cost but scope-bound lifetime; `Pin` just adds the extra twist that *moving* the value (not just its lifetime) becomes the concern.
- **`Pin<Box<dyn Future<Output = T> + Send>>`**: the idiomatic way to store a heterogeneous collection of futures (e.g., a `Vec` of different concrete `async fn` types) — type erasure via `dyn` plus heap allocation via `Box` plus the immovability guarantee via `Pin`, all three needed together because trait objects can't be stack-pinned generically (their size isn't known at compile time).
- **`async fn` local `.await`s**: the most common real-world instance of stack pinning happening completely invisibly — every future you `.await` directly inside another `async fn` is being polled through an implicit stack pin managed by the compiler-generated state machine, with no explicit `pin!` needed because the desugaring handles it for you (see the Async/Await chapter for the full picture).
