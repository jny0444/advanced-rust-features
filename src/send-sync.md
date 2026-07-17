# Send and Sync

> **Recall from the Book:** Chapter 16 introduced `Send` and `Sync` as the traits that make `thread::spawn` and shared-state concurrency type-check. This chapter explains *how* the compiler decides them (auto traits), why `Rc` is not `Send` and `Cell` is not `Sync`, and what you're promising if you ever write an `unsafe impl`.

## Auto Traits and the `Send`/`Sync` Machinery

### What is it?

`Send` and `Sync` are marker traits that describe whether a type is safe to move across thread boundaries (`Send`) or safe to access concurrently from multiple threads through a shared reference (`Sync`). They carry no methods — they exist purely so the compiler can reject data races at compile time instead of at runtime. Together they are Rust's answer to "how do I know this concurrent code is safe?" without a garbage collector or a runtime race detector.

Both traits are **auto traits**: the compiler derives them automatically for a type based on the types it's composed of, rather than requiring an explicit `impl`. A `struct` is `Send` if all of its fields are `Send`, and `Sync` if all of its fields are `Sync`. This is structural, recursive, and automatic — you almost never write `impl Send for MyType {}` yourself, because the compiler already worked it out.

### How it works?

The compiler treats `Send` and `Sync` specially:

1. Every type starts out eligible for both, unless it contains a field whose type does not implement one of them.
2. `unsafe impl Send for T {}` and `unsafe impl Sync for T {}` let you assert the property manually — `unsafe` because you are promising the compiler something it cannot verify itself.
3. You can also opt a type *out* using a private field of a type known to not implement the trait (the classic historical mechanism), or on nightly with the `negative_impls` feature (`impl !Send for T {}`).
4. Because it's structural, adding a single `!Send` field to a large struct makes the whole struct `!Send`, and this propagates all the way up through every type that embeds it.

One building block appears below before it's explained in prose, so a quick definition up front: `PhantomData<T>` is a zero-sized type from `std::marker` that holds no actual data at runtime, but tells the compiler "treat this struct as if it contained a `T`" for the purposes of traits like `Send`/`Sync` and variance. It exists precisely so you can borrow a type's compiler-tracked properties (like "is not `Send`") without paying to actually store a value of that type.

```rust
use std::marker::PhantomData;
use std::rc::Rc;

struct Widget {
    id: u32,        // Send + Sync
    name: String,   // Send + Sync
}
// Widget is automatically Send and Sync — every field is.

struct NotThreadSafe {
    shared: Rc<u32>, // Rc is !Send and !Sync
}
// NotThreadSafe is automatically !Send and !Sync — no opt-out needed,
// the compiler infers it from the field.

// A zero-cost marker that forces a type to be treated as if it held
// a raw pointer (raw pointers are !Send and !Sync).
struct ForceNotSend {
    _marker: PhantomData<*const ()>,
}
```

- `Widget` gets `Send + Sync` "for free" because `u32` and `String` are both `Send + Sync`.
- `Rc<u32>` is neither `Send` nor `Sync` (explained below), so `NotThreadSafe` inherits that restriction automatically — you didn't have to write anything.
- `PhantomData<*const ()>` is a zero-sized way to borrow the auto-trait properties of a raw pointer without actually storing one; it's a common trick to make a type `!Send`/`!Sync` on stable Rust.

The formal contracts, from the standard library docs, are:

- **`Send`**: a type `T` is `Send` if it is safe to transfer ownership of a value of `T` to another thread. After the move, the original thread must never touch it again — ownership rules already guarantee that part; `Send` is about the underlying resource (e.g., a lock, a file descriptor, thread-affine hardware state) tolerating being owned by a different thread.
- **`Sync`**: a type `T` is `Sync` if `&T` is `Send` — i.e., it's safe for multiple threads to hold `&T` at the same time. Equivalently, `T` is `Sync` if and only if `&T` can be shared across threads without introducing a data race.

That second definition is the key insight: `Sync` isn't really a separate property from `Send` — it's defined *in terms of* `Send`. `T: Sync` literally means `&T: Send`.

