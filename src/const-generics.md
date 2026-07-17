# Const Generics and `const fn`

Recall from the Book: an array type like `[T; N]` bakes its length `N` into the type itself, at compile time — `[i32; 3]` and `[i32; 5]` are different types, not the same type with a different runtime length the way a `Vec<i32>` would be. Const generics are what let *your own* types and functions be parameterized by that same kind of compile-time value, instead of hard-coding one specific `N`. Combined with `const fn`, which lets ordinary function logic run at compile time, this closes a long-standing gap where array-length-dependent code needed a proc macro or fixed-size boilerplate for every length. This chapter covers const generic parameters, their current limitations, and `const fn`/`const` evaluation.

## Const generic parameters

### What is it?

A const generic parameter (`const N: usize`) is a generic parameter whose "value," not type, is fixed at each use site and known at compile time. It solves the problem of writing code generic over array length (or other compile-time constants) without resorting to a `Vec` (giving up the stack allocation and fixed-size guarantee) or writing separate implementations for every specific length.

### How it works?

```rust
struct Buffer<const N: usize> {
    data: [u8; N],
}

impl<const N: usize> Buffer<N> {
    fn new() -> Self {
        Buffer { data: [0; N] }
    }
    fn len(&self) -> usize {
        N // N is available as a const value inside the impl, no field lookup needed
    }
}

fn main() {
    let small: Buffer<16> = Buffer::new();
    let large: Buffer<4096> = Buffer::new();
    println!("{} {}", small.len(), large.len());
}
```

- `Buffer<16>` and `Buffer<4096>` are distinct monomorphized types, exactly like `Vec<i32>` vs `Vec<String>` are distinct — each gets its own compiled code with `N` baked in as a literal, so `small.len()` compiles down to just returning the constant `16`, no runtime computation.
- `[0; N]` inside `new()` requires `N` to be a `const` value at that point in compilation — this only works because `N` is a const generic parameter, not a runtime `usize`; you could not write this same function with `N: usize` as an ordinary parameter, because array lengths must be compile-time constants.
- Before const generics (stabilized for basic cases in Rust 1.51, 2021), this pattern required either separately hand-written structs per size, macro-generated impls for a fixed list of sizes (this is literally how std implemented array trait impls pre-const-generics, covering `[T; 0]` through `[T; 32]`), or giving up fixed-size arrays for `Vec`.

Const generics can appear in function signatures too, inferred from the argument's type:

```rust
fn sum_array<const N: usize>(arr: [i32; N]) -> i32 {
    arr.iter().sum()
}

fn main() {
    let a = [1, 2, 3];
    let b = [1, 2, 3, 4, 5];
    println!("{}", sum_array(a)); // N inferred as 3
    println!("{}", sum_array(b)); // N inferred as 5
}
```

- `N` doesn't need to be written explicitly at the call site — it's inferred from the length of the array argument, the same way a type parameter would be inferred from an argument's type.
- This gets you one function definition covering every array length, monomorphized separately per length actually used, rather than needing `sum_array_3`, `sum_array_5`, etc., or falling back to a slice (`&[i32]`) and losing the compile-time-known-length guarantee.
- Array trait impls in std (`impl<T, const N: usize> TryFrom<Vec<T>> for [T; N]`, `Default for [T; N]` where `T: Default`, etc.) are all expressed this way now — one generic impl instead of 33 hand-written ones.

### Current limitations

Const generics as stabilized only support simple scalar types directly as parameters (`usize`, other integers, `bool`, `char`) — not arbitrary structural constants — and const generic *expressions* (using `N` in arithmetic within a type position) are still limited outside of nightly-only extensions.

```rust
struct Matrix<const ROWS: usize, const COLS: usize> {
    data: [[f64; COLS]; ROWS],
}

// Motivating case where this limitation actually bites: concatenating two
// fixed-size arrays into one, sized exactly N + M, with no Vec involved.
//
// fn concat<const N: usize, const M: usize>(a: [i32; N], b: [i32; M]) -> [i32; N + M] { ... }
//
// as of stable Rust, arbitrary const expressions like `N + M` in a type position
// require the `generic_const_exprs` nightly feature — this does NOT work on stable
// without restructuring (e.g., taking N + M as its own separate const parameter,
// or falling back to a Vec/slice and giving up the compile-time-known length).
```

