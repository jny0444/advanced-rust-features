# FFI

Foreign Function Interface (FFI) is how Rust code calls into, and is called from, code written in other languages — overwhelmingly C, and anything else that can speak C's calling convention and ABI. Rust has no runtime of its own to negotiate with, so FFI in Rust means directly agreeing on memory layout, calling convention, and error/panic handling with whatever's on the other side of the boundary. This chapter covers `extern "C"`, `#[repr(C)]`, the toolchain around generating bindings (`bindgen`/`cbindgen`), the specific danger of panics crossing the FFI boundary, and idiomatic patterns for wrapping C libraries via `libc`-style crates.

## `extern "C"` and calling conventions

### What is it?

`extern "C"` is both an ABI specifier on function declarations/definitions and a block syntax for declaring foreign functions — it tells the compiler "use the C calling convention" (argument passing in registers/stack, return value location, name mangling rules) for this function, so that Rust code and C code agree on how to call each other. You reach for it any time Rust needs to call a C library, or any time a C program (or another language with a C-compatible FFI, which is most of them) needs to call into Rust.

### How it works?

There are two directions, and the keyword combination differs slightly for each:

1. **Rust calling C** — declare the foreign function's signature inside an `extern "C" { ... }` block; no body, just the signature the linker will resolve.
2. **C calling Rust** — mark a Rust function `extern "C" fn` (or `pub extern "C" fn`) with `#[no_mangle]` so the linker sees a predictable C-style symbol name instead of Rust's mangled name.

```rust
// Direction 1: Rust calling into C.
extern "C" {
    fn abs(input: i32) -> i32; // libc's abs(), linked in automatically on most platforms
}

fn call_c() {
    let result = unsafe { abs(-5) };
    println!("{result}");
}

// Direction 2: exposing a Rust function to C.
#[no_mangle]
pub extern "C" fn rust_add(a: i32, b: i32) -> i32 {
    a + b
}

// A C caller would declare and call this as:
//   extern int32_t rust_add(int32_t a, int32_t b);
```

- Calling `abs` requires `unsafe` even though the function itself does nothing dangerous — the compiler cannot verify *any* extern function's contract, since it has no visibility into the foreign implementation.
- **Why mangling exists, and why `#[no_mangle]` matters**: normally, `rustc` encodes a function's full module path, generic parameters, and a disambiguating hash into its compiled symbol name (something like `_ZN7my_crate8rust_add17h3f9a2b1c0d4e5f6gE`) — this is *necessary* in ordinary Rust, since it's what lets two functions named `add` in two different modules, or two monomorphized instantiations of the same generic function, coexist as distinct symbols in the same binary without colliding. The linker resolves calls by exact symbol name, so this works fine as long as both sides of a link are Rust and agree on the mangling scheme. C has no such scheme at all — a C compiler emits the function name verbatim (`rust_add`) and expects to find exactly that string at link time. `#[no_mangle]` tells `rustc` to skip its own scheme for this one function and emit the plain, literal name instead, which is the only way a C linker can find it by the name you and the C caller both expect.
- `extern "C"` is the *default* ABI when you write `extern fn` with no string — but writing it explicitly is considered better style since other ABIs (`"system"`, `"stdcall"` on Windows APIs, `"Rust"`) exist and silently defaulting invites confusion.

As of newer Rust editions, unsafe `extern` blocks are themselves required to be wrapped in `unsafe extern` in edition 2024, making explicit the fact that declaring a foreign function's signature is itself an assertion you're making to the compiler:

```rust
// Rust 2024 edition syntax:
unsafe extern "C" {
    fn abs(input: i32) -> i32;
}
```

- This change doesn't alter runtime behavior — it makes the "I am asserting this signature is correct" step textually explicit at the declaration site, consistent with the broader trend of making every unsafe obligation visible (see [Unsafe Rust](./unsafe.md)).
- **Which spelling should you write?** If your crate is on the **2024 edition**, `unsafe extern "C" { ... }` is required — plain `extern "C" { ... }` without the `unsafe` keyword is a hard error on 2024, not just a lint. If you're on an **earlier edition** (2021 or before), plain `extern "C" { ... }` is what you must write, since `unsafe extern` blocks weren't valid syntax yet. In short: match the block's `unsafe`-ness to your crate's edition, and don't copy-paste FFI code between editions without checking whether this needs to change.

