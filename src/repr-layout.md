# Repr and Memory Layout

Every Rust type has a memory layout — a size, an alignment, and (for compound types) a field arrangement — and by default, Rust reserves the right to choose that layout however it wants, changing it between compiler versions if that helps. `#[repr(...)]` attributes are how you opt out of that freedom and pin down a specific, guaranteed layout, which matters the moment you need to reason about a type's size for performance, share it across an FFI boundary, or rely on specific optimizations like the null pointer optimization. This chapter covers the `repr` family, the niche/optimization system underneath `Option`, and the tools (`size_of`, `align_of`) for inspecting what you actually get.

## `repr(Rust)` (the default)

### What is it?

`repr(Rust)` is the layout every type gets unless you say otherwise — an intentionally *unspecified* layout that gives the compiler maximum freedom to reorder fields, exploit niches, and minimize size. It's not "no repr," it's a real, load-bearing default that most Rust code should simply rely on rather than fight, because it typically produces smaller, more cache-friendly types than a naively C-style layout would.

### How it works?

The compiler is free to reorder struct fields by descending size/alignment to minimize padding, and to pack enum discriminants into unused bit patterns ("niches") of their variant data rather than always allocating a separate tag byte.

```rust
struct Unoptimized {
    a: u8,
    b: u32,
    c: u8,
}

fn inspect() {
    // repr(Rust) may reorder fields internally to reduce padding,
    // even though they're declared u8, u32, u8 in source order.
    println!("{}", std::mem::size_of::<Unoptimized>()); // typically 8, not 12

    // Field order in `repr(Rust)` structs is NOT guaranteed to match
    // declaration order — never assume it when reasoning about layout.
}

enum Shape {
    Circle(f64),
    Square(f64),
    Point,
}

fn enum_size() {
    // No separate discriminant byte is needed beyond padding here —
    // the compiler picks whatever representation is smallest and valid.
    println!("{}", std::mem::size_of::<Shape>());
}
```

- **Worked padding arithmetic for `Unoptimized`:** if the compiler *didn't* reorder anything and laid fields out in declaration order (`a: u8`, `b: u32`, `c: u8`), here's what that would cost: `a` takes 1 byte at offset 0; `b` needs 4-byte alignment, so 3 bytes of padding are inserted before it, placing `b` at offset 4 (using bytes 4-7); `c` takes 1 byte at offset 8; and the whole struct's size must be a multiple of its alignment (4, from `b`), so 3 more bytes of trailing padding are added after `c` — total: 1 + 3 + 4 + 1 + 3 = **12 bytes**. `repr(Rust)`'s actual, reordering-permitted layout instead puts both `u8` fields adjacent (`a` and `c` together, 2 bytes) next to `b`'s 4 bytes, needing only 2 bytes of padding to reach a 4-byte-aligned total — **8 bytes**, the number the code comment reports. Reordering is what saves that other 4 bytes.
- `repr(Rust)` gives **no** cross-compilation-guarantee: the same struct can have a different layout when compiled with a different `rustc` version, or even different optimization settings — never serialize a `repr(Rust)` type's raw bytes and expect to read them back with a different build.
- This is precisely why `#[repr(C)]` exists for FFI (see [FFI](./ffi.md)) — the moment two separately-compiled things need to agree byte-for-byte, `repr(Rust)`'s freedom becomes a liability instead of a benefit.
- The compiler's field reordering is genuinely useful: a struct with fields declared in a "bad" order for padding (like `Unoptimized` above) still gets a compact layout, because you get the *optimizer's* chosen order, not your source order.
- You cannot transmute, `memcpy`, or reinterpret the bytes of a `repr(Rust)` type into another type (even a structurally "identical" one) and expect defined behavior — layout-dependent unsafe code always needs an explicit `repr`.

### What are similar stuff to this?

