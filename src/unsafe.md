# Unsafe Rust

Safe Rust's entire value proposition rests on a contract: if your program compiles without `unsafe`, it cannot have data races, dangling pointers, buffer overflows, or a handful of other categories of memory corruption. `unsafe` is the escape hatch that lets you step outside that contract — and the mechanism by which the rest of the ecosystem still gets to rely on it. This chapter covers what `unsafe` actually unlocks, what "soundness" means, the specific ways you can trigger undefined behavior, and how to build safe abstractions on top of unsafe code without breaking the contract for everyone downstream.

## The `unsafe` keyword

### What is it?

`unsafe` is a keyword that marks code the compiler cannot fully verify as memory-safe, and asks the programmer to manually uphold the invariants the compiler would normally check. It does **not** turn off the borrow checker, disable type checking, or make your code "faster" — it only unlocks five additional operations that are otherwise forbidden. You reach for `unsafe` when you need to do something the type system cannot express as safe: dereference a raw pointer, call into C, implement a data structure with aliased mutable state, or hand-roll a performance-critical primitive that the standard library's safe APIs can't express.

### How it works?

`unsafe` appears in exactly two grammatical positions, and they mean different things:

1. **`unsafe fn`** — a function signature declaring that *calling* this function has preconditions the compiler cannot check. The caller must read the docs and uphold them.
2. **`unsafe { ... }`** — a block where you assert "I have checked the preconditions for every unsafe operation in here." This is where the actual unsafe operations must live.

Inside an `unsafe` block, exactly five things become legal that are illegal in safe Rust:

```rust
static mut COUNTER: u32 = 0;

unsafe fn dangerous() {
    // body omitted
}

union IntOrFloat {
    i: u32,
    f: f32,
}

fn demo(ptr: *const i32) {
    unsafe {
        // 1. Dereference a raw pointer
        let _val = *ptr;

        // 2. Call an unsafe function (including FFI functions)
        dangerous();

        // 3. Access or mutate a mutable static variable
        COUNTER += 1;

        // 4. Implement an unsafe trait
        // (see below)

        // 5. Access a union field
        let u = IntOrFloat { i: 42 };
        let _as_float = u.f;
    }
}

unsafe trait Trustworthy {}
unsafe impl Trustworthy for i32 {}
```

- Note that `unsafe fn dangerous()` being callable required an `unsafe` block at the call site — the keyword propagates a *contract*, not a runtime mode.
- `static mut` is being phased toward `SyncUnsafeCell`-style patterns in newer Rust because unsynchronized global mutation is almost always a footgun; treat any `static mut` you see as a red flag worth double-checking. **In new code, prefer reaching for `std::sync::atomic::Atomic*` types, a `Mutex`, or `std::sync::OnceLock` instead of `static mut` entirely** — they give you the same "shared, mutable, global" capability with either lock-free, checked synchronization (atomics) or blocking, checked synchronization (`Mutex`), with no `unsafe` required at the call site and no risk of the data races `static mut` makes trivially easy to introduce.
- A `union` (briefly: `union IntOrFloat { i: u32, f: f32 }`) is a C-style type where all fields share the *same* memory — unlike an `enum`, there's no hidden discriminant tag recording which field was last written, so the compiler has no way to know whether reading `.f` after writing `.i` is meaningful; that's exactly why reading a union field requires `unsafe` — you're asserting you know which interpretation of those bits is currently valid.
- `unsafe trait` / `unsafe impl` exist for traits like `Send` and `Sync` where the compiler cannot verify the safety property (e.g., "this type is actually safe to share across threads") — implementing it is a promise, not a proof.
- Rust 2024 introduced `unsafe extern` blocks and tightened `unsafe attr` requirements; the trend across editions is to make every unsafe *obligation* textually explicit rather than implicit.

An important corollary: `unsafe` does not disable borrow checking, lifetime checking, or type checking. This still fails to compile even inside `unsafe`:

```rust
fn still_checked() {
    let mut v = vec![1, 2, 3];
    unsafe {
        let r1 = &v[0];
        v.push(4); // still a borrow-checker error — unsafe doesn't help
        println!("{r1}");
    }
}
```

### What are similar stuff to this?

- **`extern "C" fn` / FFI boundaries**: alike in that both involve trust the compiler can't verify; differs because FFI is about calling convention and ABI compatibility rather than memory operations per se; prefer combining both when writing bindings — `unsafe` for the call, `extern "C"` for the ABI (see the [FFI](./ffi.md) chapter).
- **`MaybeUninit<T>`**: alike in that it's another tool for expressing "the compiler can't verify this is initialized/valid"; differs because it's a *type*, not a keyword — it defers the "is this valid?" question to when you call `.assume_init()`, which is itself an unsafe operation; prefer `MaybeUninit` over `mem::uninitialized` (removed) or unsafe transmutes when building up a value field-by-field.
- **`#[no_mangle]` / `#[repr(C)]`**: alike in that they're often paired with unsafe code; differs because they control symbol names and layout, not memory access legality; you'll see them together constantly in FFI code but they solve orthogonal problems.
- **Miri / sanitizers**: not a language feature but the practical *complement* to unsafe — since the compiler can't check unsafe code, tools like Miri interpret your program and catch UB dynamically; treat Miri as mandatory tooling for any nontrivial unsafe code, the same way you'd treat a type checker for safe code.

