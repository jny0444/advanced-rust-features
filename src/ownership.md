# Ownership Deep Dive

Ownership is the single mechanism that lets Rust guarantee memory safety without a garbage collector and without a manual free-everywhere discipline. Everything else in the language — borrowing, lifetimes, `Drop`, `Send`/`Sync` — is built as a layer on top of this one idea. This chapter goes past the "one owner at a time" slogan into the actual rules the compiler enforces, how moves are implemented, and where people get burned.

> **Recall from the Book:** Chapter 4 already taught you that each value has one owner, that assignment and by-value arguments *move*, and that going out of scope drops the value. Keep that mental model — this chapter explains what a move actually does to the bytes, what `Copy` really means under the hood, and the sharp edges (`MaybeUninit`, niches, partial moves) the Book only sketches.

## The ownership model

### What is it?

Ownership is a compile-time discipline where every value has exactly one binding that is responsible for it at any given moment. When that binding goes out of scope, Rust deterministically runs cleanup code for the value (its `Drop` implementation, if any) with no runtime tracking involved. There is no reference count, no GC pass — the compiler statically proves when a value's lifetime ends and inserts the drop call there.

The problem this solves: in C, use-after-free and double-free come from two pointers thinking they both own the same allocation. In Rust, the type system makes that ambiguity a compile error. You reach for "who owns this" thinking any time you pass a value into a function, store it in a struct, or push it into a collection.

### How it works?

Three rules govern ownership:

1. Each value has exactly one owner (one variable binding, one struct field, one `Vec` slot, etc.) at a time.
2. When the owner goes out of scope, the value is dropped.
3. Ownership can be **transferred** ("moved") — after a move, the old binding is no longer valid.

```rust
fn main() {
    let s1 = String::from("hello");
    let s2 = s1; // ownership moves from s1 to s2

    // println!("{s1}"); // compile error: value borrowed after move
    println!("{s2}");
}
```

- `String` owns a heap allocation (pointer, length, capacity). Assignment does a shallow copy of that struct — pointer, len, cap — but semantically transfers *ownership* of the heap data.
- After the move, `s1` is statically dead. The compiler tracks this per-binding, not per-memory-address; it's a purely type-system-level fact, not a runtime flag.
- This is why Rust doesn't need a double-free check at runtime: it's impossible to reach code where both `s1` and `s2` are dropped, because `s1` is unusable after the move.

Ownership transfer happens implicitly at four points: assignment (`let b = a`), passing by value into a function, returning by value out of a function, and moving into a struct/enum/collection literal.

```rust
struct Wrapper {
    data: String,
}

fn takes_ownership(s: String) -> usize {
    s.len() // s is dropped at the end of this function
}

fn main() {
    let s = String::from("owned");
    let len = takes_ownership(s); // s moved into the function
    // s is unusable here
    println!("{len}");

    let w = Wrapper { data: String::from("in a struct") };
    // w.data moved into the struct field
    println!("{}", w.data);
}
```

- Function parameters taken by value are moves: the caller loses access unless the type is `Copy`.
- A struct literal moves each field's value in; the struct as a whole becomes the new owner of those fields.
- Because of this, "ownership" is really a property of *places*, not of the runtime value itself. A *place* is compiler jargon for any addressable memory location — a variable, a struct field, an array slot — and it's the unit the compiler actually tracks when it decides whether something has been moved out of.

### Move semantics vs. `Copy`

Types that implement `Copy` (all primitive numeric types, `bool`, `char`, and tuples/arrays of `Copy` types) don't move — they're bitwise-duplicated instead, and the original binding stays valid.

```rust
fn main() {
    let x = 5; // i32 is Copy
    let y = x;
    println!("{x} {y}"); // both valid — no move happened
}
```

- `Copy` is only legal for types where a bitwise duplicate is a complete, valid, independent value — no heap pointers, no `Drop` impl.
- `Copy` is a compiler-recognized marker trait: implementing it changes assignment semantics from move to copy for that type, everywhere.
- A type can only be `Copy` if all its fields are also `Copy` — the compiler enforces this at the `derive(Copy)` site.

