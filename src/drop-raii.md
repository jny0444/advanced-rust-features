# Drop, RAII, and Destructors

Rust's resource management story is RAII (Resource Acquisition Is Initialization) taken to its logical conclusion: ownership determines lifetime, and the `Drop` trait is the hook that runs when an owner's lifetime ends. This chapter covers how drop order is determined, the restrictions `Drop` imposes elsewhere in the type system, and the specific footguns around early drops, drop glue, and panics during unwinding.

## The `Drop` trait and drop order

### What is it?

`Drop` is a trait with a single method, `fn drop(&mut self)`, that the compiler calls automatically when a value's owner goes out of scope — you never call it directly. It's how Rust implements deterministic destructors: closing file handles, releasing locks, freeing custom allocations, or running any other "last thing that must happen" logic, without needing a GC finalizer or an explicit `close()` call the caller might forget.

### How it works?

```rust
struct Guard {
    name: String,
}

impl Drop for Guard {
    fn drop(&mut self) {
        println!("dropping {}", self.name);
    }
}

fn main() {
    let _a = Guard { name: String::from("a") };
    let _b = Guard { name: String::from("b") };
    println!("main body running");
}
// output:
// main body running
// dropping b
// dropping a
```

- Values are dropped in **reverse declaration order** within a scope — `_b` was declared after `_a`, so it's dropped first. This mirrors how a stack unwinds and matches C++ destructor order intuition.
- `drop` takes `&mut self`, not `self` — you can't move out of a value inside its own `drop` (see restrictions below), because the compiler still needs a valid `Self` to hand off to any drop glue that runs after your custom logic (e.g., dropping fields).
- After your `drop` body runs, the compiler automatically recurses into dropping each field of the struct too — this recursive process is called "drop glue," and it happens whether or not you implement `Drop` yourself.

Struct fields are dropped in **declaration order** (not reverse) after the struct's own `drop` body runs, if any:

```rust
struct Pair {
    first: Guard,
    second: Guard,
}

fn main() {
    let _p = Pair {
        first: Guard { name: String::from("first") },
        second: Guard { name: String::from("second") },
    };
}
// output:
// dropping first
// dropping second
```

- Fields drop in the order they're declared in the struct definition, top to bottom — this is the opposite order from local variables, and it's a common source of confusion.
- Because `Pair` itself has no manual `Drop` impl, only drop glue runs — it recurses into `first`, then `second`.
- Tuple elements drop left to right; array/`Vec` elements drop front to back (index 0 first).

### Restrictions `Drop` imposes

Implementing `Drop` for a type disables partial moves out of it — the compiler needs to guarantee a fully-initialized value exists to call `drop` on.

```rust
struct Loud(String);
impl Drop for Loud {
    fn drop(&mut self) { println!("dropping {}", self.0); }
}

struct Holder {
    inner: Loud,
}

fn main() {
    let h = Holder { inner: Loud(String::from("x")) };
    // let inner = h.inner; // error: cannot move out of `h.inner`, a field whose
                            // type (`Loud`) implements `Drop` — moving it out would
                            // leave `Holder` holding a "hole" it can't safely drop
                            // later, so the compiler forbids the move outright.
}
```

- The precise rule: you can't move out of any place if the *type of that place* implements `Drop` and the move would leave its container semantically responsible for a "hole" it can't safely drop later — practically, this mostly bites you when a type itself has `Drop` and you try to destructure it by value.
- You also cannot implement both `Copy` and `Drop` for the same type — this is enforced by the compiler as a hard error, because `Copy` implies bitwise duplication with no special cleanup semantics, which is incompatible with "this type has cleanup logic that must run exactly once."
- `mem::forget` and `ManuallyDrop<T>` are the two supported ways to suppress a value's drop glue entirely when you have a good reason (e.g., you've already transferred the resource elsewhere, like in `Vec::into_raw_parts` or FFI ownership handoff). Doing this is always *memory-safe* in Rust's sense of the word — it cannot cause a use-after-free or a double-free, the bug classes Rust's type system exists to rule out. The only consequence is a **leak**: the memory or resource simply never gets reclaimed for the rest of the program's run. Wasteful, but not unsound.

### Early drop with `drop(value)` and `std::mem::drop`

The free function `drop<T>(_x: T)` is trivial — its entire body is empty — but calling it moves the value in, ending its scope immediately rather than at the end of the enclosing block.

```rust
fn main() {
    let guard = Guard { name: String::from("early") };
    println!("before drop");
    drop(guard); // moves `guard` in, which immediately goes out of scope
    println!("after drop"); // guard's Drop::drop already ran by now
    // drop(guard); // error: use of moved value
}
```