## Soundness

### What is it?

A safe abstraction is **sound** if no sequence of calls to its safe, public API — no matter how adversarial — can trigger undefined behavior. Soundness is a property of the boundary between unsafe internals and the safe API surface, not a property of any single line of code. A function can contain zero `unsafe` blocks and still be unsound (if it calls something unsound), and a function riddled with `unsafe` can be perfectly sound (if it never exposes a way to violate its invariants). You care about soundness because it's the thing that lets safe Rust callers stop thinking about memory safety entirely — the moment one crate's "safe" API is actually unsound, that guarantee silently evaporates for every caller, transitively, with no compiler warning.

### How it works?

Soundness is established by manual reasoning, not by the compiler. The recipe:

1. Identify every invariant your unsafe code relies on (e.g., "this pointer is non-null and points to `len` valid `T`s").
2. Ensure every *safe* entry point to your type either establishes that invariant or is impossible to call in a way that violates it.
3. Ensure the invariant is maintained across all safe operations, including ones a caller might chain in unexpected orders (`Drop`, panics mid-operation, re-entrancy).

A classic unsound function — this compiles, uses no unsafe itself at the call site, but is unsound because it hands out a reference that outlives its backing storage. It uses `std::mem::transmute::<A, B>`, a function worth defining before you see it in action: `transmute` reinterprets a value's bits *as if* they were a different type `B`, with the same size, and no checking whatsoever that the result is actually valid for `B` — it is one of the most dangerous functions in the standard library precisely because it will happily compile code that produces nonsense or UB if the two types aren't truly bit-compatible in the way you assumed:

```rust
fn first_word_unsound(s: &str) -> &'static str {
    // pretend implementation that "leaks" a reference with the wrong lifetime
    // via a raw pointer cast inside — the signature *lies* to callers.
    unsafe { std::mem::transmute::<&str, &'static str>(s) }
}
```

- The `unsafe` block here compiles fine, but it breaks the caller's mental model: they can now hold a `&'static str` that actually points into a short-lived stack frame.
- This is the essence of unsoundness — the *safe-looking signature* (`fn(&str) -> &'static str`) makes a promise the implementation doesn't keep.
- Nobody calling this function needs `unsafe` to trigger UB — that's precisely why it's a soundness bug, not a documented-precondition issue.

Contrast with a sound abstraction that uses unsafe internally but never lets a safe caller misuse it:

```rust
pub struct FixedBuf {
    data: Box<[u8]>,
    len: usize,
}

impl FixedBuf {
    pub fn new(capacity: usize) -> Self {
        Self { data: vec![0; capacity].into_boxed_slice(), len: 0 }
    }

    pub fn push(&mut self, byte: u8) -> Result<(), &'static str> {
        if self.len >= self.data.len() {
            return Err("full");
        }
        // SAFETY: len < data.len() was just checked, so this index is in bounds.
        unsafe {
            *self.data.get_unchecked_mut(self.len) = byte;
        }
        self.len += 1;
        Ok(())
    }
}
```

- The invariant (`len <= data.len()`) is established in `new` and the only place `len` changes is `push`, which checks the bound *before* using `get_unchecked_mut`.
- Because `data` and `len` are private fields, no external caller can violate the invariant directly — the struct's module boundary is doing real safety work.
- The `SAFETY:` comment is not decorative — it's the standard convention (and a Clippy lint, `undocumented_unsafe_blocks`) for recording *why* the unsafe operation is valid at this call site.

### What are similar stuff to this?

- **Type-state / invariant-by-construction patterns**: alike in that both use the type system to make invalid states unrepresentable; differs because soundness is about *unsafe code* keeping its promises, while typestate (see [API design](./api-design.md)) is a pure-safe-Rust technique for the same underlying goal — encoding invariants so misuse doesn't compile.
- **Correctness**: alike in that both are properties you want; differs sharply — a function can be perfectly sound (never triggers UB) while still returning wrong answers. Soundness is the *floor* (no UB), not the *ceiling* (correct behavior).
- **`#[must_use]` and API ergonomics**: alike in that both aim to prevent misuse; differs because those are lint-level nudges a caller can ignore, whereas a sound API makes misuse *impossible to compile* or impossible to trigger UB from, not just discouraged.

## Undefined behavior categories

### What is it?

