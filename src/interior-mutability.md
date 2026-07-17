# Interior Mutability

Interior mutability is Rust's escape hatch for mutating data through a shared (`&T`) reference — something the borrow checker normally forbids. This chapter covers the whole family: `Cell`, `RefCell`, `OnceCell`/`OnceLock`, `Mutex`/`RwLock` (viewed specifically as interior-mutability primitives), and the `UnsafeCell` that underlies all of them.

## `UnsafeCell`

### What is it?

`UnsafeCell<T>` is the single primitive in `std` that the compiler treats as an exception to the "no mutation through `&T`" rule — it's the foundation every other interior-mutability type (`Cell`, `RefCell`, `Mutex`, atomics) is built on. It solves the bootstrapping problem: without *some* primitive telling the compiler "this memory may be mutated even through a shared reference," none of the safe interior-mutability wrappers could exist without relying on undefined behavior.

### How it works?

Without `UnsafeCell`, the compiler and optimizer are allowed to assume that data behind a `&T` never changes for the duration of that borrow — this is the `noalias` aliasing guarantee LLVM relies on. Concretely: if a function reads `*shared_ref` at the top of a loop and never sees a `&mut` to that same data anywhere in its own code, LLVM is allowed to read it into a register **once** and reuse that cached value on every iteration, skipping the memory read entirely — a real, common optimization. If something *did* mutate that memory behind the scenes (through some other, unrelated pointer), the loop would keep using the stale cached value, silently wrong. `UnsafeCell<T>` opts a specific piece of memory out of that guarantee, telling the optimizer "don't assume this one; re-read it every time."

```rust
use std::cell::UnsafeCell;

struct MyCell<T> {
    value: UnsafeCell<T>,
}

impl<T> MyCell<T> {
    fn new(value: T) -> Self {
        MyCell { value: UnsafeCell::new(value) }
    }

    fn set(&self, value: T) {
        // SAFETY: we don't hand out any references that could alias
        // this write, and this type is not Sync (a thread-safety marker
        // trait covered in the Send/Sync chapter — the short version is
        // that it's automatically not granted here, so no concurrent
        // access is possible from another thread).
        unsafe {
            *self.value.get() = value;
        }
    }

    fn get(&self) -> T
    where
        T: Copy,
    {
        unsafe { *self.value.get() }
    }
}

fn main() {
    let cell = MyCell::new(5);
    cell.set(10); // mutation through &MyCell<i32>, i.e. through a shared reference
    println!("{}", cell.get());
}
```

- `UnsafeCell::get(&self) -> *mut T` returns a **raw pointer** (`*mut T`, covered in depth in the Raw Pointers chapter), not a reference — getting an actual `&mut T` out of it requires `unsafe` code that must uphold Rust's aliasing rules manually (no two live mutable references, no mutable and shared reference alive simultaneously), which the compiler can no longer check for you.
- This is exactly what `MyCell` (a minimal hand-rolled version of `std::cell::Cell`) demonstrates: the *wrapper* provides a safe API (`set`/`get`) that internally uses `unsafe` but never leaks a raw reference into caller-observable aliasing violations, because it always copies values in/out rather than handing out longer-lived references.
- You essentially never use `UnsafeCell` directly in application code — you use `Cell`, `RefCell`, `Mutex`, etc., which are safe wrappers around it. Understanding it matters because it explains *why* those types are able to break the "no mutation through `&T`" rule safely: they encapsulate the unsafety behind a runtime-checked or access-pattern-restricted API.

### What are similar stuff to this?

- **`Cell<T>`**: alike in being literally implemented on top of `UnsafeCell`; differs because `Cell` provides a fully safe API restricted to `Copy`-friendly `get`/`set`/`replace` operations that never hand out references into its contents, closing off the aliasing hazard entirely without runtime checks; `UnsafeCell` is the unsafe primitive, `Cell` is a safe, zero-cost consumer of it.
- **`RefCell<T>`**: alike in the same relationship — built on `UnsafeCell`; differs because `RefCell` needs runtime borrow-checking (panics on violation) since it *does* hand out `&T`/`&mut T` references to its contents, unlike `Cell`'s copy-in/copy-out-only API; both ultimately rely on the same `UnsafeCell` escape hatch, just with different safety strategies layered on top.
- **Raw pointers (`*mut T`) in general unsafe code**: alike in both being ways to mutate memory without the borrow checker's involvement; differs because `UnsafeCell` is specifically recognized by the compiler/optimizer as "this memory's aliasing is not guaranteed stable," which is required for correctness even in unsafe code — casting an ordinary `&T` to `*mut T` and mutating through it without going through `UnsafeCell` is undefined behavior, because the compiler may have already assumed (and optimized based on) that `&T` data doesn't change.