- `Matrix<ROWS, COLS>` with two const generic parameters works fine on stable — multiple const generic parameters are supported, and nested array types built from them compile normally.
- Using an *expression* involving a const generic parameter as part of another type's size (`[i32; N + M]`, or `[i32; N * 2]`) requires the `generic_const_exprs` feature, which remains unstable (nightly-only, and known to have soundness gaps in its current implementation) — this is one of the more actively developed but still-incomplete corners of the language. The `concat` function above is exactly the shape where you'd want this: the output length is a simple, obviously-correct expression of the inputs' lengths, but stable Rust still can't express it directly in the return type.
- The practical workaround on stable is usually to accept the derived constant as its own separate const generic parameter (for `concat`, that's already the case — the caller supplies `N` and `M` independently, and the function just can't express `N + M` as the *return* array's length), or to do the computation at the value level (inside function bodies, e.g. returning a `Vec` instead) rather than the type level.

### `const fn`

### What is it?

A `const fn` is a function that can be evaluated at compile time (in const contexts — array lengths, `const`/`static` initializers, const generic arguments) as well as normally at runtime when called from ordinary code. It's how Rust lets you write real, reusable logic that both `const` and non-`const` contexts can share, instead of duplicating logic between "the runtime version" and "the compile-time version" (as a macro might require).

### How it works?

```rust
const fn max(a: usize, b: usize) -> usize {
    if a > b { a } else { b }
}

const BUFFER_SIZE: usize = max(64, 128); // evaluated entirely at compile time

struct Fixed {
    data: [u8; BUFFER_SIZE], // needs a compile-time constant — const fn qualifies
}

fn main() {
    println!("{}", max(10, 20)); // same function, called normally at runtime here
}
```

- `max` is written once; the compiler evaluates it during const-evaluation when the call appears in a const context (like `BUFFER_SIZE`'s initializer or an array length), and compiles it to ordinary runtime code when called from a non-const context (as in `main`).
- `const fn` bodies are restricted compared to ordinary functions — the restrictions have loosened significantly release over release (loops, `if`/`match`, mutable local variables, and even some trait method calls are now permitted in const contexts), but you still can't do things fundamentally incompatible with compile-time evaluation, like heap allocation in older Rust versions (though `Vec`/`String` const construction has been landing incrementally) or calling non-const functions, including most trait methods unless the trait method itself is declared `const` (stable `const` trait methods are still an evolving, partially-stabilized area).
- Const evaluation works by having the compiler literally interpret your function's logic at compile time, step by step, rather than compiling it straight to machine code — this is why const evaluation can catch things like arithmetic overflow or out-of-bounds array access as hard compile errors when the values are known statically, rather than deferring to a runtime panic.

```rust
const fn checked_index(arr: &[i32], i: usize) -> i32 {
    arr[i] // if this indexes out of bounds AND is evaluated in a const context,
           // it's a compile error, not a runtime panic
}

const VALUE: i32 = checked_index(&[1, 2, 3], 10); // compile error: index out of bounds
```

- Because `VALUE`'s initializer is fully evaluated at compile time, an out-of-bounds access here is caught before the program ever exists as a binary — this is strictly stronger than a runtime bounds check, which only fails when that code path actually executes.
- The same `checked_index` function, called with a runtime-only slice and index inside ordinary (non-const) code, behaves exactly like a normal function — bounds-checked at runtime, panicking on failure — because outside a const context, const evaluation simply doesn't happen; `const fn` doesn't force compile-time evaluation, it only *permits* it.

### Const generics feeding `const fn`, and vice versa

The two features compose: const generic parameters are usable as `const` values inside a `const fn`'s body, and `const fn` calls can appear in const generic *arguments* (within stable limits).

```rust
struct Grid<const N: usize>;

impl<const N: usize> Grid<N> {
    const fn cell_count() -> usize {
        N * N // N is a compile-time constant here, arithmetic is fine at this level
    }
}

fn main() {
    const COUNT: usize = Grid::<8>::cell_count(); // fully evaluated at compile time
    println!("{COUNT}");
}
```

- `N * N` inside the `const fn` body is fine — this is ordinary const evaluation of a `const fn`, not the more restrictive "const generic expression in a type position" limitation described earlier; the distinction is subtle but important: computing *with* a const generic parameter inside a function body has always been supported, while using an *expression of* a const generic parameter as another type's size (in a type position) is the part still gated behind nightly features.
- `Grid::<8>::cell_count()` is resolved entirely at compile time here because it's assigned to a `const` binding — if you called the same method from ordinary runtime code without a const context, it would just run as a normal (extremely cheap) function call.

### What are similar stuff to this?

- **Regular generic type parameters (`<T>`)**: alike in both being compile-time parameters producing monomorphized code per instantiation; differs because type parameters vary the *type* used, const parameters vary a *value* baked into the type — `Buffer<16>` and `Buffer<32>` differ by value, not by any type difference in the traditional sense; both compose in the same generic parameter list (`struct Foo<T, const N: usize>`).
- **`macro_rules!` / declarative macros for fixed sizes**: alike in solving "I need this logic to work across several array lengths" before const generics existed; differs because macros generate source-level duplicated code per invocation (textual substitution, checked separately per expansion), while const generics generate one generically-checked definition, monomorphized per instantiation, with much better error messages and IDE support; prefer const generics whenever the varying quantity is a value amenable to const-generic parameterization.
- **Regular `fn` (non-const)**: alike in identical runtime behavior and identical syntax otherwise; differs only in *where* the function is allowed to be called from — `const fn` is a strict superset of capability (usable at compile time and runtime) at the cost of restricted bodies; there's rarely a reason not to mark a function `const fn` if its body qualifies, since it costs nothing at the runtime call sites.
- **Compile-time evaluation in C++ (`constexpr`, templates with `<size_t N>`)**: alike very closely — `constexpr` functions mirror `const fn`, and C++'s long-standing non-type template parameters (`template<size_t N>`) are the direct ancestor of const generics; differs mainly in ergonomics and error reporting, and in Rust's stricter, more uniform application of monomorphization semantics versus C++'s more permissive (and more UB-prone) template instantiation model.

## Const generics in trait bounds and defaults

### What is it?

Const generic parameters can appear in trait implementations exactly like type parameters — including bounded, blanket, and default-valued forms — which is how std retrofitted array support onto existing traits without one-off impls per length. This section covers the practical bound-writing patterns you'll actually use once arrays and fixed-size buffers show up in generic code.

### How it works?

```rust
trait FixedSize {
    const SIZE: usize;
}

impl<T, const N: usize> FixedSize for [T; N] {
    const SIZE: usize = N;
}

fn describe<T, const N: usize>(_arr: &[T; N]) -> String
where
    [T; N]: FixedSize,
{
    format!("array of size {}", <[T; N] as FixedSize>::SIZE)
}

fn main() {
    let a = [1, 2, 3];
    println!("{}", describe(&a));
}
```

- `impl<T, const N: usize> FixedSize for [T; N]` is a single blanket impl covering every array type of every length — this is the same technique std uses for `Default`, `Debug`, `PartialEq`, `TryFrom<Vec<T>>`, and friends on `[T; N]`, replacing the old macro-generated per-length impls (previously capped at length 32) entirely.
- The `where [T; N]: FixedSize` bound is redundant here since the impl covers all `[T; N]` unconditionally, but the pattern generalizes: once you bound a function by a trait that's implemented generically over `N`, the function itself becomes usable for any `N` its body's other requirements allow.
- Because `N` is a genuine compile-time constant in scope, `<[T; N] as FixedSize>::SIZE` resolves to a literal at each monomorphized instantiation — there's no runtime lookup, the same way `Buffer<N>::len()` from earlier collapsed to a literal.

Const generic parameters can also have defaults, mirroring default type parameters:

```rust
struct Grid<T, const ROWS: usize = 8, const COLS: usize = 8> {
    cells: [[T; COLS]; ROWS],
}

fn main() {
    let default_grid: Grid<i32> = Grid { cells: [[0; 8]; 8] }; // uses 8x8 default
    let custom_grid: Grid<i32, 3, 3> = Grid { cells: [[0; 3]; 3] };
}
```

- `const ROWS: usize = 8` and `const COLS: usize = 8` give `Grid<T>` a sensible default shape, so callers who don't care about the exact dimensions can omit them entirely, just like omitting a defaulted type parameter.
- Explicit instantiation (`Grid<i32, 3, 3>`) overrides the defaults positionally — const generic defaults follow the same left-to-right, must-come-after-non-defaulted-params rules as type parameter defaults.
- This is particularly useful for library types where one size dominates real-world usage (e.g., a crypto library's `Hash<const N: usize = 32>` defaulting to a 256-bit digest) while still allowing callers to specify a different size when needed.

### What are similar stuff to this?

- **Default type parameters (`struct Foo<T = i32>`)**: alike in both providing a fallback so callers can omit the parameter; differs only in domain — type parameter defaults pick a fallback *type*, const generic defaults pick a fallback *value*; both are resolved the same way at the use site (explicit argument overrides default, omission uses the default).
- **`Default` trait**: alike in both providing a "sensible fallback" concept; differs completely in mechanism and timing — `Default::default()` produces a runtime *value* via a trait method call, while a const generic default is resolved at compile time as part of type inference, before any code runs; they can compose (e.g., a `Grid<T: Default>` using `Default::default()` to fill cells while `ROWS`/`COLS` default via const generic defaults).