A common footgun: adding a single `String` or `Vec` field to a struct that used to be `Copy` silently breaks every call site that relied on implicit duplication, turning them into moves. This is a compile error, not a silent bug, but it can be a surprising one in a large diff.

### Partial moves

You can move out of part of a struct while leaving the rest usable, as long as you don't need the whole struct afterward.

```rust
struct Pair {
    name: String,
    id: u32,
}

fn main() {
    let p = Pair { name: String::from("alice"), id: 7 };
    let name = p.name; // partial move of `name` field
    println!("{}", p.id); // fine — id wasn't moved, and it's Copy anyway
    // println!("{:?}", p.name); // error: p.name was moved
    // let p2 = p; // error: p is only partially initialized — can't move the whole struct
}
```

- The compiler tracks moved-out fields individually; `p.id` remains valid because it's a distinct place.
- You cannot move the whole `p` afterward, because part of it is gone — the type stays "alive" for direct field access but not as a complete value.
- This also affects `Drop`: a type with a manual `Drop` impl cannot have partial moves out of it at all, because the compiler must guarantee it can call `drop(&mut self)` on a fully-initialized value later. See the RAII chapter for the full rule.

### What are similar stuff to this?

- **Borrowing (`&T` / `&mut T`)**: alike in that both are enforced by the same compiler analysis (the borrow checker); differs because borrowing grants temporary access without transferring responsibility for cleanup; prefer borrowing whenever you don't need to consume or outlive the current scope.
- **`Rc`/`Arc` shared ownership**: alike in that they also answer "who is responsible for freeing this"; differs because they move the "one owner" rule to runtime via reference counting, trading a compile-time guarantee for flexibility (and, for `Rc`, no thread-safety); prefer when a value legitimately needs multiple long-lived owners.
- **Garbage collection (Java, Go, JS)**: alike in that both eventually reclaim memory automatically; differs because GC defers the "who owns this" question to a runtime tracing pass across the whole heap, at the cost of pause times and non-determinism; Rust instead resolves ownership at compile time with zero runtime cost.
- **Manual memory management (C's `malloc`/`free`)**: alike in that both are deterministic and have zero runtime overhead; differs because C gives you no static proof that `free` is called exactly once, which is precisely the class of bug ownership eliminates.

## Move semantics under the hood

### What is it?

A "move" in Rust is not a special CPU instruction — it's a compiler bookkeeping decision. Understanding what actually happens to the bytes (or doesn't) demystifies performance questions like "does moving a huge `Vec` copy all its elements?"

### How it works?

A move is, at the machine-code level in an unoptimized build, typically a `memcpy` of the value's stack representation (its "shallow" bytes — pointers, lengths, inline fields) from the old location to the new one, followed by the compiler forbidding further use of the old location. No heap data is ever touched by the move itself.

```rust
fn main() {
    let v1 = vec![1, 2, 3, 4, 5]; // heap allocation for the elements
    let v2 = v1; // moves the (ptr, len, cap) triple — 24 bytes on a 64-bit target
    println!("{v2:?}");
}
```

- `Vec<T>` is `{ ptr: *mut T, len: usize, cap: usize }` — three words. Moving it copies exactly those three words, regardless of how many elements are in the `Vec`.
- The heap buffer the `ptr` points to is never copied or touched. This is why moving a million-element `Vec` is O(1), not O(n).
- In practice, the compiler often skips the copy altogether — it builds the value directly in its final destination in the first place, instead of building it and then copying it over. So moves are frequently *free* at the machine-code level, not just cheap.

Because the old binding is inaccessible after a move, Rust does not need to null it out or zero it at runtime (unlike, say, `std::move` in C++, which leaves a valid-but-moved-from object that still gets its destructor called). Rust's move leaves no runtime trace — there's nothing to destruct, because the compiler statically knows not to.