## `Cell<T>`

### What is it?

`Cell<T>` is a safe, zero-overhead interior-mutability wrapper for `Copy` (or otherwise fully-replaceable) types, allowing `get`/`set`/`replace` operations through a shared reference with **no runtime checks at all**. It solves the common case of wanting to mutate a simple value (a counter, a flag, a small struct) that's logically owned by something behind a shared reference, without the overhead or panic risk of `RefCell`.

### How it works?

`Cell` never hands out a reference to its contents — every operation either copies a value out or moves a whole new value in, which is why no runtime borrow tracking is needed: there's no reference to alias against.

```rust
use std::cell::Cell;

struct Counter {
    count: Cell<u32>,
}

impl Counter {
    fn new() -> Self {
        Counter { count: Cell::new(0) }
    }

    fn increment(&self) { // note: &self, not &mut self
        self.count.set(self.count.get() + 1);
    }

    fn value(&self) -> u32 {
        self.count.get()
    }
}

fn main() {
    let counter = Counter::new();
    counter.increment(); // works even though `counter` is not `mut` and `increment` takes &self
    counter.increment();
    counter.increment();
    println!("{}", counter.value()); // 3
}
```

- `increment(&self)` mutates `self.count` through a shared reference — this is the entire point of `Cell`: `counter` itself doesn't need to be declared `mut`, and callers holding `&Counter` can still increment it.
- `get()` returns a *copy* of the contained `u32` (requires `T: Copy`), and `set()` moves a new value in, overwriting the old one — no reference to the interior ever escapes, so there's nothing to alias unsafely.
- `Cell::replace(new) -> T` and `Cell::take() -> T` (the latter requiring `T: Default`) work for non-`Copy` types too, by swapping the whole value out rather than copying — useful for things like `Cell<Option<String>>` where you want to `take()` ownership of the contents temporarily.
- This is genuinely zero-cost at runtime — no flags, no panics, just a plain read/write of memory, because the API's design statically prevents any aliasing hazard rather than checking for it dynamically.

### What are similar stuff to this?