- **`#[repr(C)]`**: alike in being a concrete layout choice; differs by trading the optimizer's freedom for a fixed, C-compatible, cross-compiler-stable layout — prefer `repr(C)` specifically when the layout needs to be predictable to something outside this exact compilation (FFI, or unsafe code that reinterprets bytes).
- **Struct-of-arrays vs. array-of-structs**: alike in being about memory layout for performance; differs in scope — `repr(Rust)`'s field reordering optimizes a *single* struct's padding, while SoA-vs-AoS is a data-*architecture* decision about how many struct instances are laid out relative to each other; both matter for cache performance but at different levels.
- **C++'s "standard layout" types**: alike in the general idea of "layout matters and can be predictable or not"; differs because C++ opts *into* predictability only under specific conditions (POD-like rules), whereas Rust's default is explicitly the opposite (`repr(Rust)` is the unpredictable one, and you opt into predictability with an attribute) — a flipped default philosophy worth remembering when moving between the languages.

## `#[repr(C)]`

### What is it?

`#[repr(C)]` fixes a struct's or enum's layout to exactly what a C compiler would produce: fields laid out in declaration order, with C's standard alignment/padding rules, and no reordering. It's the primary tool for making a Rust type's memory layout predictable and stable enough to share with C, other languages, or even a different Rust compilation unit relying on raw byte compatibility.

### How it works?

Field order in source becomes field order in memory, exactly, with padding inserted between fields only as needed to satisfy each field's alignment.

```rust
#[repr(C)]
struct CCompatible {
    a: u8,
    b: u32,
    c: u8,
}

fn inspect() {
    // repr(C) never reorders: layout follows declaration order.
    // On most platforms: a (1 byte) + 3 bytes padding + b (4 bytes)
    // + c (1 byte) + 3 bytes trailing padding = 12 bytes.
    println!("{}", std::mem::size_of::<CCompatible>()); // 12, not 8
}

#[repr(C)]
enum Status {
    Ok = 0,
    Warning = 1,
    Error = 2,
}
```

- Notice `CCompatible` is *larger* than the `repr(Rust)` `Unoptimized` example from before, despite identical fields — this is the direct cost of giving up the optimizer's reordering freedom in exchange for predictable layout. Reordering fields yourself (largest-alignment-first) can recover the smaller size while staying `repr(C)`.
- `#[repr(C)]` on a C-like enum (unit variants only) guarantees a fixed-width integer discriminant matching C's `enum` (platform's `int` size by default, though you can pin it further, e.g. `#[repr(C, u8)]`).
- `#[repr(C)]` on data-carrying enums (with payloads) doesn't correspond to any single C construct — the compiler still gives you a defined, documented layout (essentially a tagged union) but it won't match a hand-written C `union`-based tagged struct unless you replicate that structure explicitly.
- You can combine `repr(C)` with alignment control: `#[repr(C, align(16))]` fixes both the C-style field layout *and* bumps the minimum alignment, useful for SIMD-adjacent or hardware-mandated alignment requirements.

### What are similar stuff to this?

- **`#[repr(Rust)]` (default)**: covered above — the trade-off is optimizer freedom (smaller, unstable layout) vs. `repr(C)`'s stability (potentially larger, but predictable) layout.
- **`extern "C"` functions**: alike in being part of the same FFI story; differs because `extern "C"` fixes *calling convention* while `#[repr(C)]` fixes *data layout* — you virtually always need both together the moment a `#[repr(C)] struct` is passed by value across an `extern "C" fn` boundary.
- **`#[repr(packed)]`**: alike in being another layout-control attribute; differs by removing *all* padding (even padding `repr(C)` would insert for alignment), producing the smallest possible size at the cost of potentially unaligned field access — reach for it only when binding an actually-packed C struct, since misusing it introduces real UB risk on architectures that fault on unaligned access.

## `#[repr(transparent)]`

### What is it?

`#[repr(transparent)]` guarantees that a struct has *exactly* the same layout, size, alignment, and ABI as its single non-zero-sized field — the wrapper is, for all layout purposes, invisible. It exists for the extremely common newtype pattern (`struct Meters(f64)`, `struct UserId(u64)`) where you want the type-safety benefits of a distinct type but need the compiler to guarantee it's indistinguishable in memory/ABI from the inner type, typically so it can cross an FFI boundary as if it *were* the inner type.

### How it works?

The struct must have exactly one field with non-zero size (any other fields must be zero-sized, like `PhantomData<T>`), and the attribute guarantees the whole type's representation is identical to that field's.