Undefined behavior (UB) is behavior the language specification places no constraints on whatsoever — once your program does one of a specific, enumerated list of things, the compiler is licensed to assume it never happens, and optimizations built on that assumption can produce arbitrarily strange results (not just "the obvious bad value," but crashes, deleted branches, or seemingly time-traveling effects). Rust's UB list is deliberately narrow compared to C, but it exists precisely for the operations `unsafe` unlocks. Understanding the *categories* matters because "it worked when I ran it" is not evidence of soundness — UB is a compile-time contract violation whose consequences may or may not manifest at runtime, depending on the optimizer, on unrelated code changes, or on the phase of the moon.

### How it works?

Before the list of triggers, it's worth triaging three things people often lump together as "something went wrong," because your response to each should be completely different:

- **A logic error** (e.g., an off-by-one that computes a wrong-but-in-bounds answer) is fully defined behavior — annoying, but debuggable with an ordinary debugger, and it never corrupts memory or lies about program state.
- **A panic** is also fully defined behavior — a controlled unwind or abort with a message, specified by the language, always strictly safer than UB even though it's also "something going wrong."
- **UB** is the odd one out: the compiler is licensed to assume it never happens at all, so a UB-triggering bug can silently corrupt data, delete "impossible" branches (including ones that used to work before an unrelated change), or make a debugger itself lie to you — there is no floor on how bad the consequence can be, and no guarantee it manifests the same way twice.

Only the third category is what the rest of this section is about. The `rustc` reference lists these as concrete triggers of UB. Each has a distinct shape:

```rust
use std::ptr;

fn ub_examples() {
    // 1. Data races: unsynchronized concurrent mutation/read of the same memory.
    //    (requires unsafe + threads to construct; omitted here)

    // 2. Dereferencing a dangling or unaligned pointer.
    let p: *const u32 = ptr::null();
    // unsafe { let _ = *p; }  // UB: null deref — DO NOT RUN

    // 3. Breaking pointer aliasing rules (see raw-pointers.md): mutating
    //    through one pointer while a `&` reference to the same data is live.

    // 4. Producing an invalid value for a type, e.g. a bool that isn't 0 or 1,
    //    or a char outside valid Unicode scalar values.
    // let _b: bool = unsafe { std::mem::transmute::<u8, bool>(3) }; // UB

    // 5. Unwinding across an `extern "C"` boundary (see ffi.md).

    // 6. Mutating an immutable value, e.g. via UnsafeCell misuse or
    //    a `&T` cast to `*mut T` and written through without real
    //    interior mutability backing it.

    // 7. Two related mistakes, both UB: calling `std::hint::unreachable_unchecked()`
    //    from code that, despite the name, actually does get reached; and
    //    calling an unchecked indexing/slicing API (`get_unchecked`, etc.)
    //    with an out-of-bounds index. In both cases you are the one telling
    //    the compiler "trust me, this can't happen" — and it's UB exactly
    //    when that claim turns out to be false.
}
```

- Every example above requires an `unsafe` block to even attempt — this is the entire point: safe Rust is constructed so that none of its operations can reach these states.
- "Invalid value" UB is subtle and easy to miss: a `bool` is specified to always be the bit pattern `0` or `1`; constructing any other pattern via `transmute` or uninitialized memory is UB *the moment the value exists*, even before you use it.
- Aliasing UB is the one that trips up the most experienced C/C++ programmers moving to Rust, because C's rules are looser — see the dedicated [raw pointers](./raw-pointers.md) chapter for the exact rules Rust (and LLVM's `noalias`) assume.
- UB is not "your program crashes" — it is "the compiler may assume this branch is unreachable and delete the bounds check that would have caught the bug," which is *worse* than a crash because it can silently corrupt data instead.

A concrete illustration of "UB is not just a crash" — code that looks harmless but relies on the compiler *not* seeing that a condition is violated:

```rust
fn get(slice: &[i32], idx: usize) -> i32 {
    if idx < slice.len() {
        unsafe { *slice.get_unchecked(idx) }
    } else {
        unsafe { std::hint::unreachable_unchecked() } // UB if this branch runs!
    }
}
```

- If the bounds check above is ever wrong (e.g. due to a future refactor), `unreachable_unchecked` doesn't panic — it tells the optimizer "assume this is never reached," which can let it delete the surrounding bounds check retroactively, in code compiled *before* the bug was introduced.
- This is why `unreachable_unchecked` and friends are reserved for cases you can *prove*, typically right next to a check like this one, never for "probably never happens."

### What are similar stuff to this?