- **`RefCell<T>`**: alike in both providing interior mutability through `&self`; differs because `RefCell` hands out actual `&T`/`&mut T` references (via `borrow()`/`borrow_mut()`) and tracks them at runtime to prevent aliasing violations, which costs a small runtime check and can panic, whereas `Cell` sidesteps the whole problem by never issuing references; prefer `Cell` whenever your type is `Copy` (or you're fine with move-in/move-out semantics), `RefCell` when you need to actually borrow into the contents (e.g., call methods on a large struct without copying it).
- **Plain `&mut T` mutation**: alike in being "the normal way" to mutate; differs because it requires unique, exclusive access enforced by the borrow checker at compile time, whereas `Cell` allows mutation through arbitrarily many shared references simultaneously (single-threaded only); prefer ordinary `&mut T` whenever your access pattern is naturally exclusive, `Cell` when multiple shared-reference holders legitimately need to mutate the same slot.
- **Atomics (`AtomicU32`, etc.)**: alike in offering `get`/`set`-like operations through shared references; differs because atomics are additionally safe to share *across threads* (`Sync`), using hardware-level atomic instructions, while `Cell` is explicitly `!Sync` and only safe within a single thread; prefer `Cell` for single-threaded simple mutable state, atomics for the same pattern under concurrency.

## `RefCell<T>`

### What is it?

`RefCell<T>` is a single-threaded interior-mutability wrapper that enforces Rust's normal borrowing rules (one mutable *or* many shared borrows, never both) **at runtime instead of compile time**, panicking if violated. It solves the case where you need to actually borrow into a value's contents (not just copy it) through a shared reference, and the borrow pattern can't be proven safe by the compiler alone (often because it depends on runtime logic, or because the containing structure only offers `&self`).

### How it works?

`borrow()` returns a `Ref<T>` (like a read guard); `borrow_mut()` returns a `RefMut<T>` (like a write guard). Both are smart pointers that decrement an internal borrow counter when dropped, and both panic immediately if the requested borrow would violate the rules given what's currently outstanding. `Ref`/`RefMut` are examples of the **RAII guard** pattern: a value whose `Drop` impl releases some resource (here, a borrow-count slot) automatically at the end of its scope — the same pattern behind `MutexGuard` later in this chapter and file handles/locks generally.

```rust
use std::cell::RefCell;

fn main() {
    let data = RefCell::new(vec![1, 2, 3]);

    {
        let borrowed = data.borrow(); // shared borrow, Ref<Vec<i32>>
        println!("{borrowed:?}");
    } // borrowed dropped here, releasing the shared borrow

    {
        let mut borrowed_mut = data.borrow_mut(); // exclusive borrow, RefMut<Vec<i32>>
        borrowed_mut.push(4);
    } // released here

    println!("{:?}", data.borrow());
}
```

- `borrow()` and `borrow_mut()` are checked *dynamically*: the `RefCell` tracks how many `Ref`s and whether a `RefMut` are currently alive, and enforces the same aliasing invariant the compiler would enforce for ordinary `&`/`&mut` — just deferred to runtime.
- Scoping borrows tightly (as in the `{}` blocks above) matters because a `Ref`/`RefMut` held longer than necessary can cause a *later* borrow attempt to panic even though it "looks like" it should be fine — the compiler can't help you catch this ahead of time.
- `try_borrow()`/`try_borrow_mut()` return `Result` instead of panicking, useful when you want to handle the "already borrowed" case gracefully rather than crash.

The classic violation, which compiles fine but panics at runtime:

```rust
use std::cell::RefCell;

fn main() {
    let data = RefCell::new(5);
    let _b1 = data.borrow_mut();
    let _b2 = data.borrow_mut(); // PANIC: already borrowed: BorrowMutError
}
```

- Both borrows are alive simultaneously (`_b1` hasn't been dropped before `_b2` is taken), which the compiler cannot see is wrong because `borrow_mut()` just returns a value — there's no borrow-checker-visible connection between the two calls the way there would be for direct `&mut` borrows of a real variable.
- This is the fundamental trade-off of `RefCell`: you trade a compile-time guarantee for a runtime one, moving a class of bugs from "won't compile" to "will panic if you're unlucky enough to hit the code path."

`Rc<RefCell<T>>` is the idiomatic combination for shared, mutable, single-threaded data:

```rust
use std::cell::RefCell;
use std::rc::Rc;

fn main() {
    let shared = Rc::new(RefCell::new(vec![1, 2, 3]));
    let handle2 = Rc::clone(&shared);

    shared.borrow_mut().push(4);
    handle2.borrow_mut().push(5);

    println!("{:?}", shared.borrow()); // [1, 2, 3, 4, 5]
}
```

- `Rc` provides the "multiple owners" part, `RefCell` provides the "mutate through a shared owner" part — neither alone solves both problems (`Rc<T>` alone only gives you `&T`; a bare `RefCell<T>` alone has just one owner).
- Both handles (`shared` and `handle2`) see the same underlying `Vec`, and mutations via either are visible through the other, since they point at the same `RefCell` allocation.

### What are similar stuff to this?

- **`Cell<T>`**: alike in the same "mutate through `&self`" goal; differs because `Cell` never exposes references at all (copy/move only, no runtime checks needed), while `RefCell` exposes actual borrowed references with runtime-checked aliasing; prefer `Cell` for `Copy` data, `RefCell` when you need to borrow into non-`Copy` or large structures.
- **`Mutex<T>`**: alike in both providing runtime-checked exclusive access to interior data; differs because `Mutex` is designed for cross-thread synchronization (blocks/parks a thread rather than panicking on contention, and is `Sync`), while `RefCell` is strictly single-threaded (`!Sync`) and panics instead of blocking; prefer `RefCell` in single-threaded code for lower overhead, `Mutex` the moment multiple threads might contend for access.
- **The borrow checker (ordinary compile-time borrowing)**: alike in enforcing the exact same aliasing invariant; differs entirely in *when* violations are caught — compile time vs. runtime panic; always prefer plain `&`/`&mut` when the compiler can verify your access pattern, reaching for `RefCell` only when the borrow structure genuinely can't be expressed in a way the borrow checker accepts (e.g., shared ownership graphs, callback registration patterns).

## `OnceCell` / `OnceLock`

### What is it?

`OnceCell<T>` (single-threaded) and `OnceLock<T>` (thread-safe, in `std::sync`) are interior-mutability cells that can be written to **exactly once** — after the first successful set, they become effectively immutable and any further write attempts fail (or are simply skipped, depending on the API used). They solve the lazy-initialization problem: computing an expensive value once, on first use, and reusing it afterward, without `unsafe` or a full `Mutex` where a one-time write suffices.

### How it works?

`get_or_init()` is the primary API: it returns the existing value if already initialized, or runs the provided closure to compute and store it (exactly once, even under concurrent access for `OnceLock`) if not.

```rust
use std::sync::OnceLock;

struct Config {
    setting: String,
}

static CONFIG: OnceLock<Config> = OnceLock::new();

fn get_config() -> &'static Config {
    CONFIG.get_or_init(|| {
        println!("initializing config (only happens once)");
        Config { setting: String::from("production") }
    })
}

fn main() {
    println!("{}", get_config().setting); // prints init message, then "production"
    println!("{}", get_config().setting); // no init message this time — already set
}
```

- `static CONFIG: OnceLock<Config> = OnceLock::new()` is a genuinely useful pattern for global, lazily-initialized state — something that used to require `lazy_static!` (a third-party macro) or unsafe `static mut` before `OnceLock` stabilized in Rust 1.70.
- `get_or_init` guarantees the closure runs at most once even if multiple threads call `get_config()` concurrently for the first time — internally it uses synchronization to make sure only one caller's closure "wins" and everyone else just reads the resulting value.
- Once initialized, reads are cheap — no locking overhead comparable to a `Mutex`, since after the one-time write there's nothing left to synchronize; readers just check an "initialized" flag (internally, `OnceLock` uses an atomic state flag for this — see the Atomics chapter for what that means precisely) and read the value.

`OnceCell<T>` (in `std::cell`, single-threaded) has the same one-time-write idea but a plain `set()` API too, useful when initialization doesn't fit a single "compute in a closure" step:

```rust
use std::cell::OnceCell;

fn main() {
    let cell: OnceCell<i32> = OnceCell::new();
    println!("{:?}", cell.get()); // None — not set yet

    cell.set(42).expect("already initialized"); // returns Err(42) if called twice
    println!("{:?}", cell.get()); // Some(42)

    // A second `set` fails since the cell is already populated:
    assert!(cell.set(100).is_err());
}
```

- `set()` returns `Result<(), T>` — `Err` gives back the value you tried to set, rather than panicking, letting you decide how to handle a redundant initialization attempt.
- `OnceCell` (single-threaded, no atomics) is cheaper than `OnceLock` when you know you'll never share it across threads — same relationship as `Cell`/`RefCell` vs. `Mutex`/atomics.

### What are similar stuff to this?

- **`lazy_static!` / `once_cell::sync::Lazy`**: alike in solving the exact same lazy-static-initialization problem; differs because these predate `std::sync::OnceLock` and needed to be third-party crates; `std::sync::OnceLock` combined with a helper function (as shown above) or the newer `LazyLock` (stabilized in Rust 1.80) now covers this natively without external dependencies; prefer `std` types in new code targeting a recent enough Rust version.
- **`Mutex<Option<T>>`**: alike in also being usable for "set once, read many" patterns; differs because it requires locking on *every* access (even reads after initialization), and doesn't structurally prevent re-initialization the way `OnceCell`/`OnceLock`'s API does; prefer `OnceCell`/`OnceLock` whenever "write exactly once, read many times cheaply" is literally your access pattern.
- **`const`/`static` with a literal value**: alike in both providing globally-accessible values; differs because `const`/plain `static` values must be computable at compile time (or via `const fn`), while `OnceLock`/`OnceCell` allow genuinely runtime-computed initialization (reading a file, parsing an env var, allocating); use plain `const`/`static` whenever the value is truly known at compile time, `OnceLock` when it isn't.

## `Mutex` / `RwLock` as interior mutability

### What is it?

`Mutex<T>` and `RwLock<T>` are usually introduced as concurrency primitives, but structurally they are also interior-mutability wrappers: they let you mutate `T` through a shared reference (`&Mutex<T>`), with the runtime check being "acquire the lock" instead of "check a borrow counter." Viewing them this way clarifies why they're often paired with `Arc` the same way `RefCell` is paired with `Rc`.

### How it works?

`Mutex<T>::lock()` blocks the calling thread until it acquires exclusive access, returning a `MutexGuard<T>` — a smart pointer (via `Deref`/`DerefMut`) to the inner data that releases the lock automatically when dropped. This is the same RAII guard pattern as `Ref`/`RefMut` above, just releasing a lock instead of decrementing a borrow counter.

```rust
use std::sync::{Arc, Mutex};
use std::thread;

fn main() {
    let counter = Arc::new(Mutex::new(0));
    let mut handles = vec![];

    for _ in 0..10 {
        let counter = Arc::clone(&counter);
        handles.push(thread::spawn(move || {
            let mut num = counter.lock().unwrap(); // blocks until the lock is free
            *num += 1;
            // guard dropped at end of scope, releasing the lock automatically
        }));
    }

    for handle in handles {
        handle.join().unwrap();
    }

    println!("{}", *counter.lock().unwrap()); // 10
}
```

- `counter.lock()` takes `&self` (a shared reference to the `Mutex`), yet yields `MutexGuard<i32>`, which derefs to `&mut i32` — this is interior mutability in exactly the same spirit as `RefCell::borrow_mut()`, just synchronized across threads via an OS-level (or userspace) lock instead of a simple counter.
- `.lock()` returns `LockResult<MutexGuard<T>>` — the `Result` wraps the possibility of a **poisoned** lock (a previous holder panicked while holding it); `.unwrap()` here just asserts that didn't happen, though production code sometimes handles poisoning explicitly.
- `Arc<Mutex<T>>` is the direct concurrent analogue of `Rc<RefCell<T>>`: `Arc` provides thread-safe shared ownership, `Mutex` provides thread-safe interior mutability — together they cover both problems the way `Rc`+`RefCell` do for single-threaded code.

`RwLock<T>` refines this further by distinguishing shared (`read()`) from exclusive (`write()`) access, allowing multiple concurrent readers:

```rust
use std::sync::{Arc, RwLock};

fn main() {
    let data = Arc::new(RwLock::new(vec![1, 2, 3]));

    {
        let readers: Vec<_> = (0..3).map(|_| data.read().unwrap()).collect();
        println!("multiple concurrent readers: {:?}", *readers[0]);
    } // all read guards dropped here

    {
        let mut writer = data.write().unwrap();
        writer.push(4);
    } // write guard dropped, releasing exclusive access
}
```

- `read()` can succeed multiple times concurrently (mirroring `RefCell::borrow()`'s many-shared-borrows rule), while `write()` requires exclusive access (mirroring `borrow_mut()`) — same aliasing rule as always, enforced via OS/library-level synchronization rather than a simple in-process counter.
- Choose `RwLock` over `Mutex` when reads vastly outnumber writes and you want readers to proceed concurrently rather than serializing through a single lock — though `RwLock` has higher overhead per-lock-operation than `Mutex`, so it's not a strict upgrade for every workload.

### What are similar stuff to this?

- **`RefCell<T>`**: alike in the exact same "interior mutability with runtime-checked aliasing" pattern; differs because `RefCell` is single-threaded and panics on violation, while `Mutex`/`RwLock` are cross-thread-safe and *block* (rather than panic) on contention; think of `Mutex` as `RefCell`'s thread-safe cousin, with blocking instead of panicking as the conflict-resolution strategy.
- **Atomics (`AtomicUsize`, etc.)**: alike in providing thread-safe mutation through shared references; differs because atomics only support a fixed set of primitive-sized operations (load, store, fetch-add, compare-and-swap) without ever blocking, while `Mutex`/`RwLock` can protect arbitrarily complex data and involve actual thread blocking/parking; prefer atomics for simple counters/flags where lock-free operations suffice, `Mutex`/`RwLock` for protecting composite data or when you need consistent multi-field updates.
- **Channels**: alike in being a concurrency-safety tool; differs completely in model — channels move ownership of messages between threads with no shared mutable state at all, while `Mutex`/`RwLock` protect data that genuinely stays shared and mutable; prefer channels when your concurrency pattern is naturally message-passing, locks when multiple threads must access the *same* long-lived state directly.

## Putting it together

### What is it?

The interior-mutability types form a spectrum from "no runtime cost, restricted API" to "full runtime checks, full API, cross-thread" — choosing the right one is about matching the actual access pattern (single vs. multi-threaded, copy-friendly vs. borrow-needed, write-once vs. write-many) to the cheapest type that satisfies it.

### How it works?

A simple decision path covers most real cases:

```rust
// Single-threaded, Copy-friendly, mutate-in-place: Cell<T>
use std::cell::Cell;
struct Flags { dirty: Cell<bool> }

// Single-threaded, need to borrow into non-Copy contents: RefCell<T>
use std::cell::RefCell;
struct Cache { entries: RefCell<Vec<String>> }

// Single-threaded, write exactly once: OnceCell<T>
use std::cell::OnceCell;
struct LazyGreeting { text: OnceCell<String> }

// Multi-threaded, need shared ownership + mutation: Arc<Mutex<T>>
use std::sync::{Arc, Mutex};
struct SharedCounter { count: Arc<Mutex<u64>> }

// Multi-threaded, write exactly once, read from many threads after: OnceLock<T>
use std::sync::OnceLock;
struct GlobalConfig { value: OnceLock<String> }

fn main() {
    let flags = Flags { dirty: Cell::new(false) };
    flags.dirty.set(true);

    let cache = Cache { entries: RefCell::new(vec![]) };
    cache.entries.borrow_mut().push("entry".to_string());

    println!("dirty: {}, entries: {:?}", flags.dirty.get(), cache.entries.borrow());
}
```

- Each field's type documents the *exact* mutability contract for that piece of data — a reader of this struct definition immediately knows which fields are mutated through shared references and under what constraints, without reading any method bodies.
- Mixing several of these in one struct is completely normal — real-world types often have some fields needing `RefCell`, others fine with `Cell`, and perhaps one `OnceCell` for a lazily-computed derived value.
- The general rule of thumb: reach for the *most restrictive* type that solves your actual problem — `Cell` before `RefCell`, `RefCell` before `Mutex`, `OnceCell`/`OnceLock` instead of a general-purpose lock when initialization truly happens once.

### What are similar stuff to this?

- **Immutable data + explicit rebuilding (no interior mutability at all)**: alike in ultimately updating state over time; differs because this style creates new values and reassigns bindings (`let x = update(x)`) rather than mutating in place behind a shared reference; prefer this default, ownership-respecting style whenever it's not fighting the rest of your design — interior mutability is a deliberate opt-out, not a default.
- **`unsafe` manual cell types**: alike in achieving the same low-level effect (mutation through `&T`); differs because hand-rolled unsafe solutions require you to personally uphold every aliasing invariant with no compiler or library help, while `std`'s cell types have already been audited and battle-tested for exactly this purpose; there's essentially never a good reason to hand-roll this over composing the existing primitives.
- **External crates (`parking_lot::Mutex`, `once_cell` crate pre-`OnceLock`)**: alike in providing the same conceptual APIs, sometimes with better ergonomics or performance; differs in being third-party, with different guard types and slightly different guarantees (e.g., `parking_lot`'s locks don't have poisoning); prefer `std` types by default for zero extra dependencies, third-party alternatives when you specifically need their performance or API differences.