- `drop(x)` works purely through ownership: `fn drop<T>(_x: T) {}` takes `x` by value, so calling it moves the value into the function, and the function's own trivial scope ends immediately, triggering the drop right there.
- This is the idiomatic way to release a resource early — e.g., unlocking a `Mutex` before a long-running computation that doesn't need the lock — without waiting for the enclosing block to end.
- You cannot call `.drop()` directly on a value (`guard.drop()`) — the method is deliberately impossible to call as a method (Rust special-cases and forbids this) precisely to prevent accidentally running it twice; the free function is the only sanctioned early-drop mechanism, alongside explicit scoping (`{ ... }`).

### `ManuallyDrop` and `mem::forget`

Sometimes you need to prevent drop glue from running — most commonly when you're manually taking ownership of a resource embedded in a struct via unsafe code, or interfacing with FFI that will free the resource itself.

```rust
use std::mem::ManuallyDrop;

struct Wrapper {
    data: ManuallyDrop<Vec<u8>>,
}

impl Drop for Wrapper {
    fn drop(&mut self) {
        // pretend we hand `data` off to a C function that takes ownership
        let taken = unsafe { ManuallyDrop::take(&mut self.data) };
        std::mem::drop(taken); // in reality: pass to a C free function instead
    }
}
```

- `ManuallyDrop<T>` wraps a value and suppresses its automatic drop glue — the compiler will *not* call `T`'s destructor when the `ManuallyDrop<T>` itself goes out of scope, full stop.
- `ManuallyDrop::take` is `unsafe` because it hands you an owned `T` out of a place the compiler thinks is still "there" — calling it twice, or letting the surrounding struct also try to use `data` afterward, is a double-use bug you must prevent yourself.
- `mem::forget(value)` is the simpler, safe-to-call sibling: it also moves the value in and does nothing, but for any `T` (no wrapper type needed) — the difference is you get no way to get the value back afterward, whereas `ManuallyDrop` lets you defer and later reclaim it.

### Panics during `drop` and double-panics

If a `drop` implementation itself panics while already unwinding due to another panic, the process aborts immediately — Rust cannot unwind twice.

```rust
struct Bomb;
impl Drop for Bomb {
    fn drop(&mut self) {
        panic!("boom during drop");
    }
}

fn main() {
    let _b = Bomb;
    panic!("first panic"); // unwinding starts, then Bomb::drop panics too -> abort
}
```

- The first `panic!` begins unwinding the stack, running destructors along the way; when `Bomb::drop` itself panics mid-unwind, there's no sound way to unwind "twice" from the same frame, so the runtime calls `abort()` instead of producing a clean error.
- This is why `drop` implementations should treat panicking as a last resort — logging an error and returning is almost always safer than panicking from inside cleanup code.
- `catch_unwind` cannot save you here — the abort happens inside the runtime's panic machinery before any handler further up the stack gets a chance to run.

### What are similar stuff to this?

- **C++ destructors**: alike in the RAII model and reverse-declaration-order semantics for locals; differs because C++ allows destructors to be called explicitly (and even multiple times, which is UB if not guarded), whereas Rust makes calling `drop` as a method a compile error specifically to prevent that misuse.
- **`try`/`finally` (Java, Python, JS)**: alike in guaranteeing cleanup code runs on the way out of a scope, including on early return or exception; differs because `finally` is imperative and scoped to one block, while `Drop` is automatic and attached to the *value*, running correctly even if the value is moved through several functions before its owner's scope ends.
- **Go's `defer`**: alike in deferring cleanup to scope exit; differs because `defer` is an explicit statement you must remember to write at the point of acquisition, while `Drop` is implicit and impossible to forget once the type is defined — you can't accidentally construct a `Guard` without its cleanup being wired in.
- **Finalizers in GC'd languages**: alike in running cleanup when an object's life ends; differs enormously in timing guarantees — GC finalizers run at some *unspecified* future point (or not at all, if the program exits first), while Rust's `Drop` runs deterministically at a compiler-known point; this is why Rust can safely use `Drop` for correctness-critical things like unlocking mutexes, and GC languages generally cannot rely on finalizers for the same purpose.

## `ManuallyDrop`, `Vec::into_raw_parts`, and Ownership Handoff

> The rest of this chapter leans heavily on raw pointers and `unsafe` blocks. If `*mut T`, `*const T`, and what makes dereferencing them `unsafe` aren't yet familiar, see the Raw Pointers chapter first — the material below assumes it.

### What is it?

`Vec<T>::into_raw_parts` (and the more commonly stable `into_raw_parts_with_alloc`, plus the long-stable trio `as_mut_ptr`/`len`/`capacity` combined with `mem::forget`) is the canonical example of deliberately *decomposing* an owning type into its raw components so that ownership can be handed to something outside Rust's type system — a C library, a custom allocator, or a different Rust type that will reconstruct an equivalent owner later. It's the sharp end of the same idea `ManuallyDrop` embodies: sometimes you need to separate "this data is valid" from "this specific value is responsible for freeing it."