```cpp
// C++, for contrast — illustrative, not Rust
std::string s1 = "hello";
std::string s2 = std::move(s1); // s1 is now valid but unspecified
// s1.~string() still runs at scope end in C++
```

- In C++, the moved-from object is still destructed — the type must be left in *some* valid state, which is why `std::string`'s move constructor typically empties it.
- In Rust, there is no moved-from object to destruct at all; the compiler's static tracking makes the "empty but valid" state unnecessary.
- This is a meaningful difference in mental model: Rust moves are destructive to the *binding*, not transformative to the *value*.

### Moves out of collections and indices

You cannot move a value out of a `Vec` by indexing, because the `Vec` needs every slot to stay initialized (it has no concept of "this slot is empty").

```rust
fn main() {
    let v = vec![String::from("a"), String::from("b")];
    // let s = v[0]; // error: cannot move out of indexed content

    let v = vec![String::from("a"), String::from("b")];
    let s = v.into_iter().next().unwrap(); // consumes the Vec, moves elements out one by one
    println!("{s}");
}
```

- `Index` returns `&T`, and you can't move a value out from behind a reference — that would leave a hole the `Vec` doesn't know how to represent.
- `into_iter()` on `Vec<T>` takes ownership of the whole `Vec` and yields owned `T`s, internally using pointer arithmetic over the buffer it now owns exclusively.
- `Vec::remove`, `Vec::swap_remove`, and `mem::take`/`mem::replace` are the idiomatic ways to pull an owned value out of a container while keeping the container valid.

### What are similar stuff to this?

- **`mem::swap` / `mem::replace` / `mem::take`**: alike in that they let you move a value out of a place that must stay initialized; differ because they explicitly plug a replacement value in (`replace`/`take` use `Default::default()` for `take`) so the compiler never sees an uninitialized place; prefer these inside `&mut self` methods when you need to consume `self`'s field and put something back.
- **`Clone`**: alike in that it also produces an owned value you can use independently; differs because it duplicates data (potentially an expensive heap copy) instead of transferring the existing allocation; prefer `Clone` only when you actually need two independent copies to coexist.
- **C++ move semantics (`std::move`)**: alike in the zero-heap-copy intent; differs in requiring a runtime-valid "moved-from" state and an explicit destructor call afterward; Rust's compile-time tracking removes that runtime cost and the associated bug class (use of moved-from state).

## Uninitialized Memory and `MaybeUninit<T>`

> The Book taught you that every binding must be initialized before you read it, full stop — the compiler simply refuses to compile a read of an uninitialized `let`. `MaybeUninit<T>` is the escape hatch from that rule for the rare cases that genuinely need it. Reach for it only when you have a concrete reason; the undefined-behavior warnings below are sharper and less forgiving than the "unsafe" caveats the Book's `unsafe` chapter introduced, because getting this wrong doesn't just risk a bad pointer dereference — it can corrupt values in ways that break the compiler's assumptions everywhere else in the program.

### What is it?

`std::mem::MaybeUninit<T>` is a wrapper type that tells the compiler "this memory has the size and alignment of `T`, but may not currently hold a valid `T`." It exists because ordinary Rust bindings are never allowed to be uninitialized — every `let x: T` must be assigned before use, and the compiler enforces this — but some low-level code (building a `[T; N]` element by element, FFI buffers written into by a C function, performance-critical code avoiding a redundant zero-fill) genuinely needs to work with memory *before* it holds a valid value of its type.

### How it works?

Reading an uninitialized value of most types is undefined behavior in Rust — even just *creating* an invalid bit pattern for certain types (like a `bool` that isn't `0` or `1`, or a reference that's null) is UB the instant it exists as that type, not merely when you use it. `MaybeUninit<T>` sidesteps this by being a type the compiler treats as "possibly garbage," so no UB occurs merely by having one sitting around unassigned.