```rust
fn requires_send<T: Send>(_: T) {}
fn requires_sync<T: Sync>(_: &T) {}

fn spawn_like<T: Send + 'static>(value: T, f: impl FnOnce(T) + Send + 'static) {
    // A real `std::thread::spawn` bounds both the closure and its
    // captures by `Send + 'static` for exactly this reason.
    std::thread::spawn(move || f(value));
}
```

- `std::thread::spawn`'s signature is `F: FnOnce() -> T, F: Send + 'static, T: Send + 'static` — every captured variable must be `Send` because the closure body will run on a different thread.
- If you try to spawn a thread that captures a non-`Send` value (like an `Rc`), the compiler rejects it at the call site, not at runtime — this is the entire point of the trait.

Here's a worked example of why "`&T: Send`" is the right definition for `Sync`, using `Cell<i32>` (covered in depth in the Interior Mutability chapter) as the concrete case:

```rust
use std::cell::Cell;
use std::sync::Arc;
use std::thread;

fn main() {
    let shared = Arc::new(Cell::new(0));
    let shared2 = Arc::clone(&shared);

    // let handle = thread::spawn(move || {
    //     shared2.set(shared2.get() + 1); // COMPILE ERROR: Cell<i32> is not Sync
    // });
}
```

- `Arc<Cell<i32>>` needs `Cell<i32>: Sync` to be shared this way, because two threads would each hold `&Cell<i32>` (via the `Arc`) at the same time — exactly the scenario `Sync`'s definition ("`&T` is `Send`") is checking.
- `Cell::set` mutates through `&self` with **no** synchronization at all (see Interior Mutability) — if two threads called `.set()` concurrently, that's an unsynchronized concurrent write to the same memory, a data race. So `&Cell<i32>` genuinely is *not* safe to hand to another thread, which is exactly what `!Send` on `&Cell<i32>` (equivalently, `!Sync` on `Cell<i32>`) captures and rejects at compile time.
- Contrast `Arc<AtomicI32>` (see the Atomics chapter): `AtomicI32` *is* `Sync`, because its `.set()`-equivalent operations are hardware-synchronized — `&AtomicI32` really is safe to share, so `Send` correctly holds for it.

### What are similar stuff to this?

- **`Copy`/`Clone`**: also marker-ish traits describing what you can do with a value, but they govern duplication semantics, not thread-safety; a type can be `Copy` and `!Send` (e.g., a raw pointer) or `Send` and `!Copy` (e.g., `String`) — orthogonal concerns.
- **`Debug`/`Clone`/ordinary traits in general**: the sharper contrast is mechanical, not just conceptual — `Debug` and `Clone` are *opt-in* traits you (or `#[derive(...)]`) must explicitly implement for a type, and the compiler never infers them from a type's fields; `Send`/`Sync` are *auto traits*, automatically implemented (or not) purely from the structure of the type's fields, with no `impl` block required. This is why you'll never see `impl Send for Widget {}` in ordinary code — the compiler already decided.
- **`'static` bound**: often paired with `Send` (as in `thread::spawn`'s bounds) because a value moved to a new thread must not hold a borrow that could be invalidated when the spawning stack frame returns; `Send` is about data races, `'static` is about lifetimes — you frequently need both together but they solve different problems.
- **`UnsafeCell<T>`**: the actual primitive that `Cell` and `RefCell` (and `Mutex`, `RwLock`, `Atomic*`) are built on; it's the one type the compiler trusts to allow mutation through a shared reference. It's `!Sync` by default, and every safe interior-mutability wrapper either stays `!Sync` (`Cell`, `RefCell`) or restores `Sync` on top by adding real synchronization (`Mutex`, `Atomic*`).
- **`Arc<T>`**: the direct thread-safe analog of `Rc<T>`; alike in API (`.clone()`, `Deref` to `T`), differs by using atomic reference counts instead of plain ones; prefer `Arc` the moment a value needs to cross a thread boundary, and `Rc` when you know everything stays on one thread and want to avoid the (small but nonzero) cost of atomic operations.

## Why `Rc<T>` Isn't `Send`

### What is it?

`Rc<T>` (single-threaded, reference-counted shared ownership) is `!Send`: you cannot move an `Rc<T>` value to another thread, and by extension (since `Sync` is defined as "`&T` is `Send`") you also cannot share `&Rc<T>` across threads. This isn't an arbitrary restriction — it's the compiler correctly reporting a real, specific hazard baked into how `Rc` is implemented internally.

### How it works?

`Rc<T>` tracks how many owners exist via a plain, non-atomic integer counter stored alongside the value. `clone()` increments it; `drop()` decrements it and frees the allocation once it reaches zero. If two threads held `Rc` clones of the same allocation and both cloned or dropped at the same instant, the increments/decrements could interleave destructively:

```rust
use std::cell::Cell;

// Simplified sketch of Rc's internals — NOT real std code.
struct RcInner<T> {
    strong: Cell<usize>, // plain, non-atomic counter
    value: T,
}

// Two threads racing on `strong.set(strong.get() + 1)` could both read 1,
// both compute 2, both write 2 — the true count should have been 3.
// That lost increment means a later drop can free the allocation while
// a live Rc clone still points at it: use-after-free, undefined behavior.
```

- `Cell<usize>` gives fast, branch-free increments with zero synchronization overhead — exactly right for the single-threaded case `Rc` is designed for, and exactly wrong for concurrent access.
- Because `Cell` is `!Sync` (see the next section), and `RcInner` embeds a `Cell`, `Rc<T>` inherits `!Send`/`!Sync` **structurally** — the compiler doesn't need a hand-written special case for `Rc` at all; the restriction falls out automatically from composing a `!Sync` field into it.
- **UB called out explicitly**: if `Rc`'s counter were naively made `Sync` without changing its implementation, concurrent `clone`/`drop` calls would be a textbook data race — lost updates leading to premature deallocation and subsequent use-after-free, one of the most serious classes of undefined behavior there is.

### What are similar stuff to this?

- **`Arc<T>`**: the fix — swaps the plain counter for an `AtomicUsize`, so concurrent increments/decrements are hardware-atomic and never lost; alike in every other respect (API, `Deref`, `Weak` support), differs only in this internal counter and the resulting thread-safety; always prefer `Arc` once a value needs to cross threads.
- **`Box<T>`**: has no reference count at all (single ownership), so the entire class of "concurrent refcount update" hazard simply doesn't apply — `Box<T>` is `Send`/`Sync` whenever `T` is, with no analog of this problem.
- **Manual refcounting in C/C++ (e.g., `shared_ptr` vs. a hand-rolled non-atomic refcounted pointer)**: the exact same bug class exists there too; `std::shared_ptr`'s control block uses atomic operations for this reason, mirroring the `Rc`-vs-`Arc` split with a runtime choice instead of a type-level one — Rust encodes the distinction in the type system so the mistake is a compile error instead of a runtime race.

## Why `Cell<T>` Isn't `Sync`

### What is it?

`Cell<T>` is `!Sync`: you can move a `Cell<T>` to another thread (it's `Send`), but you cannot share `&Cell<T>` between threads. `Cell` provides interior mutability — mutating a value through a shared reference — by a sleight of hand that only works safely within a single thread, and the compiler correctly refuses to let that guarantee extend across thread boundaries.

### How it works?

`Cell<T>` never hands out a real `&T` reference into its contents; every access goes through `.get()` (which copies the value out) or `.set()`/`.replace()` (which overwrites it wholesale). This sidesteps Rust's aliasing rules for a *single* thread — there's no live `&T` anyone could be holding when a `.set()` happens, so nothing is invalidated. But this trick provides **no synchronization whatsoever**: no lock, no atomic instruction, nothing that would make a concurrent `.set()` from two threads safe.

```rust
use std::cell::Cell;

fn only_single_threaded() {
    let c = Cell::new(0);
    let r1 = &c;
    let r2 = &c;
    r1.set(1);
    println!("{}", r2.get()); // fine — but only because this is one thread
}
```

- This code is perfectly safe as written, but only because everything happens on one thread in a fixed order; nothing here would remain safe if `r1.set(1)` and `r2.get()` ran concurrently from different threads.
- If `Cell<T>` were `Sync`, two threads calling `.set(v)` concurrently on non-trivial (larger-than-a-machine-word, or non-`Copy`-primitive) `T` could produce a torn or interleaved write — genuinely undefined behavior, not merely a logically "wrong" value.
- `RefCell<T>` has the identical story one level up: its runtime borrow-checking (panicking on a conflicting borrow) protects against aliasing bugs *within* one thread, but adds no cross-thread synchronization, so it's `!Sync` for exactly the same reason.

### What are similar stuff to this?

- **`Mutex<T>`**: the thread-safe answer to the same "mutate through a shared handle" need — alike in providing interior mutability, differs by using a real lock (blocking, OS-level synchronization) instead of `Cell`'s zero-overhead trick; reach for it the instant sharing crosses a thread boundary.
- **`Atomic*` types**: alike in being `Sync` and supporting mutation through `&self`, differs by being restricted to primitive-sized values and using hardware atomic instructions instead of any blocking; prefer atomics over `Mutex<T>` for single primitive counters/flags shared across threads.
- **`RefCell<T>`**: `Cell`'s sibling — same `!Sync` restriction and same underlying reasoning (no cross-thread synchronization), but `RefCell` additionally supports borrowing `&T`/`&mut T` directly (with runtime panics on conflicts) rather than only copy-in/copy-out access.

## Manually Implementing `Send` and `Sync`

### What is it?

Sometimes a type is *actually* thread-safe but the compiler can't see it — usually because it contains a raw pointer, an FFI handle, or some other type that is conservatively `!Send`/`!Sync` even though your usage pattern makes it safe. For those cases, Rust lets you assert the property yourself with `unsafe impl Send for T {}` / `unsafe impl Sync for T {}`. This is one of the sharpest tools in the language: you are personally vouching for a property the compiler would otherwise enforce, and if you're wrong, the result is silent data races and undefined behavior, not a panic.

### How it works?

1. The compiler will *not* auto-derive `Send`/`Sync` for a type containing a raw pointer, so you write the `unsafe impl` block yourself.
2. Before writing it, you must manually prove the invariant: every operation the type performs, including through any raw pointers or FFI calls, is safe if executed from — or observed by — another thread.
3. This is a promise about the *whole* type's usage, not just the fields; a `Mutex`-guarded raw pointer is a completely different case from an unguarded one.

The example below touches FFI (Foreign Function Interface — Rust code calling into a C library, covered in its own chapter); the only part that matters here is that `raw: *mut c_void` is an opaque handle the C library gave us, and we're vouching for how safe it is to move between threads:

```rust
use std::marker::PhantomData;

// A handle to an external resource accessed through an FFI pointer.
// The underlying C library guarantees this handle is safe to use
// from any thread as long as calls are externally synchronized —
// which our API enforces via `&mut self` on the mutating methods.
struct DeviceHandle {
    raw: *mut std::ffi::c_void,
    _not_sync_by_default: PhantomData<()>,
}

// SAFETY: `raw` is never dereferenced concurrently — every method that
// touches it takes `&mut self`, and the underlying C API documents that
// the handle itself has no thread affinity (it doesn't store a thread ID
// or use thread-local state).
unsafe impl Send for DeviceHandle {}

// We deliberately do NOT implement Sync: `&DeviceHandle` methods could
// still race on the FFI side if we ever add any `&self` methods later.
```

- The `SAFETY:` comment is not decorative — it is the standard convention for documenting *why* an `unsafe impl` (or any `unsafe` block) is actually sound, and reviewers should treat its absence as a red flag.
- Note the asymmetry: we grant `Send` (safe to move to another thread) without granting `Sync` (safe to share concurrently) — these are independent judgments, not a package deal.
- Getting this wrong compiles fine and often "works" in testing, then produces a heisenbug in production under contention — this is exactly the class of bug `Send`/`Sync` exists to prevent, and `unsafe impl` reopens that door deliberately.

### What are similar stuff to this?

- **`unsafe fn`**: also a promise to the compiler that you've checked something it can't verify, but scoped to a single call rather than a whole type's cross-thread behavior; `unsafe impl Send`/`Sync` is a standing, permanent promise about every future use of the type.
- **`#[repr(C)]`**: another "trust me" annotation, but about memory layout for FFI rather than concurrency — both categories of unsafe annotations shift a proof obligation from the compiler to the author.
- **`negative_impls` (`impl !Send for T {}`)**: the nightly-only mirror image — instead of adding a property the compiler couldn't infer, you remove one it would have inferred, typically to future-proof a type against becoming accidentally `Send`/`Sync` if a field changes later.

## Common `!Send` and `!Sync` Types in the Standard Library

### What is it?

A short field guide to the standard library's non-thread-safe types is worth memorizing, because they're the ones the compiler will stop you on when you try to send something across a thread boundary. Recognizing them on sight — and knowing *why* each one is restricted — turns a confusing compiler error into an obvious fix.

### How it works?

| Type | `Send`? | `Sync`? | Why |
|---|---|---|---|
| `Rc<T>` | No | No | non-atomic refcount — see above |
| `Cell<T>` | Yes | No | unsynchronized interior mutability |
| `RefCell<T>` | Yes | No | unsynchronized runtime borrow checking |
| `*const T` / `*mut T` | No | No | conservative default; no provenance tracking across threads |
| `MutexGuard<'_, T>` | No (usually) | Yes (if `T: Sync`) | see below |
| `Rc<RefCell<T>>` | No | No | inherits both restrictions transitively |
| `Arc<T>` (T: Send + Sync) | Yes | Yes | atomic refcount, and sharing is safe if `T` itself is safe to share |

`MutexGuard`'s row needs unpacking rather than a one-line "why": it's `!Send` on most platforms because some OS mutex implementations require the thread that locked it to be the same thread that unlocks it — moving the guard to another thread and dropping it there (which triggers the unlock) would violate that requirement, so the compiler conservatively forbids the move entirely. It *is* `Sync` (when `T: Sync`) because sharing `&MutexGuard<T>` between threads just means sharing `&T` through it, which is exactly as safe as sharing `&T` normally would be — no unlocking is involved in merely reading through a shared reference.

```rust
use std::cell::RefCell;
use std::rc::Rc;
use std::sync::Arc;

fn thread_safe_shared_counter() -> Arc<std::sync::Mutex<i64>> {
    Arc::new(std::sync::Mutex::new(0))
}

fn single_threaded_shared_counter() -> Rc<RefCell<i64>> {
    Rc::new(RefCell::new(0)) // fine as long as it never crosses a thread
}
```

- The `Arc<Mutex<T>>` combo is the idiomatic "shared mutable state across threads" pattern in Rust: `Arc` handles shared ownership, `Mutex` handles synchronized mutation.
- `Rc<RefCell<T>>` is its single-threaded twin, used constantly in GUI callback graphs, tree/graph structures, and single-threaded async code where cross-thread sharing never happens.
- If you try to swap `Rc<RefCell<T>>` into a `thread::spawn` closure, the compiler error will point at the `Rc` (or the `RefCell`, or both) not being `Send` — that error is the type system doing exactly its job.
- `MutexGuard` being `!Send` (on most platforms) is a subtle one: it prevents you from acquiring a lock on one thread and passing the guard to another to unlock, which several OS mutex implementations don't support correctly.

### What are similar stuff to this?

- **`Weak<T>`**: shares `Rc`'s or `Arc`'s thread-safety story depending on which one it wraps (`rc::Weak` is `!Send`/`!Sync`, `sync::Weak` is `Send`/`Sync` when `T` is) — same underlying reasoning, just applied to a non-owning handle.
- **`std::sync::OnceLock<T>`**: the thread-safe alternative to lazily-initialized `RefCell`-like patterns; alike in "compute once, read many," differs by using atomics/locking internally so it's `Sync` when `T: Send`; prefer it over a `Mutex<Option<T>>` for one-time global initialization.
- **`Box<dyn Trait>` vs `Box<dyn Trait + Send>`**: not a distinct type but a bound you add to trait objects; when storing a trait object that must cross threads (e.g., in a thread pool's task queue), you need `Box<dyn FnOnce() + Send>`, otherwise the object's concrete type's `Send`-ness is erased and the compiler can't check it.