### How it works?

`Vec<T>` internally is just `{ ptr, len, cap }` plus drop glue that calls the allocator to free `ptr` and drop each element. `into_raw_parts` moves the `Vec` in, extracts those three fields, and — critically — does **not** run the `Vec`'s destructor, because the `Vec` was consumed by value and its drop glue is exactly "free `ptr` for `cap` elements," which would be wrong to run since you now intend to hold onto that memory yourself.

```rust
fn main() {
    let v: Vec<i32> = vec![1, 2, 3];
    // `into_raw_parts` is stable as of Rust 1.65 for the plain global-allocator case.
    let (ptr, len, cap) = v.into_raw_parts();
    // `v` is consumed — there is no v.len() call possible here, no double-free risk.

    unsafe {
        // Reconstruct an equivalent, fully-functional Vec from the raw parts.
        let rebuilt = Vec::from_raw_parts(ptr, len, cap);
        println!("{rebuilt:?}");
        // `rebuilt` is dropped normally at the end of this block — this is the
        // *only* correct place the allocation gets freed, exactly once.
    }
}
```

- `v.into_raw_parts()` takes `self` by value, so `v` is moved in and its binding dies — there is no way to accidentally call a method on `v` afterward, and no way for `v`'s own `Drop` glue to run a second time on the same pointer.
- `Vec::from_raw_parts` is `unsafe` because the compiler cannot verify `ptr`/`len`/`cap` came from a matching allocation with the same element type and the same allocator — passing mismatched values is instant undefined behavior (double free, buffer overrun, or freeing memory that was never heap-allocated by the global allocator at all).
- Between the `into_raw_parts` call and the `from_raw_parts` call, **nothing owns the memory** from the type system's perspective — if the program panics or returns early in between, that allocation leaks (a safe, if wasteful, outcome) rather than being freed twice (an unsafe one). This asymmetry — leaking is safe, double-freeing is UB — is why Rust's unsafe APIs in this area are designed to fail toward leaks, not toward invalid frees.

`ManuallyDrop<T>` solves the same "temporarily suppress ownership responsibilities" problem but for values that stay inside a struct, rather than being decomposed into raw parts:

```rust
use std::mem::ManuallyDrop;

struct FfiBuffer {
    data: ManuallyDrop<Vec<u8>>,
}

impl FfiBuffer {
    fn hand_off_to_c(mut self) -> (*mut u8, usize, usize) {
        // Take the Vec out of the ManuallyDrop wrapper, then decompose it —
        // combining both techniques covered in this section.
        let vec = unsafe { ManuallyDrop::take(&mut self.data) };
        let (ptr, len, cap) = vec.into_raw_parts();
        std::mem::forget(self); // FfiBuffer's own drop glue must not run either
        (ptr, len, cap)
    }
}
```

- `ManuallyDrop::take` is the moment ownership formally exits Rust's drop-glue tracking for that field — after this call, `self.data` is a logically-empty `ManuallyDrop` slot, and it is the caller's job (here, `hand_off_to_c`) to make sure nothing ever reads it again.
- `mem::forget(self)` is required in addition to `ManuallyDrop::take` — otherwise `FfiBuffer`'s own (derived, in this sketch) drop glue would still run and try to drop the `ManuallyDrop<Vec<u8>>` field, which is a no-op for the *wrapper* itself, but the outer struct might have other fields with real drop glue that you don't necessarily want to suppress — in this narrow example there's nothing else, so `forget` is the blunt-but-correct tool.
- This pattern — `ManuallyDrop::take` then `into_raw_parts` then `forget` — is precisely the shape real FFI wrapper crates use to hand a `Vec`'s buffer to a C `free`-based API and later reconstruct it (or have C free it directly with a matching allocator), and it's a good template for why "who calls free, exactly once" is a question you must answer explicitly the moment `unsafe` raw pointers enter the picture.

### What are similar stuff to this?