```rust
#[repr(transparent)]
struct Meters(f64);

#[no_mangle]
pub extern "C" fn distance_in_feet(m: Meters) -> f64 {
    m.0 * 3.28084
}

// A C caller can declare and call this as if Meters didn't exist at all:
//   double distance_in_feet(double m);

use std::marker::PhantomData;

#[repr(transparent)]
struct TypedId<T> {
    id: u64,
    _marker: PhantomData<T>, // zero-sized: doesn't affect layout
}
```

- `distance_in_feet`'s C-facing signature is genuinely `double distance_in_feet(double m)` — `#[repr(transparent)]` is what makes it *legal* and *sound* to pass a Rust newtype directly across FFI as if it were the bare `f64`, with the ABI guaranteed identical.
- `PhantomData<T>` is the standard technique for adding a compile-time-only type parameter to a `repr(transparent)` wrapper (e.g., distinguishing `TypedId<User>` from `TypedId<Order>`) without affecting the runtime representation at all — see [PhantomData and Variance](./phantomdata-variance.md) for the general technique.
- Without `#[repr(transparent)]`, `Meters` would still almost certainly *happen* to have the same layout as `f64` under `repr(Rust)`'s optimizer (single-field structs are a trivial case), but that's an unguaranteed coincidence — `repr(transparent)` makes it a hard promise the compiler enforces (it's actually a compile error to apply it to a struct with two non-zero-sized fields).
- `repr(transparent)` also propagates niche optimizations: `Option<Meters>` gets exactly the same optimized representation `Option<f64>` would (in this case, no niche exists for `f64` so both are larger, but the *rule* — inherit `f64`'s niche behavior exactly — is what matters conceptually and does bite for pointer-like inner types).

### What are similar stuff to this?

- **The newtype pattern (safe Rust, no repr needed)**: alike in the surface idea (wrap a type for type-safety); differs because plain newtypes (`struct UserId(u64);` with no `#[repr]`) get all the *type-system* benefits (can't accidentally mix up a `UserId` and a raw `u64`) without any layout guarantee — add `#[repr(transparent)]` specifically when you additionally need the ABI/layout promise, e.g. for FFI (see [API design](./api-design.md) for the newtype pattern in general).
- **`#[repr(C)]`**: alike in being a layout-fixing attribute; differs in scope — `repr(C)` is for multi-field structs matching C struct layout rules, `repr(transparent)` is specifically for single-field wrappers that should be *indistinguishable* from their inner type, a strictly stronger and narrower guarantee.
- **Zero-cost wrapper types generally (`Wrapping<T>`, `Reverse<T>`)**: alike in "wraps a value, changes behavior/meaning, not representation"; differs in *why* they wrap (`Wrapping<T>` changes arithmetic semantics, `Reverse<T>` flips `Ord`) rather than for FFI/layout reasons specifically — but many of them are, not coincidentally, also `#[repr(transparent)]` under the hood.

## `#[repr(packed)]`

### What is it?

`#[repr(packed)]` removes all inter-field padding, packing fields as tightly as possible regardless of their natural alignment requirements — even if that means a field ends up at a memory address its type wouldn't normally allow. It exists for the narrow case of binding to an actually bit-packed C struct (declared with `__attribute__((packed))` or `#pragma pack`), or for squeezing the absolute smallest possible size out of a type when you're willing to pay the cost in access speed (and correctness risk) that unaligned access brings.

### How it works?

Fields are placed back-to-back with zero padding, which means references to those fields may not satisfy the field type's normal alignment — and forming a normal `&`/`&mut` reference to a misaligned field is itself UB.

Grounding "why alignment matters" in hardware: many CPU architectures either fault outright or silently pay a real performance penalty when an instruction accesses a multi-byte value (like a 4-byte `u32`) at an address that isn't a multiple of that value's size. x86 tends to tolerate unaligned loads/stores in hardware (at a speed cost, and sometimes losing atomicity guarantees), but ARM and other architectures have historically raised a hardware fault (`SIGBUS` on Unix-like systems) on genuinely unaligned access to ordinary load/store instructions. `repr(Rust)` and `repr(C)` both guarantee every field starts at an address satisfying its natural alignment specifically to make this a non-issue on every target; `repr(packed)` deliberately gives that up, which is why the workarounds below (`read_unaligned`, avoiding a direct `&`) exist — they compile to instruction sequences the hardware actually supports for misaligned data, instead of a plain load/store that assumes alignment holds.

```rust
#[repr(packed)]
struct Packed {
    a: u8,
    b: u32, // normally 4-byte aligned; here it may start at offset 1
}

fn packed_demo() {
    let p = Packed { a: 1, b: 0xdeadbeef };

    // Forming a reference directly to `b` would be UB here (misaligned).
    // let bad_ref: &u32 = &p.b; // DO NOT DO THIS on a packed field

    // Correct: read the field by value (a copy avoids the alignment issue)
    // or use `addr_of!` to get a raw pointer without ever forming a reference.
    let b_value = p.b; // safe: this is a copy, not a reference
    println!("{b_value:#x}");

    let b_ptr = std::ptr::addr_of!(p.b); // no intermediate reference formed
    unsafe {
        let val = b_ptr.read_unaligned(); // correctly handles misalignment
        println!("{val:#x}");
    }
}
```

- The `size_of::<Packed>()` here would be `5` (1 + 4, zero padding) instead of the `8` a normal `#[repr(C)]` version would need — the entire point of `packed` is trading this space savings for alignment risk.
- `std::ptr::addr_of!(p.b)` is the correct, safety-conscious way to get at a packed field's address without ever materializing a `&u32` reference that the compiler might assume is properly aligned (and could miscompile accordingly) — this pattern is specifically why `addr_of!`/`addr_of_mut!` exist as a distinct feature from `&`/`&mut`.
- `ptr.read_unaligned()` / `ptr.write_unaligned()` are the paired raw-pointer operations that correctly handle a potentially-misaligned address, unlike a plain `*ptr` dereference which assumes proper alignment.
- Modern Rust (2021+) actually emits a hard compile error, not just a warning, for taking a direct reference to a misaligned packed field in obvious cases — but subtler cases (behind generic code, or hidden through method calls) can still slip through, so treat every `packed` struct's field access with the same care as raw-pointer code.

### What are similar stuff to this?

- **`#[repr(C)]`**: alike in being layout-related; differs because `repr(C)` still respects each field's natural alignment (just fixes ordering), while `packed` discards alignment altogether — use `packed` only when you specifically know the foreign layout you're matching has no padding.
- **Bitfields (C's `: n` bitfield syntax)**: alike in the general goal (pack data tightly); differs because Rust has no native bitfield syntax at all — `packed` only removes *padding between fields*, not sub-byte packing; for true bitfields you need a crate (`bitflags`, `modular-bitfield`) or manual bit-shifting, since `repr(packed)` alone doesn't replicate C's `:n` bitfield feature.
- **Network protocol / binary-format parsing (`byteorder`, `zerocopy`)**: alike in caring deeply about exact byte layout; differs because those crates typically favor *not* using `#[repr(packed)]` at all, instead reading fields byte-by-byte via explicit `from_be_bytes`/`from_le_bytes` calls — often the safer choice, since it sidesteps alignment UB entirely rather than managing it carefully.

## Niches and the null pointer optimization

### What is it?

A niche is an unused bit pattern within a type's representation — a value the type could theoretically hold but never legitimately does (e.g., `0` for `NonNull<T>`, or any value above `100` for an enum you've told the compiler is 0-100). The compiler exploits niches to store an enum discriminant "for free," inside the payload's own unused bit patterns, instead of allocating a separate tag — the null pointer optimization (NPO) is the most famous instance: `Option<&T>` and `Option<Box<T>>` are guaranteed the same size as `&T`/`Box<T>` because `None` is represented as the all-zero (null) bit pattern that a valid reference could never hold.

### How it works?

Any type with at least one niche can have `Option<T>` (or any similarly-shaped two-variant enum) collapse to the same size as `T` itself, using the niche to encode the "extra" variant. To see why that's worth calling out, first consider the naive baseline *without* niches — a hand-rolled C-style tagged union with an explicit discriminant byte, the way you'd have to write it in a language with no niche-packing at all:

```rust
// Naive baseline: an explicit tag field, no niche exploited.
struct NaiveOptionalPointer {
    is_some: bool,           // 1 byte (plus padding) just to say "present or not"
    ptr: *const u8,          // 8 bytes on a 64-bit target
}
// This naive version costs 16 bytes (1 byte tag, 7 bytes padding to
// satisfy the pointer's 8-byte alignment, then the 8-byte pointer) —
// double the size of the bare pointer it's wrapping.
```

Compare that to what the compiler actually gives you for `Option<&T>` below, by reusing the pointer's own "impossible" value (null) as the tag instead of adding a separate byte:

```rust
use std::mem::size_of;

fn niche_demo() {
    // &T can never be null, so Option<&i32> reuses the null bit
    // pattern for None — no size increase over a bare reference.
    assert_eq!(size_of::<&i32>(), size_of::<Option<&i32>>());

    // Same guarantee for Box, NonNull, and function pointers.
    assert_eq!(size_of::<Box<i32>>(), size_of::<Option<Box<i32>>>());
    assert_eq!(
        size_of::<std::ptr::NonNull<i32>>(),
        size_of::<Option<std::ptr::NonNull<i32>>>()
    );

    // bool only uses 2 of its 256 possible bit patterns (0 and 1) as
    // a byte — Option<bool> can exploit the other 254 as niches,
    // still fitting in a single byte.
    assert_eq!(size_of::<Option<bool>>(), 1);

    // By contrast, a plain integer has NO niche — every bit pattern
    // is a valid value — so Option<i32> needs an extra discriminant
    // and is larger than i32 alone.
    assert!(size_of::<Option<i32>>() > size_of::<i32>());
}
```

- This is not an incidental implementation detail you should merely be aware of — it's a documented guarantee for reference types, `Box`, and `NonNull`, and it's why "just wrap it in `Option`" is essentially free for pointer-like types in Rust, unlike in C where a nullable pointer and an `Option`-like tagged union would cost extra space.
- The niche-filling optimization generalizes beyond `Option`: any enum where one variant has a strictly smaller value-space than its backing representation allows can have *other* variants packed into the leftover bit patterns — the compiler does this automatically, you don't opt in or configure it.
- `NonZeroU32`, `NonNull<T>`, and custom enums with restricted-range fields are all designed specifically to *create* a niche for the compiler to exploit — this is a deliberate API design technique, not just a fact about `Option`.
- Relying on niche layout for anything beyond `size_of` guarantees explicitly documented in the standard library (like the NPO) is unwise — the general layout algorithm (which niches get used, how) is an implementation detail of `repr(Rust)`, not part of the language guarantee, outside these specifically documented cases.

### What are similar stuff to this?

- **Tagged unions in C**: alike in the underlying concept (discriminated data); differs because C's manual tagged unions always pay for an explicit tag field, with no automatic niche-packing — Rust's enum representation is strictly more space-efficient for the same logical data whenever a niche is available.
- **`NonZeroU8`/`NonZeroU32`/etc.**: alike in being the standard library's own niche-creating types; differs from `NonNull` only in domain (integers instead of pointers) — both exist specifically to hand the compiler a niche so wrapping them in `Option` is free.
- **Bit-packing/manual tagging schemes**: alike in the goal (squeeze more information into fewer bits); differs because niche optimization is automatic and compiler-verified, whereas manual bit-packing (e.g., stashing a tag in a pointer's low bits, assuming alignment guarantees no one uses them) is an unsafe, hand-rolled technique you must prove correct yourself — prefer letting the compiler's niche system do this whenever your type shape already naturally has one.

## `size_of` and `align_of`

### What is it?

`std::mem::size_of::<T>()` and `std::mem::align_of::<T>()` are compile-time-evaluable functions that report a type's size in bytes and its required alignment, respectively — the direct, ground-truth way to inspect what layout decisions (`repr` choice, niches, padding) actually produced, rather than guessing.

### How it works?

Both are `const fn`, callable at compile time or runtime, generic over any `Sized` type (there are `_val` variants — `size_of_val`, `align_of_val` — for working with a specific value, including unsized/dynamically-sized types via a reference).

**A brief DST primer, since this is the first place it really matters:** most types in Rust are `Sized` — the compiler knows their exact byte size at compile time, for every possible value. A **dynamically-sized type (DST)** is one where that's not true: `[T]` (a slice, no fixed length), `str` (a UTF-8 string, no fixed length), and `dyn Trait` (a trait object, could be any concrete implementing type, of any size) are the three you'll encounter constantly. You can never have a bare `[T]` or `dyn Trait` as a local variable or field — only ever behind some pointer type (`&[T]`, `Box<dyn Trait>`, etc.), because that pointer is "fat": it carries the extra metadata (a length, or a vtable pointer) needed to know the size/shape of *this particular* value at runtime, alongside the address. `size_of::<T>()` requires `T: Sized` and simply won't compile for a DST — there's no single fixed answer to give at compile time — which is exactly why `size_of_val`/`align_of_val` exist: given an actual reference to a live value, they can read the fat pointer's runtime metadata and answer "how big is *this instance*" even though "how big is `[i32]` in general" is a meaningless question.

```rust
use std::mem::{size_of, size_of_val, align_of, align_of_val};

struct Aligned16 {
    _data: [u8; 3],
}

#[repr(align(16))]
struct ForcedAlign16 {
    _data: [u8; 3],
}

fn inspect_layout() {
    println!("{}", size_of::<Aligned16>());       // 3
    println!("{}", align_of::<Aligned16>());      // 1

    println!("{}", size_of::<ForcedAlign16>());   // 16 (padded up to alignment)
    println!("{}", align_of::<ForcedAlign16>());  // 16

    let boxed_slice: Box<[i32]> = vec![1, 2, 3].into_boxed_slice();
    // size_of_val works on the *pointee*, including unsized types
    // like [i32], where size_of::<[i32]>() wouldn't even compile.
    println!("{}", size_of_val(&*boxed_slice)); // 12 (3 * 4 bytes)
    println!("{}", align_of_val(&*boxed_slice)); // 4
}
```

- A type's overall size is always a multiple of its alignment — this is a hard invariant the compiler enforces, which is why `ForcedAlign16` above pads up to 16 bytes even though it only has 3 bytes of actual data: an array of these structs must have every element start at a 16-byte boundary.
- `#[repr(align(N))]` forces a *minimum* alignment (must be a power of two, and at least as large as the type's natural alignment) — commonly used for SIMD types, cache-line-aligned structures (avoiding false sharing across CPU cores), or matching a specific hardware/ABI requirement.
- `size_of_val`/`align_of_val` are essential for unsized types (`dyn Trait`, `[T]`, `str`) since `size_of::<T>()` requires `T: Sized` and won't even compile for those — you need an actual value (or reference to one) to ask "how big is *this* dynamically-sized instance."
- These functions are your primary debugging tool any time layout-sensitive unsafe code (custom allocators, FFI structs, niche-dependent optimizations) needs verification — pairing them with `#[test]` assertions that pin down expected sizes is a cheap, effective regression guard against accidental layout changes.

### What are similar stuff to this?

- **(Optional, for later) `std::mem::offset_of!`**: alike in being a layout-inspection tool; differs by reporting a specific *field's* byte offset within a struct rather than the whole type's size/alignment — useful for FFI code that needs to match a C struct's exact field offsets, or manual pointer arithmetic into a struct. Worth knowing exists, not something you need to reach for until you're doing that kind of low-level layout work specifically.
- **(Optional, for later) `static_assertions::assert_eq_size!` (and similar compile-time assertion crates)**: alike in verifying layout expectations; differs by failing at *compile time* rather than requiring a runtime test — prefer these for FFI-adjacent code where you want a layout mismatch to be a build failure, not a test failure discovered later. Treat both of these as tools to come back to once you're actually writing layout-sensitive unsafe/FFI code, not something to chase down right now.
- **`std::any::type_name::<T>()`**: alike in being reflection-adjacent, compile-time-available type information; differs completely in purpose — it gives you a (debug-only, unstable-format) type name string rather than any layout information, useful for logging/debugging, not for reasoning about memory.
- **Miri's layout-checking**: alike in caring about the same underlying facts (size, alignment, validity); differs because Miri checks these *dynamically* during interpretation, catching actual misuse (like unaligned access through a reference) rather than just reporting the numbers the way `size_of`/`align_of` do.