```rust
use std::mem::MaybeUninit;

fn main() {
    // Safe to create: MaybeUninit<T> makes no claim the bytes are a valid T yet.
    let mut buf: MaybeUninit<[u32; 4]> = MaybeUninit::uninit();

    let ptr = buf.as_mut_ptr() as *mut u32;
    unsafe {
        for i in 0..4 {
            ptr.add(i).write(i as u32 * 10); // write each element manually
        }
        let array = buf.assume_init(); // now sound: every element was written
        println!("{array:?}");
    }
}
```

- `MaybeUninit::uninit()` allocates space (here, on the stack, sized/aligned exactly like `[u32; 4]`) without running any initialization — no zeroing, no UB, because the type explicitly represents "maybe garbage."
- `buf.as_mut_ptr()` gives a raw pointer into that space; writing through it with `.write()` (which does *not* drop any previous value at that location, unlike a normal assignment) is how you populate the bytes without ever materializing an invalid `T` as a typed value.
- `assume_init()` is the `unsafe` promise: "I have personally guaranteed every byte the type `T` cares about has now been properly initialized." Calling it before writing all four elements is instant UB — the compiler cannot check this for you; it's entirely on the caller to get right.

The standard library uses exactly this pattern internally for things like `Vec::with_capacity` (the spare capacity beyond `len` is conceptually `MaybeUninit<T>` — `Vec::spare_capacity_mut()` even returns `&mut [MaybeUninit<T>]` directly) and for array-building APIs:

```rust
use std::mem::MaybeUninit;

fn make_array() -> [u8; 4] {
    let mut arr: [MaybeUninit<u8>; 4] = [MaybeUninit::uninit(); 4];
    for (i, slot) in arr.iter_mut().enumerate() {
        slot.write(i as u8 * 2);
    }
    // MaybeUninit::array_assume_init-style transmute — simplified here via
    // the stable, safe `array::from_fn` is usually preferable in real code:
    unsafe { std::mem::transmute::<_, [u8; 4]>(arr) }
}
```

- Building an array element-by-element without `MaybeUninit` would force you to pick a placeholder initial value for every slot (e.g., `[0u8; 4]`) even though you're about to overwrite it — often fine for cheap `Copy` types, but wasteful or outright wrong for types where a "placeholder" value doesn't exist or isn't cheap to construct and immediately drop.
- In modern code, prefer safe alternatives where they exist — `std::array::from_fn(|i| ...)` builds a fully-initialized array from a closure with no unsafe code at all, and `Vec::from_iter`/`collect` do the equivalent for heap-allocated buffers; reach for `MaybeUninit` directly only when those don't fit (custom allocators, FFI-filled buffers, or genuinely perf-critical code where the safe combinators don't optimize away the redundant work).
- A `MaybeUninit<T>` value's `Drop` glue is deliberately a no-op — dropping a `MaybeUninit<T>` never drops the `T` it might contain, since the compiler has no idea whether one is actually there; if you've written a valid `T` into it and then abandon the `MaybeUninit` without calling `assume_init` (or otherwise extracting the value), that `T` silently leaks rather than being dropped — safe, but often not what you wanted.

### What are similar stuff to this?

- **`Option<T>`**: superficially similar ("might not have a value"), but `Option::None` is itself a fully valid, typed value with defined behavior — checking is a runtime `match`; `MaybeUninit<T>` has no runtime tag at all and checking "is it initialized" is a fact *you* must track externally, not something the type records.
- **`std::mem::zeroed()`**: a much more dangerous older cousin — it produces a value of type `T` where every byte is zero, but for types where an all-zero bit pattern isn't valid (references, `bool`, enums with no explicit zero discriminant), this is instant UB the moment the zeroed value is treated as `T`; `MaybeUninit` is strictly safer because it never claims to be a valid `T` until you explicitly say so via `assume_init`.
- **C's uninitialized locals**: conceptually the default state of *every* local variable in C, with no type-level marker distinguishing "definitely initialized" from "who knows" — Rust inverts this default (every ordinary binding must be initialized) and requires you to opt in explicitly via `MaybeUninit` when you genuinely need the C-like escape hatch.

## Niche Optimization and Move Representation

