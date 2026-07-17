# Borrowing and References

Borrowing lets code access a value without taking ownership of it. The borrow checker is the part of the compiler that proves, statically, that every borrow is valid for exactly as long as it's used and that no two borrows conflict in a way that could cause a data race or a dangling reference. This chapter covers the aliasing rules, how Non-Lexical Lifetimes (NLL) changed what compiles, reborrowing, and the sharp edges around interior mutability and self-referential borrows.

> **Recall from the Book:** you already know the two borrowing rules — at any given time, you can have *either* one mutable reference *or* any number of immutable references to a particular value. This chapter doesn't introduce new rules; it explains *why* the compiler enforces them the way it does (the "aliasing XOR mutability" reasoning below) and *how* it decides a borrow has ended (Non-Lexical Lifetimes, or NLL), which is what makes borrow-checker errors feel less arbitrary once you see the mechanism.

## Shared and mutable references

### What is it?

A reference (`&T` or `&mut T`) is a pointer with compiler-enforced guarantees attached: `&T` guarantees the pointee won't be mutated through this reference or any alias of it for the reference's lifetime; `&mut T` guarantees exclusive access — no other live reference, shared or mutable, can see the pointee while this one is alive. In plain terms: either many things can *look* at a value at once, or exactly one thing can *change* it — never both simultaneously. Rust's jargon for this is the "aliasing XOR mutability" rule (aliasing — multiple references to the same data — and mutability are mutually exclusive), and it's the foundation that lets the compiler optimize as aggressively as C with `restrict`, without programmer-supplied annotations.

### How it works?

The core rule, at any point in the program, for a given value:

- You may have **any number** of `&T` references live simultaneously, or
- You may have **exactly one** `&mut T` reference live, with no `&T` references coexisting.

```rust
fn main() {
    let mut x = 10;

    let r1 = &x;
    let r2 = &x;
    println!("{r1} {r2}"); // fine: multiple shared borrows

    let r3 = &mut x;
    *r3 += 1;
    println!("{r3}");
    // r1, r2 are no longer used past this point — their borrows had already ended
}
```

- `r1` and `r2` coexist because both are shared — neither can mutate, so aliasing is safe.
- `r3` is only created after `r1`/`r2`'s last use, so there's no overlap between the mutable borrow and the shared ones — the compiler determines this by *last use*, not by lexical scope (this is NLL, covered below).
- Attempting to use `r1` after `r3` is created and used would be a compile error: "cannot borrow `x` as immutable because it is also borrowed as mutable."

References must never outlive the value they point to — this is the dangling-reference rule, checked via lifetimes (its own chapter), but it's worth seeing the direct failure mode:

```rust
fn dangle() -> &'static i32 {
    let x = 5;
    &x // error: `x` does not live long enough
}
```

- The local `x` is dropped at the end of `dangle`, so returning a reference to it would leave a dangling pointer — the borrow checker rejects this at compile time, unlike C where this compiles and produces UB.
- The fix is either to return an owned `i32` or to accept a reference with an appropriate lifetime as input and return a sub-borrow of it.

### Reborrowing

A `&mut T` can be temporarily "reborrowed" as a shorter-lived `&mut T` or `&T`, which is what makes passing mutable references into functions ergonomic without literally moving them.

```rust
fn increment(x: &mut i32) {
    *x += 1;
}

fn main() {
    let mut n = 0;
    let r = &mut n;
    increment(r); // reborrow: increment takes &mut i32, r is temporarily lent out
    increment(r); // r is usable again — it was never moved, only reborrowed
    println!("{n}");
}
```

- Without reborrowing, passing `r` (a `&mut i32`, which is not `Copy`) into `increment` would move it, making `r` unusable for the second call.
- The compiler inserts an implicit reborrow (`&mut *r`) at the call site, creating a new, shorter-lived mutable borrow that expires when `increment` returns, restoring `r`'s usability.
- This is invisible in source but essential to why `&mut T` feels usable in everyday code instead of requiring explicit `&mut *r` everywhere.