- **C/C++ undefined behavior**: alike in the fundamental concept (compiler assumes it can't happen, optimizes accordingly); differs because Rust's list is much shorter and almost entirely gated behind `unsafe`, whereas ordinary C arithmetic (signed overflow, strict aliasing violations from innocuous-looking casts) is UB with no keyword warning you; prefer thinking of Rust UB as "the stuff you specifically opted into," not an ambient risk.
- **Panics**: alike in that both are "something went wrong" signals; differs enormously — a panic is *defined* behavior (unwind or abort, cleanly, per the language spec), while UB is the absence of any defined behavior at all; a panic is always safer than UB.
- **Logic errors / `debug_assert!` failures**: alike in severity to the programmer; differs because a logic error (e.g. off-by-one producing a wrong-but-in-bounds answer) is still 100% defined behavior — annoying, not catastrophic, and always debuggable with a normal debugger, unlike UB which can make the debugger itself lie to you.
- **Miri-detectable UB vs. "worked in practice" UB**: not a different kind of UB, but a practical distinction — some UB is caught reliably by Miri/ASan, some depends on optimization level and may only appear in `--release`; never treat "passed in debug mode" as evidence of soundness.

## Invariants and safety contracts

### What is it?

An invariant is a condition that must hold true across an unsafe boundary — either invariably (a *type invariant*, always true whenever a value of that type exists) or as a *precondition* (must be true right before an unsafe call, and the callee is allowed to assume it). Rust's unsafe code review culture is built almost entirely around documenting these explicitly, because the compiler cannot check them for you — the only defense is disciplined, written-down reasoning that gets re-verified every time the surrounding code changes.

### How it works?

There are two distinct flavors, and mixing them up is a common source of bugs:

1. **Preconditions** — documented on `unsafe fn`, describing what the *caller* must guarantee before calling.
2. **Type invariants** — properties a struct's private fields must always satisfy, enforced entirely by controlling construction and mutation through a module boundary.

```rust
use std::ptr;

/// # Safety
/// `ptr` must be non-null, properly aligned for `T`, and point to a
/// live, initialized `T` that this call takes exclusive ownership of.
unsafe fn take_ownership<T>(ptr: *mut T) -> T {
    // SAFETY: precondition documented above is the caller's responsibility.
    unsafe { ptr::read(ptr) }
}

pub struct NonEmptyVec<T> {
    inner: Vec<T>, // INVARIANT: inner.len() >= 1, always.
}

impl<T> NonEmptyVec<T> {
    pub fn new(first: T) -> Self {
        Self { inner: vec![first] } // establishes the invariant
    }

    pub fn push(&mut self, item: T) {
        self.inner.push(item); // len only grows — invariant preserved
    }

    pub fn pop(&mut self) -> Option<T> {
        if self.inner.len() > 1 {
            self.inner.pop() // only pop if it keeps len >= 1
        } else {
            None // refuse to break the invariant
        }
    }

    pub fn first(&self) -> &T {
        // SAFETY: invariant guarantees inner is never empty.
        unsafe { self.inner.get_unchecked(0) }
    }
}
```

- `take_ownership`'s `# Safety` doc comment is a convention enforced by Clippy's `missing_safety_doc` lint — every `unsafe fn` in a public API should carry one.
- `NonEmptyVec`'s invariant is enforced structurally: `inner` is private, `new` establishes it, `push` can't break it, and `pop` actively checks before it could break it — this is what "safe abstraction" means in practice.
- `first()` can use `get_unchecked` specifically *because* the invariant is airtight — this is the payoff for the discipline: real, measurable, `unsafe`-justified performance wins with zero risk to callers.
- If you ever add a method that touches `inner` directly, you must re-verify it against the invariant comment — this is why keeping the invariant statement colocated with the field matters so much for maintainability.

### What are similar stuff to this?

- **Function preconditions in safe code (documented but unchecked)**: alike in spirit (a contract the caller must uphold); differs because violating a *safe* function's documented precondition (e.g. "don't call with a negative number" on a function that then panics) is at worst a panic/logic error, never UB — the stakes for `unsafe fn` preconditions are categorically higher.
- **`assert!` vs. `debug_assert!` vs. trusting the precondition**: alike in that all three "check" something; differs in when/whether they run — `assert!` always checks (safe fallback), `debug_assert!` only in debug builds (a middle ground many unsafe functions use to catch violations during testing without paying for it in release), and pure trust checks nothing (fastest, riskiest); choose based on how expensive the check is relative to the operation and how catastrophic a violation would be.
- **Design by Contract (Eiffel-style pre/postconditions)**: alike in the core idea of documented, boundary-crossing obligations; differs because Rust has no language-level contract syntax or runtime enforcement — it's convention (`# Safety` doc comments) plus lints, not a checked language feature.
- **Newtype-enforced invariants (safe Rust)**: alike in using construction control to guarantee a property (e.g. a `NonZeroU32`); differs because those invariants are checked by the compiler's type system with zero unsafe code involved — prefer a safe newtype whenever the invariant can be expressed as "which values inhabit this type" rather than "what this raw memory contains."