### What is it?
A **discriminant** is the hidden tag Rust uses internally to know which enum variant is active — for `Option`, the hidden bit(s) recording "is this `Some` or `None`." "Niche optimization" is the compiler's technique of packing that discriminant (like `Option`'s "is it `Some` or `None`") into otherwise-unused bit patterns of a type, rather than adding a separate tag byte/word. This belongs in the ownership chapter because it's a direct consequence of move semantics: a move only ever copies a value's bytes verbatim, so any layout trick like this has to survive being moved unchanged — the compiler can only fold a discriminant into spare bits if doing so doesn't break that guarantee. It also explains surprising size facts like `size_of::<Option<&T>>() == size_of::<&T>()`.

### How it works?

A reference (`&T`) can never be null in valid Rust — that's a language-level invariant, not just a convention. This leaves the all-zero bit pattern of a reference completely unused by any valid `&T` value, and the compiler exploits that "niche" (the gap in the value space) to represent `Option<&T>`'s `None` case for free, with no extra byte:

```rust
fn main() {
    use std::mem::size_of;
    assert_eq!(size_of::<&u32>(), size_of::<Option<&u32>>());
    assert_eq!(size_of::<Box<u32>>(), size_of::<Option<Box<u32>>>());
    // But a type with no spare niche needs an explicit extra tag:
    assert!(size_of::<Option<u32>>() > size_of::<u32>());
}
```

- `&u32` and `Box<u32>` are both non-null pointers by language guarantee, so `Option`'s `None` variant is represented as the all-zero pattern — no separate discriminant is stored, and `Option<&u32>` is exactly as large as `&u32` alone.
- `u32` has no unused bit patterns at all (every 32-bit value is a valid `u32`), so `Option<u32>` genuinely needs extra space for a discriminant — the compiler pads it (in practice to 8 bytes on most targets, for alignment) rather than 4.
- This isn't specific to `Option` — any enum where one variant has no data and another variant's type has an unused bit pattern is a candidate for niche-filling; nested `Option<Option<&T>>`-style chains can sometimes still collapse into pointer-sized representations because the compiler keeps looking for spare niches recursively, though this isn't a guarantee you should rely on being stable across compiler versions for anything but documented cases.
- None of this changes *ownership* semantics — moving an `Option<Box<T>>` is still "move the pointer-sized representation, don't touch the heap"; niche optimization is purely a memory-layout detail, invisible to the borrow checker and to move semantics, but a nice illustration of how aggressively the compiler exploits Rust's aliasing/nullability invariants once they're established by the type system.

### What are similar stuff to this?