### Two-phase borrows

You might expect this to fail: method calls like `v.push(v.len())` look like they'd violate the aliasing rule — `v.push` needs `&mut v`, but `v.len()` needs `&v`, and both appear as arguments evaluated before the call. Two-phase borrows solve this by splitting a mutable borrow into a "reserved" phase (acts like shared) and an "activated" phase (acts like exclusive, kicks in at the actual call).

```rust
fn main() {
    let mut v = vec![1, 2, 3];
    v.push(v.len()); // works because of two-phase borrows
    println!("{v:?}");
}
```

- Without two-phase borrows, this would fail: the `&mut v` for `push` would need to be live while `v.len()` (a `&v`) is evaluated as an argument.
- The compiler reserves the mutable borrow first (compatible with the shared borrow used to compute the argument), then activates it only when `push` is actually invoked.
- This is purely a borrow-checker feature (introduced with NLL) — it doesn't change runtime behavior, only what compiles.

### What are similar stuff to this?

- **Raw pointers (`*const T`, `*mut T`)**: alike in that both are non-owning; differs because raw pointers carry none of the aliasing or lifetime guarantees — the compiler trusts you, so dereferencing them requires `unsafe`; prefer references for all safe code and drop to raw pointers only at FFI boundaries or inside data structures that need to bypass the borrow checker internally (e.g., a linked list).
- **`Rc<RefCell<T>>` / interior mutability**: alike in offering shared access to mutable data; differs because the XOR rule is enforced at *runtime* instead of compile time — `RefCell::borrow_mut` panics on conflict instead of failing to compile; prefer when the borrow pattern is genuinely dynamic and can't be expressed lexically (e.g., graph structures, observer patterns).
- **C++ references**: alike in syntax and non-owning semantics; differs because C++ has no borrow checker — nothing prevents a dangling reference or simultaneous mutable aliasing, so it's a purely documentation-level convention; Rust upgrades the same idea to a compiler-verified guarantee.

## Non-Lexical Lifetimes (NLL)

### What is it?

NLL is the borrow-checker model (default since Rust 2018) where a borrow's scope is determined by control-flow analysis of its actual last use, not by the lexical block it was declared in. Before NLL (Rust 2015's "lexical lifetimes"), a borrow was considered live until the end of its enclosing `{}` block regardless of whether it was used again — which rejected a lot of obviously-correct code.

### How it works?

The borrow checker builds a control-flow graph and computes, for each reference, the precise set of program points where it's "live" (will be used again on some path). A borrow conflicts with another only if their live ranges actually overlap in this graph.

```rust
fn main() {
    let mut v = vec![1, 2, 3];

    let first = &v[0]; // shared borrow starts
    println!("{first}"); // last use of `first` — its live range ends here under NLL

    v.push(4); // fine under NLL: `first`'s borrow already ended
}
```

- Under lexical lifetimes (pre-2018), `first`'s borrow would extend to the closing `}` of `main`, making `v.push(4)` a conflict even though `first` is never used again — this code would have failed to compile.
- Under NLL, the compiler sees that `first` has no more uses after the `println!`, so its live range ends there, freeing `v` for a mutable borrow.
- NLL required rewriting the borrow checker around MIR — Mid-level IR, a simplified internal form of your code used for analysis; you never write it, the compiler generates it from your source purely to make dataflow analysis tractable — plus a points-to/liveness dataflow analysis built on top of it. It's not just a heuristic, it's a different, more precise algorithm.

NLL also enables patterns like conditional borrow returns:

```rust
fn get_or_insert<'a>(map: &'a mut std::collections::HashMap<String, i32>, key: &str) -> &'a mut i32 {
    if let Some(v) = map.get_mut(key) {
        return v; // this borrow of `map` ends here, on this path
    }
    map.insert(key.to_string(), 0); // fine — the earlier borrow didn't extend down this path
    map.get_mut(key).unwrap()
}
```