### What are similar stuff to this?

- **`extern "system"`**: alike in being another ABI specifier; differs because it maps to whatever convention the platform's system libraries use (`stdcall` on 32-bit Windows, `C` elsewhere) — prefer it specifically when binding Windows API (`kernel32.dll`, etc.) functions for portability across 32/64-bit Windows.
- **WASM's `extern "C"` boundary**: alike in the general shape (declare foreign signatures, mark exports); differs in ABI details and toolchain (`wasm-bindgen` for JS interop instead of `cbindgen`/`bindgen`) — the underlying "no compiler-checked contract across the boundary" problem is identical, just with a different foreign language.
- **`dlopen`/`dlsym` dynamic loading**: alike in ultimately calling foreign code; differs because `extern "C"` blocks are resolved by the *linker* at build/load time for a known symbol, while `dlopen` resolves symbols manually at runtime by string name — used when you don't know which library or symbol you need until runtime (plugin systems).
- **`std::process::Command`**: alike in "running foreign code"; differs entirely in mechanism — spawning a subprocess is a completely separate address space and memory-safe from the parent's perspective, no shared ABI/layout agreement needed, and much safer (if slower) than in-process FFI.

## `#[repr(C)]` at the FFI boundary

### What is it?

`#[repr(C)]` is an attribute that fixes a struct or enum's memory layout to match what a C compiler would produce for an equivalent declaration — field order preserved, standard C alignment/padding rules, no reordering. It exists because Rust's *default* layout (`repr(Rust)`) is deliberately unspecified and can reorder fields for optimization; the moment you need a C compiler and `rustc` to agree byte-for-byte on a type's shape (because you're passing that type across an FFI boundary), you need `#[repr(C)]`. See the [Repr and Memory Layout](./repr-layout.md) chapter for the full layout picture — this section focuses specifically on its FFI role.

### How it works?

Apply `#[repr(C)]` to any struct/enum that crosses the FFI boundary by value or by pointer, matching the equivalent C struct field-for-field.

```rust
#[repr(C)]
pub struct Point {
    pub x: f64,
    pub y: f64,
}

// Matches this C declaration exactly:
// typedef struct {
//     double x;
//     double y;
// } Point;

#[repr(C)]
pub struct Rectangle {
    pub top_left: Point,
    pub width: f64,
    pub height: f64,
}

#[no_mangle]
pub extern "C" fn area(rect: *const Rectangle) -> f64 {
    // SAFETY: caller (C code) must pass a valid, non-null, aligned
    // pointer to a live Rectangle — documented in the header we ship.
    let rect = unsafe { &*rect };
    rect.width * rect.height
}
```