- **Tagged unions in C**: the manual, unoptimized equivalent — a C programmer would typically add an explicit `enum tag` field alongside a `union`, always paying for the tag's storage; Rust's niche optimization gets the same safety (a checked, exhaustive discriminant) without the storage cost, whenever a niche happens to be available.
- **`NonNull<T>` / `NonZeroU32` and friends**: the standard library's explicit, opt-in versions of "this type has a documented forbidden bit pattern," which is exactly the property niche optimization exploits automatically for references and `Box`; reach for these wrapper types yourself when you want the same free-`Option`-niche benefit for your own raw-pointer or integer-based types.
- **`repr(transparent)`**: related in spirit (both are about the compiler reasoning precisely about a type's actual bit-level representation) but solves a different problem — guaranteeing a wrapper type has *identical* layout to its single field, most often for FFI, rather than exploiting unused bit patterns for a different type's discriminant.

## Clone vs. Copy vs. Move: A Decision Matrix

### What is it?
Every place you hand a value from one binding to another in Rust resolves to exactly one of three mechanisms — an implicit move, an implicit bitwise copy (only for `Copy` types), or an explicit `.clone()` call — and picking the right one (or the right trait to derive) is a design decision with real performance and API-ergonomics consequences, not just a syntax choice.

### How it works?

The three mechanisms, side by side:

| | **Move** | **Copy** | **Clone** |
|---|---|---|---|
| Trigger | default for non-`Copy` types | default for `Copy` types | explicit `.clone()` call |
| Original binding after | invalid | still valid | still valid |
| Cost | memcpy of the value's stack representation only | memcpy of the value's stack representation only | whatever the type's `Clone` impl does — often a deep/heap copy |
| Requires impl? | always available | opt-in `derive`/`impl`, only for bitwise-safe types | opt-in `derive`/`impl`, any type can provide one |
| Can coexist with `Drop`? | yes | no (compiler forbids `Copy` + `Drop` together) | yes |

```rust
#[derive(Clone)] // deep copy available, but not implicit
struct Document {
    title: String,
    body: String,
}

#[derive(Clone, Copy)] // both: bitwise-safe, so implicit duplication is fine too
struct Point {
    x: f64,
    y: f64,
}

fn main() {
    let doc1 = Document { title: "A".into(), body: "...".into() };
    let doc2 = doc1.clone(); // explicit, heap-allocating deep copy
    println!("{} {}", doc1.title, doc2.title); // both usable

    let p1 = Point { x: 1.0, y: 2.0 };
    let p2 = p1; // implicit copy, no .clone() needed
    println!("{} {}", p1.x, p2.x); // both usable, no heap involved at all
}
```

- `Document` can't be `Copy` because `String` owns heap data and has no meaningful "bitwise duplicate" that wouldn't create two owners of the same buffer — it can still be `Clone` because cloning is explicit and allowed to do real work (allocate a new buffer, copy the bytes).
- `Point` being `Copy` means assignment *never* moves it — `p1` stays valid after `let p2 = p1` — and deriving `Copy` requires every field to also be `Copy`; the compiler rejects the derive otherwise.
- Choosing `Clone` without `Copy` for a type that *could* technically be bitwise-duplicated (no heap fields, no `Drop`) is a legitimate API design choice too — it forces call sites to write `.clone()` explicitly, making a potentially-non-trivial-later copy visible in the source rather than implicit, which some API designers prefer even for cheap types if they expect the type to grow more expensive fields over time.

A practical decision matrix for choosing what to derive on your own types:

1. **All fields are small, `Copy`, and have no `Drop` impl, and you want implicit, silent duplication everywhere** → derive `Copy` (and `Clone` alongside it — every `Copy` type must also implement `Clone`, a trait that `Copy` itself requires, covered fully in the Traits chapter).
2. **The type owns a heap allocation, a file handle, a lock, or anything with real acquire/release semantics** → derive or hand-write `Clone` only if duplication is a sensible operation at all (cloning a `Mutex` doesn't make sense; cloning a `Vec` does) — never `Copy`.
3. **The type represents a unique resource that must never be duplicated** (a `Drop` guard, a unique ID generator's handle) → implement neither; force every use site to move it, making "who currently holds this" traceable through the type system.
4. **You need many independent owners of the *same* underlying data**, not independent copies → neither `Copy` nor `Clone`-as-deep-copy is right; reach for `Rc`/`Arc` instead, whose `.clone()` is a cheap refcount bump, not a data duplication (see the smart pointers chapter).

### What are similar stuff to this?

- **`Rc<T>`/`Arc<T>`'s `.clone()`**: syntactically identical to `Clone::clone` (and indeed implemented via that same trait), but semantically it duplicates a *handle* to shared data, not the data itself — a frequent point of confusion for newcomers reading `Rc::clone(&x)` and assuming it's an expensive deep copy when it's actually a cheap atomic/non-atomic refcount increment.
- **`Cow<'a, T>`**: a type explicitly designed to defer the clone-vs-borrow decision to runtime — see the dedicated Cow chapter — letting code borrow by default and only pay a `Clone` cost on the specific code path that needs to mutate, which is a more nuanced middle ground than the static move/copy/clone choice covered here.
- **C++ copy constructors vs. move constructors**: the closest analog — C++ requires you to write both explicitly and gives you `std::move` to opt into moving; Rust flips the default (move is free and automatic, copy is opt-in and requires bitwise-safety, clone is always explicit), which eliminates an entire class of C++ bugs around accidentally-expensive implicit copies.