- **`Box::into_raw` / `Box::from_raw`**: the single-value analog of `Vec::into_raw_parts`/`from_raw_parts` — same ownership-handoff shape, just simpler because there's only a pointer, no length/capacity triple; used constantly in FFI wrappers that box a Rust value and hand a raw pointer across a C boundary.
- **`mem::forget`**: the blunt instrument underlying both techniques — anywhere you see `into_raw_parts`, `into_raw`, or `ManuallyDrop::take`, know that the type's own drop glue has been (or must be) suppressed by one of these mechanisms, since letting it run after ownership was handed elsewhere is exactly the double-free bug class this section is about.
- **RAII wrapper types around FFI handles (`CString`, `File`'s raw fd)**: the "normal," fully-safe end of the same spectrum — instead of decomposing and reconstructing, these types keep the raw resource wrapped permanently and expose `Drop` as the only path to freeing it; reach for raw decomposition only at an actual FFI boundary where a *different* piece of code needs to become the new owner.

## Drop Check (`dropck`) and `#[may_dangle]`

### What is it?

Drop check (`dropck`) is the specific borrow-checker analysis that decides whether a generic type's borrowed lifetime parameters are allowed to be used within a `Drop` implementation. The concern is narrow but real: a type's destructor might read borrowed data during cleanup, so the compiler must conservatively assume any lifetime parameter appearing in a droppable type has to strictly outlive that type's own destruction — unless the type's author explicitly promises otherwise via the unstable `#[may_dangle]` attribute.

### How it works?

```rust
struct Logger<'a> {
    label: &'a str,
}

impl<'a> Drop for Logger<'a> {
    fn drop(&mut self) {
        println!("dropping logger: {}", self.label); // reads borrowed data
    }
}

fn main() {
    let label = String::from("session-1");
    let _logger = Logger { label: &label };
    // dropck requires `label` to outlive `_logger` — and it does, since
    // `_logger` is declared after `label` and drops first (reverse order).
}
```

- Because `Logger::drop` actually dereferences `self.label`, dropck's conservative rule is exactly right here: if `label` were somehow dropped (freed) before `_logger`, the `println!` inside `drop` would read freed memory — dropck's whole job is to make this ordering a compile error rather than a runtime bug.
- This is why declaration order matters for borrowing structs with `Drop` impls: swapping the two `let` statements above (declaring `_logger` before `label` existed) simply wouldn't compile, since `label` wouldn't exist yet to borrow.
- dropck is conservative *by construction* — it assumes every `Drop` impl might touch every borrowed generic parameter, even if, looking at the actual `drop` body, it provably doesn't. This is a deliberate soundness-over-precision trade-off, not an oversight.

`#[may_dangle]` is the escape hatch for the cases where that conservatism is provably too strict — but it's unstable, gated behind `#![feature(dropck_eyepatch)]`, and used only inside the standard library and nightly-only code, never in ordinary application code on stable Rust:

```rust
// Illustrative — this is what std/core uses internally; #[may_dangle]
// is NOT available on stable Rust and cannot be used in ordinary crates.
//
// unsafe impl<#[may_dangle] T> Drop for Vec<T> {
//     fn drop(&mut self) {
//         // Vec<T>'s destructor drops each T and frees the buffer, but does
//         // NOT read through any borrow *of* T in a way that would be unsound
//         // if T's referent were already gone — so the strict dropck rule
//         // linking T's lifetime to Vec's own destruction is relaxed here.
//     }
// }
```

- `Vec<T>`'s real destructor does call `T::drop` for each element — so it's not that `Vec` ignores `T` entirely, it's that the standard library team has manually proven the specific soundness argument `#[may_dangle]` requires (informally: the destructor only *drops* values of type `T`, it never observes borrowed data *through* a reference *inside* `T` in a way that assumes that referent is still alive) and asserted it via `unsafe`.
- The takeaway for everyday code: if you ever hit a dropck-related lifetime error on a generic struct with a `Drop` impl, and you're confident your destructor genuinely never touches the borrowed data (e.g., it just logs a static message, or only touches non-generic fields), your only stable-Rust fix is to restructure the type — e.g., moving the borrowing field out from under the `Drop` impl, or using `PhantomData` deliberately to *loosen* what the compiler thinks you use (see the PhantomData/Variance chapter) — not to reach for `#[may_dangle]`, which stable code cannot use at all.
- This is one of the rare corners of the language where "the compiler is stricter than necessary" is documented, intentional, and only escapable by the standard library itself — a useful thing to know so you don't spend hours trying to work around a dropck error with unsafe tricks that don't actually apply to your crate.

### What are similar stuff to this?

- **Borrow checker's ordinary "does this reference outlive its data" checks**: dropck is best understood as a specialized *extension* of the same core idea (a reference must not outlive its referent), applied specifically to the moment a destructor runs rather than to ordinary reads and writes.
- **`PhantomData` variance markers** (covered in depth in the PhantomData/Variance chapter): a related but distinct mechanism — `PhantomData<T>` vs `PhantomData<*const T>` changes what the compiler *believes* a type does with `T` for both variance and dropck purposes, and is the stable-Rust tool for shaping dropck's conclusions about your own generic types, as opposed to `#[may_dangle]`, which bypasses the check outright and is unavailable on stable.
- **C++ destructor ordering with member references**: C++ has no equivalent static check at all — a C++ class holding a reference member whose referent is destroyed first produces silent undefined behavior when the destructor runs, exactly the bug class dropck exists to catch at compile time in Rust.
