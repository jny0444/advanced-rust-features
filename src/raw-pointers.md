# Raw Pointers and Aliasing

References (`&T`, `&mut T`) come with compiler-enforced guarantees: non-null, aligned, pointing to a live value, and obeying strict aliasing rules. Raw pointers (`*const T`, `*mut T`) throw all of that overboard — they're the pointer type C gives you, and Rust gives you exactly as many guarantees as C does: none, at compile time. This chapter covers the raw pointer types, the (evolving) concept of pointer provenance, the standard conversion APIs, `NonNull<T>`, and — critically — the aliasing rules you must uphold by hand once you're working with raw pointers instead of references.

## `*const T` and `*mut T`

### What is it?

`*const T` and `*mut T` are Rust's raw pointer types: plain memory addresses with a type attached, carrying none of the compile-time liveness, alignment, or exclusivity guarantees that references carry. You reach for them when you need a pointer that can be null, can dangle temporarily, can alias other pointers freely, or needs to cross an FFI boundary where the callee has no concept of Rust's borrow checker.

### How it works?

Raw pointers can be created from references (a widening operation, always safe), from integers (via `as`, only meaningful if you know what you're doing), or returned by allocator/FFI APIs. *Creating* one is always safe; *dereferencing* one requires `unsafe`.

```rust
fn demo() {
    let x = 42i32;
    let r: &i32 = &x;

    // Creating raw pointers from references: always safe, no unsafe needed.
    let p_const: *const i32 = r as *const i32;
    let p_mut: *mut i32 = &mut 10i32 as *mut i32;

    // Dereferencing: requires unsafe.
    let value = unsafe { *p_const };
    println!("{value}");

    // Pointer arithmetic — offset by element count, not bytes.
    let arr = [1, 2, 3, 4, 5];
    let base: *const i32 = arr.as_ptr();
    unsafe {
        let third = *base.add(2); // base + 2 * size_of::<i32>()
        println!("{third}");
    }

    // A dangling raw pointer is perfectly legal to *create* — only
    // dereferencing it is unsafe/UB.
    let dangling: *const i32 = std::ptr::null();
    println!("{}", dangling.is_null());
}
```

- `*const T` is "read-only" only by convention/API design — you can still cast a `*const T` to `*mut T` with `as` or `.cast_mut()`, so it is not a true safety boundary the way `&T` is. Immutability of raw pointers is advisory, not enforced.
- `.add(n)` / `.sub(n)` do pointer arithmetic in units of `T`, mirroring C's pointer arithmetic; going out of bounds of the same allocation is itself UB even without dereferencing, which surprises people coming from C.
- Comparing two raw pointers with `==` compares addresses, but comparing pointers into *different* allocations, or doing arithmetic that leaves the bounds of one allocation, is explicitly called out in the docs as something the optimizer may not respect predictably — treat "one-past-the-end" as the only safe out-of-bounds address (same rule as C++ iterators).
- Raw pointers implement neither `Send` nor `Sync` by default — wrapping one in a struct makes that struct `!Send`/`!Sync` unless you manually `unsafe impl` those traits after verifying it's actually safe (see [Send and Sync](./send-sync.md)).

### What are similar stuff to this?

- **References (`&T` / `&mut T`)**: alike in that both "point at" data; differs because references are checked by the borrow checker for liveness, alignment, and exclusive-vs-shared access at compile time, while raw pointers check nothing; prefer references for essentially all code, and only drop to raw pointers at the edges (unsafe internals, FFI, custom allocators).
- **`usize` addresses**: alike in that a raw pointer's bit pattern often *is* just an address; differs because Rust pointers additionally carry **provenance** (see below) — a `usize` you round-tripped through pointer-to-integer casts may lose the metadata the compiler needs to reason about aliasing, which is exactly why `strict_provenance` APIs exist.
- **C pointers**: alike in almost every mechanical respect (arithmetic, casts, nullability); differs in that Rust's aliasing model (`noalias`-based, borrowed from LLVM) is stricter than C's `restrict`-free default, so "it's fine in C" code translated verbatim to raw-pointer Rust can be UB — never assume C intuition transfers 1:1.
- **`NonNull<T>`**: alike in being a thin pointer wrapper; differs by statically ruling out null, which is exactly the kind of narrowing you want once you know a pointer can never be null — covered in detail below.

## Provenance (conceptually)

### What is it?

Provenance is the (informal, increasingly formalized) idea that a pointer is not *just* an address — it also carries metadata about *which allocation it's allowed to access* and *how it came to exist*. Two pointers can have the bitwise-identical address and still not be interchangeable, because one has provenance over the allocation and the other doesn't (e.g., it was reconstructed from a raw integer that happened to match). You care about provenance because it's the concept underlying why certain pointer-integer round-trips are UB even when "the number is right," and it explains real optimizer behavior (like why LLVM can miscompile code that looks correct if you reason about pointers as plain integers).

Ground this before going further: provenance has **no runtime representation at all** — you cannot print it, store it, or observe it through any normal means; two pointers with "different" provenance and the same address are byte-for-byte identical in memory. It exists purely as a rule the abstract machine (and the optimizer built on top of it) uses to decide what's legal, which makes it feel unfalsifiable — except that Miri *does* model provenance during interpretation and will flag a provenance violation as an error even when the program "would have worked" on real hardware. Treat Miri as the practical way to make this invisible concept concrete and checkable.

### How it works?

Provenance is not (yet) something you can print or directly inspect in stable Rust the way you can with an address — it's the semantic layer the compiler and optimizer use. Practically, it shows up in two places: pointer-to-integer casts losing information, and the `strict_provenance` APIs designed to make provenance-preserving code explicit.

```rust
fn provenance_demo() {
    let mut data = [1u8, 2, 3, 4];
    let p1: *mut u8 = data.as_mut_ptr();

    // Casting to an integer conceptually "exposes" the address but the
    // resulting usize has no provenance of its own.
    let addr = p1 as usize;

    // Reconstructing a pointer from a bare integer is legal but the
    // compiler must treat it conservatively — it doesn't know which
    // allocation (if any) that address is valid for. This is exactly
    // the operation strict-provenance APIs try to make you avoid.
    let p2 = addr as *mut u8;

    // Prefer provenance-preserving arithmetic: derive new pointers from
    // an existing pointer you already hold, rather than round-tripping
    // through an integer.
    let p3 = unsafe { p1.add(1) }; // p3 provably derived from p1's allocation

    unsafe {
        *p3 = 99; // sound: p3's provenance traces back to `data`
        println!("{:?}", data);
    }
    let _ = p2; // avoid dereferencing pointers reconstructed from raw ints
}
```

- The core rule of thumb: **derive pointers from pointers, not from integers**, whenever you need to do arithmetic or navigate within an allocation — this keeps provenance intact and keeps the compiler's aliasing assumptions valid.
- `sptr`-style / `std::ptr` "strict provenance" APIs (`.addr()`, `.with_addr()`, `.expose_provenance()` / `.from_exposed_addr()` as of newer nightly/stable iterations) exist specifically to give you an explicit, opt-in way to do integer round-trips when you truly need to (e.g., tagged pointers, storing a pointer in an `AtomicUsize`). **This corner of the API is still actively evolving** — exact method names, which ones are stable vs. nightly-only, and even the surrounding terminology have changed more than once; check the current `std::ptr` documentation rather than trusting any specific method name to still be current.
- Provenance is why two pointers can compare equal (`p1 == p2` as addresses) yet using the "wrong" one for a write can, in principle, be treated as UB by an aggressive optimizer — this is not a hypothetical, it mirrors real miscompilations found in C/C++ code using similar patterns.
- Miri actively models provenance and will flag violations (like using a pointer derived from a since-freed allocation, even if a *new* allocation happens to reuse the same address) — this is one of the best reasons to run unsafe-heavy test suites under Miri.

### What are similar stuff to this?

- **Fat pointers (`&dyn Trait`, `&[T]`)**: alike in being "pointer plus metadata"; differs because fat pointer metadata (vtable pointer, length) is explicit and visible in the type's size, whereas provenance metadata is invisible, compiler-internal bookkeeping with no runtime representation at all.
- **(Optional, niche comparison) CHERI / hardware capability pointers**: a research/emerging hardware architecture that attaches similar "what am I allowed to access" metadata to a pointer, but enforces it in actual hardware at runtime — Rust's provenance is the same *idea* purely at the compile-time/abstract-machine level, with no runtime check or representation. Fine to skip this comparison entirely if CHERI is unfamiliar; it's not something you need to know to work with Rust's provenance rules day to day.
- **C's strict aliasing + `restrict`**: alike in that both are compiler assumptions about pointer relationships used to license optimizations; differs because C's is opt-in per-pointer (`restrict`) and famously easy to violate silently, while Rust's aliasing assumptions (`&mut` implies `noalias`) are the *default* for references and only escaped via raw pointers.

## `as_ptr` / `as_mut_ptr` and conversions

### What is it?

`as_ptr()` and `as_mut_ptr()` are the standard, idiomatic methods on collection and smart-pointer types (`Vec<T>`, `[T]`, `String`, `Box<T>`, `Rc<T>`, etc.) for obtaining a raw pointer to their backing storage. They exist because sometimes you need to hand a pointer to FFI, implement a custom iterator, or do manual memory manipulation, without giving up the owning type's normal safe API.

### How it works?

These methods borrow the collection (immutably or mutably, matching `_ptr` vs `_mut_ptr`) and return a raw pointer valid for as long as the borrow — and, transitively, for as long as the backing allocation isn't reallocated.

```rust
fn as_ptr_demo() {
    let v = vec![10, 20, 30];
    let p: *const i32 = v.as_ptr();

    unsafe {
        for i in 0..v.len() {
            println!("{}", *p.add(i));
        }
    }

    let mut v2 = vec![1, 2, 3];
    let p_mut: *mut i32 = v2.as_mut_ptr();
    unsafe {
        *p_mut.add(0) = 100; // write through the mutable raw pointer
    }
    println!("{v2:?}");

    // DANGER: reallocation invalidates previously taken pointers.
    let mut v3 = Vec::with_capacity(1);
    v3.push(1);
    let stale = v3.as_ptr();
    v3.push(2); // may reallocate — `stale` can now dangle
    // unsafe { println!("{}", *stale); } // potential UB, do not run
    let _ = stale;
}
```

- `as_ptr`/`as_mut_ptr` do **not** allocate or copy — they expose the *existing* backing buffer, so any operation that can move or reallocate that buffer (`push`, `insert`, `reserve` past capacity, or the collection being dropped) invalidates every raw pointer you took from it.
- This is the single most common raw-pointer bug in real code: taking a pointer, then calling a `&mut self` method on the same collection, then dereferencing the stale pointer.
- `NonNull::new(ptr)` is the idiomatic next step once you have a raw pointer you know is non-null and want to store it in a struct — see below.
- For FFI, `as_ptr()` combined with `.len()` is the standard way to pass a Rust slice/`Vec` as a `(pointer, length)` pair to a C function expecting exactly that (see [FFI](./ffi.md)).

### What are similar stuff to this?

- **`into_raw` / `from_raw` (`Box::into_raw`, `CString::into_raw`)**: alike in producing a raw pointer from a Rust type; differs fundamentally in *ownership semantics* — `as_ptr` borrows and leaves the owner intact, while `into_raw` consumes the value and transfers ownership to the raw pointer, obligating you to later call the matching `from_raw` (or leak memory / double-free).
- **`Vec::leak` / `Box::leak`**: alike in producing a long-lived raw reference; differs because leaking intentionally forgoes automatic deallocation entirely (you get a `'static` reference, not a pointer you must remember to free) — a deliberate, different trade-off than a borrowed `as_ptr`.
- **`ptr::addr_of!` / `ptr::addr_of_mut!`**: alike in producing raw pointers to data; differs because they can create a pointer to a field *without* creating an intermediate reference at all — critical for `#[repr(packed)]` structs or partially-initialized memory where forming a `&`/`&mut` reference to a misaligned or uninitialized field would itself be UB.

## `NonNull<T>`

### What is it?

`NonNull<T>` is a wrapper around `*mut T` that statically guarantees the pointer is never null, while still opting out of all the other guarantees a real reference would give you (liveness, aliasing, alignment aren't checked). It's the standard building block for writing custom smart pointers and collections in the standard library and ecosystem crates — it's what `Box`, `Vec`, `Rc`, and `Arc` use internally to store their backing pointer.

### How it works?

`NonNull<T>` is constructed via `NonNull::new` (which returns `Option<NonNull<T>>`, checking for null) or `NonNull::new_unchecked` (which trusts you). Dereferencing still requires going through `.as_ptr()`/`.as_ref()`/`.as_mut()`, all of which remain unsafe or return raw pointers, because non-null is the *only* guarantee it adds.

```rust
use std::ptr::NonNull;

struct MyBox<T> {
    ptr: NonNull<T>,
}

impl<T> MyBox<T> {
    fn new(value: T) -> Self {
        let boxed = Box::new(value);
        // Box::into_raw never returns null, so new_unchecked is sound here.
        let ptr = unsafe { NonNull::new_unchecked(Box::into_raw(boxed)) };
        MyBox { ptr }
    }

    fn get(&self) -> &T {
        // SAFETY: ptr came from a live Box we own; it's never null,
        // never reallocated (we never touch it besides drop), and
        // properly aligned because Box guaranteed it at construction.
        unsafe { self.ptr.as_ref() }
    }
}

impl<T> Drop for MyBox<T> {
    fn drop(&mut self) {
        // SAFETY: we own this pointer exclusively and it was created
        // by Box::into_raw, so reconstructing the Box to drop it is valid.
        unsafe {
            drop(Box::from_raw(self.ptr.as_ptr()));
        }
    }
}
```

- **Plain-English walkthrough of `MyBox`:** `new` asks the ordinary allocator for space via `Box::new`, then immediately hands ownership of that heap allocation over to a raw pointer with `Box::into_raw` (so nothing will auto-`Drop` it anymore) and wraps that pointer in `NonNull` — safe to do with `new_unchecked` specifically because we just got the pointer from a `Box`, which never returns null. `get` reads through the pointer to hand back an ordinary `&T`, trusting that the allocation is still alive and untouched. `Drop` does the reverse of `new`: it reconstructs a real `Box<T>` from the raw pointer via `Box::from_raw` (handing ownership back to something that knows how to deallocate) and immediately drops *that*, which is what actually frees the memory — `MyBox` itself never calls a deallocator directly, it just borrows `Box`'s own drop logic one more time at the end.
- `NonNull<T>` is itself covariant in `T` (like `*const T`, unlike `*mut T` which is invariant) — this is a deliberate design choice, and part of why standard collections use `NonNull` internally instead of a bare `*mut T`.
- `NonNull<T>` being non-null enables the null-pointer optimization for `Option<NonNull<T>>`: it's guaranteed to be the same size as `NonNull<T>` itself, with `None` represented as the null bit pattern (see [Repr and Memory Layout](./repr-layout.md)).
- Note `NonNull<T>` does **not** imply the pointer is valid/dereferenceable or that `T` is initialized — it only rules out one specific invalid state (the null address). All the same aliasing and lifetime obligations from raw pointers still apply, by hand.
- `MyBox` above is a minimal sketch of how `Box<T>` itself is implemented — this pattern (own a `NonNull<T>`, reconstruct ownership in `Drop`) generalizes to most custom-container internals.

### What are similar stuff to this?

- **`*mut T` / `*const T`**: alike in being the same underlying pointer; differs by the single added guarantee (non-null); prefer `NonNull<T>` any time you're storing a pointer in a struct field long-term, since it documents (and enforces) an invariant you'd otherwise have to track manually.
- **`Option<&T>`**: alike in modeling "maybe absent"; differs because `&T` is a full reference with all its guarantees (and lifetime tracking), while `NonNull<T>` deliberately gives up those extra guarantees for use in unsafe internals where a borrow-checked lifetime doesn't fit (e.g., self-referential or intrusive data structures).
- **`std::ptr::null_mut()` sentinel patterns (C-style)**: alike in the underlying "null means absent" convention; differs because C leaves you to remember and check that convention by hand everywhere, while `NonNull<T>` bakes the "never null" half of that convention into the type, and pairing it with `Option<NonNull<T>>` gets you the "maybe absent" half back for free with zero size overhead.

## Aliasing rules: raw pointers vs. references

### What is it?

Aliasing rules define when it's legal for two pointers/references to refer to overlapping memory while one of them can write. References enforce this at compile time (`&mut T` is exclusive — no other `&T` or `&mut T` may be live at the same time); raw pointers enforce nothing, and it's entirely on you to avoid violating the same underlying rules the optimizer still assumes. Understanding this distinction is essential the moment you mix references and raw pointers to the same data, which happens constantly in unsafe code (`as_mut_ptr` on a `&mut Vec<T>`, then passing that pointer around).

### How it works?

The mental model: Rust's optimizer (via LLVM) assumes that for the lifetime of a `&mut T`, no other pointer — raw or reference — will read or write that memory. Violate this with raw pointers and you get UB, even though raw pointers themselves don't "know" about the rule.

```rust
fn aliasing_violation_illustrative(v: &mut Vec<i32>) {
    let r: &mut i32 = &mut v[0];         // exclusive borrow of v[0] begins
    let p: *mut i32 = v.as_mut_ptr();     // ILLUSTRATIVE: overlapping raw ptr
    unsafe {
        // *p = 5;                        // would write while `r` is still live
        // println!("{r}");               // UB: aliased mutable access
    }
    println!("{r}");
}

fn safe_pattern(v: &mut [i32]) {
    // Correct: get the raw pointer *after* you're done with the reference,
    // or don't hold both simultaneously.
    let p = v.as_mut_ptr();
    unsafe {
        for i in 0..v.len() {
            *p.add(i) *= 2; // only the raw pointer is live here — no reference aliases it
        }
    }
}

// Advanced — this reimplements a std internal technique; it's fine to skim
// this one and come back to it later once the aliasing rules above feel
// natural, rather than treating it as required to fully unpack right away.
fn split_at_mut_style(s: &mut [i32], mid: usize) -> (&mut [i32], &mut [i32]) {
    let len = s.len();
    let ptr = s.as_mut_ptr();
    assert!(mid <= len);
    unsafe {
        // SAFETY: [0, mid) and [mid, len) are disjoint, non-overlapping
        // regions of the same allocation, so two simultaneous &mut
        // slices into them do not alias each other.
        (
            std::slice::from_raw_parts_mut(ptr, mid),
            std::slice::from_raw_parts_mut(ptr.add(mid), len - mid),
        )
    }
}
```

- The commented-out lines in `aliasing_violation_illustrative` show the shape of the bug: a `&mut i32` (`r`) is live, and a raw pointer write happens to the *same address* — this is exactly the pattern `slice::split_at_mut`'s implementation must avoid (and does, by construction, since it splits into disjoint ranges).
- `safe_pattern` works because there is no live `&mut` reference overlapping the raw pointer's use — the raw pointer is the *only* handle to that memory for the duration of the unsafe block.
- `split_at_mut_style` reimplements the standard library's actual technique: it's impossible to write this function using only safe references (the borrow checker can't prove two `&mut` borrows into the same slice are disjoint), so the real `split_at_mut` uses exactly this raw-pointer-plus-manual-proof pattern internally.
- The general rule: **you may have many raw pointers to the same data, or one exclusive reference, never both overlapping at once with a live write** — this generalizes the `&`/`&mut` exclusivity rule to the raw-pointer world, just unchecked.

### What are similar stuff to this?

- **The borrow checker's exclusivity rule**: alike in enforcing the exact same underlying no-aliased-mutation principle; differs because it's checked at compile time for references, and becomes an unchecked, manually-verified obligation the instant you introduce raw pointers — this chapter's rules are "what the borrow checker would have told you, if it could see raw pointers."
- **C's `restrict` keyword**: alike in purpose — licensing the optimizer to assume no aliasing; differs because `restrict` is opt-in and rarely used in practice, whereas Rust's `&mut` implies non-aliasing *by default*, which is why "translate C to Rust raw pointers" line-by-line frequently introduces UB that wasn't there in the (looser) C original.
- **`UnsafeCell<T>`**: alike in being the other legal way to have overlapping mutable access; differs because `UnsafeCell` is the *sanctioned* escape hatch the standard library and compiler specifically know about and account for — any type that allows aliased mutation without going through `UnsafeCell` somewhere in its implementation is unsound by definition (see [Interior Mutability](./interior-mutability.md)).
- **`Cell<T>` / `RefCell<T>`**: alike in ultimately being built on the same aliasing-escape mechanism (`UnsafeCell`); differs because they wrap it in a fully safe, checked API (panicking or type-preventing misuse) — prefer them over hand-rolled raw-pointer aliasing whenever you don't specifically need custom unchecked performance.