- On the `if let` branch, the borrow from `map.get_mut(key)` is returned immediately, and its live range ends at the `return`.
- On the fallthrough path, no borrow from the `if let` is live, so `map.insert` (needing its own `&mut map`) is free to proceed.
- Pre-NLL, this pattern was a classic false-positive rejection often "fixed" by cloning or restructuring; NLL made the "obvious" version compile.

### What are similar stuff to this?

- **Two-phase borrows**: alike in that both are borrow-checker precision improvements shipped around the same time; differs in *what* they refine — NLL refines *when* a borrow ends, two-phase borrows refine *when* a mutable borrow becomes exclusive; they compose together.
- **Polonius (in-progress borrow checker)**: alike in being a more precise successor; differs because Polonius models borrows as location-sensitive facts solved via Datalog, fixing remaining NLL false positives (e.g., certain conditional-return-then-reuse patterns); not stable as of this writing — enabled experimentally via `-Zpolonius` on nightly.
- **Escape analysis (GC languages/JIT compilers)**: alike in that both determine how long a reference's influence extends through a function; differs because escape analysis is a runtime/JIT optimization heuristic with no correctness obligation, while NLL is a hard compile-time gate that rejects programs it can't prove safe.

## Borrowing across structs and methods

### What is it?

The borrow checker doesn't understand method call boundaries as magic — it sees them as ordinary function calls, which means it can only reason about aliasing between *fields* it can see. This produces the classic "splitting borrows" friction where borrowing two disjoint fields of the same struct through separate method calls fails, even when the fields obviously don't overlap.

### How it works?

```rust
struct Pair {
    left: Vec<i32>,
    right: Vec<i32>,
}

impl Pair {
    fn borrow_left(&mut self) -> &mut Vec<i32> {
        &mut self.left
    }
    fn borrow_right(&mut self) -> &mut Vec<i32> {
        &mut self.right
    }
}

fn main() {
    let mut p = Pair { left: vec![1], right: vec![2] };

    // let l = p.borrow_left();
    // let r = p.borrow_right(); // error: second mutable borrow of `p` while `l` is live
    // println!("{l:?} {r:?}");

    // Fix: borrow the fields directly, not through methods returning &mut self.field
    let Pair { left, right } = &mut p;
    left.push(3);
    right.push(4);
    println!("{left:?} {right:?}");
}
```

- Each method call takes `&mut self` — a borrow of the *whole* `Pair` — so the compiler has no way to know `borrow_left` and `borrow_right` touch disjoint fields; it only sees two overlapping `&mut p` borrows.
- Destructuring `&mut p` into `Pair { left, right }` directly exposes the two fields as independent borrow targets, which the compiler *can* reason about disjointly — this is sometimes called "splitting" a borrow.
- This is a real limitation of the current borrow checker (field-sensitivity stops at direct field access, not through function boundaries) — Polonius (the in-progress successor mentioned above) is expected to improve some, but not all, of these cases.

### What are similar stuff to this?

- **`split_at_mut` / `split_first_mut`**: alike in solving the "two disjoint mutable views into one owner" problem; differs because these are library functions that use a single documented `unsafe` block internally to construct two non-overlapping `&mut [T]` slices, since the compiler can't prove disjointness from an index alone; prefer these for slices instead of hand-written unsafe splitting.
- **`RefCell`/`Cell` field-level workarounds**: alike in sidestepping the same-struct-mutable-aliasing limitation; differs by moving the check to runtime; prefer only if genuinely dynamic borrow patterns are needed, not merely to dodge a compiler limitation you could fix by restructuring.
- **Lens/accessor-generating macros**: alike in trying to expose disjoint sub-borrows ergonomically; differ by generating the destructuring boilerplate for you; not part of std, but common in larger codebases with deeply nested state structs.