- Without `#[repr(C)]`, `Point` and `Rectangle`'s field layout is entirely up to the compiler and can legally change between compiler versions or even compilation flags — passing such a struct to C would be silently reading garbage/wrong offsets.
- `#[repr(C)]` enums are also layout-fixed (C's `int`-sized tag by default), but Rust's data-carrying enums (`enum Shape { Circle(f64), Square(f64) }`) don't map to any single C construct — for FFI, prefer C-like enums (unit variants only) or manually tagged unions matching C's discriminated-union idiom.
- The safety comment matters here as much as the `#[repr(C)]` attribute: `area` dereferences a raw pointer handed to it by foreign code, which the Rust compiler has zero ability to verify is valid.
- `#[repr(C)]` says nothing about *ownership* — it only fixes layout. You still need a convention (documented, by hand) for who allocates/frees a `Rectangle*`, which is the next section's concern.

### What are similar stuff to this?

- **`#[repr(transparent)]`**: alike in being a layout-control attribute; differs because it guarantees *identical* layout to a single non-zero-sized field (used for newtype wrappers you want to pass across FFI as if they were the inner type directly) rather than "C struct rules" — prefer it for single-field wrapper types like `struct Meters(f64)` you want to hand to C as a bare `double`.
- **`#[repr(packed)]`**: alike in being a layout attribute relevant near FFI; differs by removing padding entirely (rather than matching C's default alignment rules) — only reach for it when binding a C struct that was itself declared `__attribute__((packed))`, since it otherwise creates unaligned-access UB risk.
- **Protocol Buffers / FlatBuffers / Cap'n Proto**: alike in solving "two different programs need to agree on a data shape"; differs because these are serialization formats with their own wire encoding and language-agnostic schema, meant for crossing process/network boundaries, whereas `#[repr(C)]` is specifically for in-process, same-address-space layout agreement — much cheaper (zero serialization cost) but only works when both sides are native code sharing memory.
- **`serde` with a `#[repr(Rust)]` type**: alike in "getting data across a boundary"; differs because `serde` serializes/deserializes into a portable format (JSON, bincode, etc.) rather than sharing raw memory layout — use `serde` when the boundary isn't a shared address space (e.g., across a network), use `#[repr(C)]` when it is.

## `bindgen` / `cbindgen` concepts

### What is it?

`bindgen` and `cbindgen` are code-generation tools that automate the tedious, error-prone half of FFI: writing matching declarations by hand on both sides. `bindgen` reads C/C++ headers and generates Rust `extern` declarations and `#[repr(C)]` structs for you (Rust calling C); `cbindgen` reads your Rust crate's public `#[repr(C)]` types and `extern "C" fn`s and generates a C/C++ header for the *other* direction (C calling Rust). You reach for these the moment hand-maintaining parallel declarations in two languages becomes a source of drift and bugs.

### How it works?

Both tools are typically invoked from a `build.rs` build script, regenerating bindings/headers every build so they can never silently go stale relative to the source of truth.

```rust
// build.rs using the `bindgen` crate to wrap a C library at build time.
fn main() {
    let bindings = bindgen::Builder::default()
        .header("wrapper.h")
        .generate()
        .expect("Unable to generate bindings");

    let out_path = std::path::PathBuf::from(std::env::var("OUT_DIR").unwrap());
    bindings
        .write_to_file(out_path.join("bindings.rs"))
        .expect("Couldn't write bindings!");
}
```

```rust
// In lib.rs, pull in the generated bindings and wrap them safely.
#[allow(non_camel_case_types, non_snake_case, non_upper_case_globals)]
mod ffi {
    include!(concat!(env!("OUT_DIR"), "/bindings.rs"));
}

pub fn safe_wrapper(input: i32) -> i32 {
    unsafe { ffi::some_c_function(input) }
}
```

- The generated bindings are intentionally treated as an internal, private module (`mod ffi`) — idiomatic FFI crates never re-export raw generated bindings as the public API; they wrap each unsafe extern call in a safe, checked Rust function (validating pointers, converting error codes to `Result`, etc.).
- `cbindgen` works in the mirror direction: point it at your crate, and it emits a `.h` file C consumers `#include`, generated from your actual `#[repr(C)]` types and `#[no_mangle] extern "C" fn`s — this guarantees the header can never drift from the Rust source of truth.
- Both tools handle the mechanical, error-prone parts (padding, field order, enum tag width) that are easy to get subtly wrong by hand, especially across platforms with different `long`/pointer widths.
- Neither tool can verify *semantic* correctness (e.g., who owns a returned pointer, whether a function can be called from multiple threads) — that context still has to be documented and enforced by hand in the wrapping layer.

### What are similar stuff to this?

- **`cxx` crate**: alike in generating FFI glue automatically; differs by targeting C++ specifically and generating *bidirectional*, type-checked bindings from a shared interface definition rather than parsing arbitrary headers — prefer `cxx` over raw `bindgen` when binding C++ (especially anything using classes, `std::string`, exceptions) since C++'s ABI is far less stable than C's.
- **`uniffi` / `diplomat`**: alike in "generate FFI bindings from Rust"; differs by targeting *multiple* foreign languages (Kotlin, Swift, Python, etc.) from one Rust definition, aimed at mobile/app developers exposing a Rust core library, rather than raw C interop — pick these when you need bindings for high-level languages, not just C.
- **Hand-written `extern "C"` blocks**: alike in the end result (working FFI declarations); differs because hand-writing scales poorly and drifts silently as the C header changes — acceptable for a handful of stable functions, but `bindgen`/`cbindgen` pay for themselves quickly on any library with a real surface area.

## Panics across the FFI boundary

### What is it?

Unwinding a panic across an `extern "C"` boundary is undefined behavior — C has no concept of Rust's unwinding mechanism, so a panic that tries to propagate through a C stack frame doesn't know how to unwind it, and the result is UB (historically it could corrupt the stack; modern Rust aborts by default specifically to prevent this). This matters because any Rust function exposed to C (`#[no_mangle] pub extern "C" fn`) is implicitly a boundary a panic must never cross.

### How it works?

The standard, mandatory pattern is to catch the panic *inside* Rust, before it would reach the FFI boundary, using `std::panic::catch_unwind`, and translate it into an error code or sentinel value the C caller can check.

```rust
use std::panic;

#[no_mangle]
pub extern "C" fn safe_divide(a: i32, b: i32, out: *mut i32) -> i32 {
    let result = panic::catch_unwind(|| a / b); // panics on b == 0

    match result {
        Ok(value) => {
            unsafe { *out = value; }
            0 // success sentinel
        }
        Err(_) => {
            1 // error sentinel — panic was caught here, never crosses into C
        }
    }
}
```

- `catch_unwind` only catches *unwinding* panics — if the crate (or a dependency) is compiled with `panic = "abort"`, there's nothing to catch, and the whole process terminates; FFI-exposing crates should be explicit about which panic strategy they assume and document it.
- The sentinel-return-code pattern (`0` success, nonzero error) is the idiomatic C-facing translation of Rust's `Result` — C has no `Result`, so the boundary layer has to do this translation explicitly, function by function.
- `catch_unwind` requires the closure to be `UnwindSafe` — types with interior mutability sometimes need `AssertUnwindSafe` wrapping, which is a signal to think carefully about what state might be left inconsistent if a panic *did* occur mid-operation. A tiny example of the pattern:

  ```rust
  use std::panic::{self, AssertUnwindSafe};
  use std::cell::RefCell;

  let counter = RefCell::new(0);
  let result = panic::catch_unwind(AssertUnwindSafe(|| {
      *counter.borrow_mut() += 1; // &RefCell<i32> isn't UnwindSafe by default
      // ... rest of the operation ...
  }));
  let _ = result;
  ```

  `AssertUnwindSafe` doesn't change any runtime behavior — it's purely a promise to the compiler that you've considered what happens if this closure panics partway through and are OK with whatever state `counter` is left in; it compiles either way, the wrapper just silences the `UnwindSafe` check.
- This pattern should wrap *every* `extern "C" fn` you export, as a blanket policy — it's cheap insurance against a library-wide UB category that's easy to forget about deep in one specific function.

### What are similar stuff to this?

- **Rust-to-Rust panics across an FFI-like plugin boundary (dynamic library loaded via `dlopen`)**: alike in the unwinding-across-a-foreign-boundary risk; differs only in that both sides happen to be Rust — but if the two sides were compiled with different Rust versions/panic strategies, the same UB risk applies; never assume "it's Rust on both sides" makes unwinding across a dylib boundary automatically safe.
- **C++ exceptions crossing into C**: alike in being exactly the same category of problem (foreign unwinding mechanism, C has no concept of it); C++ code calling into C typically has the analogous rule ("don't let exceptions escape `extern "C"` functions") — the pattern generalizes across any unwinding language calling into C.
- **`std::process::abort()` on panic (`panic = "abort"` profile)**: alike in being a valid way to prevent unwind-across-FFI UB; differs because it terminates the whole process rather than letting the caller recover via an error code — a legitimate, simpler alternative to `catch_unwind` when "panic anywhere means the whole program is compromised" is an acceptable policy (common in embedded/no_std contexts).

## `libc` patterns

### What is it?

The `libc` crate provides raw, unsafe Rust declarations for the C standard library and platform system APIs (POSIX/Windows), acting as the foundational, un-opinionated layer almost every Rust FFI/systems crate builds on. It exists because writing `extern "C"` blocks for `malloc`, `open`, `read`, `write`, `pthread_*`, and hundreds of other platform functions by hand, correctly, across every supported OS/architecture, is a massive and error-prone undertaking that's better centralized once.

### How it works?

You typically don't call raw `libc` functions directly in application code — you wrap them in a safe abstraction, exactly like the standard library itself does internally for things like `File` and `TcpStream`.

```rust
// Glossary: `c_int` is C's `int` (platform-dependent width, commonly 32
// bits); `size_t` is C's unsigned "size of something in bytes/elements"
// type (width matches the platform's pointer size); `c_void` is C's
// `void` used as an opaque "untyped pointer target" — `*mut c_void` is
// the FFI equivalent of "a pointer to who-knows-what, cast it yourself."
use libc::{c_int, c_void, size_t};

extern "C" {
    // libc's read(2): declared here for illustration; the `libc` crate
    // already provides this signature so you'd normally just `use` it.
    fn read(fd: c_int, buf: *mut c_void, count: size_t) -> isize;
}

fn safe_read(fd: i32, buf: &mut [u8]) -> std::io::Result<usize> {
    let result = unsafe { read(fd, buf.as_mut_ptr() as *mut c_void, buf.len()) };
    if result < 0 {
        Err(std::io::Error::last_os_error())
    } else {
        Ok(result as usize)
    }
}
```

- The wrapper converts C's "negative return means error, check `errno`" convention into idiomatic `Result<usize, io::Error>` — `std::io::Error::last_os_error()` is the standard bridge for reading `errno` into a proper Rust error type.
- `libc`'s types (`c_int`, `c_void`, `size_t`, `c_char`) exist specifically because C's primitive type widths are platform-dependent (`int` isn't always 32 bits, `long` differs between Windows and Unix) — using them instead of guessing `i32`/`usize` directly is what makes cross-platform FFI code actually portable.
- Buffer-passing follows the same `(pointer, length)` convention covered in [raw pointers](./raw-pointers.md) — `buf.as_mut_ptr()` plus `buf.len()` is the idiomatic Rust-side half of a C-style buffer API.
- **Warning — get the length right, in both directions:** passing a `count`/`len` larger than the buffer you actually allocated lets the C side read or write past the end of it, an out-of-bounds access with no Rust-side check to catch it; passing a length *smaller* than the buffer is safe but can silently truncate data. And after the call returns, only trust the *actual* number of bytes the C function reports back (`read`'s return value here) — never assume the whole buffer was filled just because you offered `buf.len()` bytes of capacity.
- Real-world crates almost never expose `libc` types in their public API — they convert at the boundary (as `safe_read` does) so callers of the crate never need to `use libc` themselves or reason about C error conventions.

### What are similar stuff to this?

- **`nix` crate**: alike in wrapping POSIX APIs; differs by providing safe, idiomatic Rust wrappers *on top of* `libc` (much like this chapter's `safe_read` example, but comprehensive and maintained) — prefer `nix` over raw `libc` for application code on Unix-like targets, and drop to `libc` directly only when `nix` doesn't cover a specific call.
- **`windows`/`windows-sys` crates**: alike in being the platform-API foundation layer, just for Windows instead of POSIX; differs in API shape (COM-style, wide strings, HANDLEs) reflecting Windows conventions rather than POSIX ones — the same "raw crate + safe wrapper" pattern applies.
- **`std::os::unix` / `std::os::windows`**: alike in exposing platform-specific functionality; differs because these are the standard library's own *safe*, cross-referenced platform extensions (e.g., `RawFd`, `OsStrExt`) built using `libc` internally — prefer them over raw `libc` calls whenever the functionality you need is already covered by `std`.
- **`errno` crate / `std::io::Error::last_os_error`**: alike in bridging C's `errno` convention into Rust; differs slightly in scope — `last_os_error` is the general-purpose, `std`-provided bridge, while the `errno` crate offers finer-grained access when you need to inspect or set `errno` directly outside an I/O context.
