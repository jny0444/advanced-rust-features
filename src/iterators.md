# Iterators Internals

The Book already had you calling `.map()`, `.filter()`, and `.collect()` — this chapter opens the hood on what's actually happening underneath those calls. Iterators are Rust's zero-cost abstraction for sequential processing — `for` loops, `.map()`/`.filter()` chains, and `collect()` all funnel through one small trait. This chapter covers the `Iterator`/`IntoIterator` split, the adapter-vs-consumer distinction, the marker traits (`FusedIterator`, `DoubleEndedIterator`, `ExactSizeIterator`), how `collect()` decides what to build, writing custom iterators, and `std::iter::from_fn` for ad hoc iterators without a named type.

## `Iterator` and `IntoIterator`

### What is it?

`Iterator` is the trait for something that can produce a sequence of values one at a time via `next()`. `IntoIterator` is the trait for something that can be *converted into* an iterator via `into_iter()`. They're separate because not every iterable type is itself an iterator — a `Vec<T>` isn't an iterator, but it can produce one (in three different flavors).

### How it works?

`Iterator` has one required method, `next(&mut self) -> Option<Self::Item>`, and dozens of default methods (`map`, `filter`, `collect`, ...) built on top of it.

```rust
fn main() {
    let mut counter = 0..3; // Range<i32> implements Iterator directly
    println!("{:?}", counter.next()); // Some(0)
    println!("{:?}", counter.next()); // Some(1)
    println!("{:?}", counter.next()); // Some(2)
    println!("{:?}", counter.next()); // None
}
```

- Every call to `next()` advances internal state and returns `Some(item)` or `None` when exhausted.
- Once `next()` returns `None`, well-behaved iterators (see `FusedIterator` below) keep returning `None` forever rather than resuming.

`IntoIterator` is what powers `for` loops — `for x in collection` desugars to calling `.into_iter()` and looping on `.next()`.

```rust
fn main() {
    let v = vec![1, 2, 3];

    for x in &v {          // calls (&v).into_iter() -> Iter<'_, i32>, yields &i32
        print!("{x} ");
    }
    for x in &mut v.clone() { // calls (&mut v).into_iter() -> IterMut<'_, i32>, yields &mut i32
        *x *= 10;
    }
    for x in v {            // calls v.into_iter() -> IntoIter<i32>, yields i32 (owned, consumes v)
        print!("{x} ");
    }
}
```

- `Vec<T>` (and most collections) provide **three** `IntoIterator` implementations depending on how you write the `for` loop's source expression: `&v` yields `&T`, `&mut v` yields `&mut T`, and `v` (by value) yields `T` and consumes the collection.
- This is why `for x in &v` doesn't move `v` — you're iterating over a reference, and the blanket `impl<I: Iterator> IntoIterator for I` (every iterator is trivially its own `IntoIterator`) means the loop works uniformly whether the source is already an iterator or something convertible to one.
- Any type implementing `IntoIterator` works in a `for` loop, in `.extend()`, and anywhere else the standard library asks for "something iterable" — you don't need to implement `Iterator` on the container itself.

### What are similar stuff to this?

- **`.iter()` / `.iter_mut()` methods**: alike in producing borrowing iterators; differs because they're inherent methods with no trait behind the *name* (though they return types that implement `Iterator`), conventionally named by the community rather than mandated by a trait, whereas `IntoIterator::into_iter()` is the trait method the `for` loop actually calls; `for x in &v` and `for x in v.iter()` end up equivalent for most collections.
- **`Iter`/`IterMut`/`IntoIter` structs**: alike in being the concrete types returned by the three iteration flavors; differs because they're the *implementations* (concrete iterator types with their own state), while `Iterator`/`IntoIterator` are the *traits* describing the interface; you rarely name these structs directly except in return-type position of your own custom iterator methods.
- **`Stream` (from `futures`/`tokio-stream`)**: alike in modeling an asynchronous sequence of values with a similar `poll_next`-based API; differs because `Iterator::next()` is synchronous and blocking-free by construction, while `Stream` yields values across `.await` points; conceptually the async analogue of `Iterator`, not yet unified into `std` as of this writing (async iteration traits are stabilizing gradually).

## Adapters vs. consumers

### What is it?

**Adapters** are `Iterator` methods that take an iterator and return a new, lazy iterator (e.g., `map`, `filter`, `take`, `zip`). **Consumers** are methods that drive the iterator to completion and produce a final, non-iterator value (e.g., `collect`, `sum`, `for_each`, `fold`). The distinction matters because adapters do *nothing* until something consumes them — Rust iterators are lazy by default.

### How it works?

An adapter chain builds up a nested stack of wrapper structs (`Map<Filter<...>>`) without running any of your closures yet. Only a consumer call actually pulls values through the chain.

```rust
fn main() {
    let v = vec![1, 2, 3, 4, 5, 6];

    let adapted = v.iter()
        .map(|x| { println!("mapping {x}"); x * 2 })
        .filter(|x| x % 3 == 0);
    // Nothing printed yet! `adapted` is just a lazy `Filter<Map<...>>` value.

    println!("about to consume");
    let result: Vec<i32> = adapted.collect(); // NOW the closures run, pulled one item at a time
    println!("{result:?}");
}
```

- No `"mapping ..."` lines print until `.collect()` is called — building the chain only composes types, it doesn't iterate anything.
- Once consumed, each element flows through the *entire* chain one at a time (map, then filter, then push into the output `Vec`) before the next element starts — this is "pull-based" iteration, not "push all through map, then all through filter."
- This laziness means adapter chains have no intermediate allocations: `map().filter().take(3)` processes only as many elements as needed to satisfy `take(3)`, never materializing the full mapped/filtered sequence first.

Common consumers beyond `collect` include `.sum()`, `.product()`, `.find(predicate)`, `.all(predicate)`, `.any(predicate)`, and `.fold(init, f)` — all of them fully drive the iterator (or stop early, as `find`/`all`/`any` can) and return a concrete value, not another iterator. `.for_each(f)` is a consumer too, even though it looks loop-like — it's exactly equivalent to a `for` loop over the iterator, just expressed as a method call, useful at the end of a long adapter chain.

### What are similar stuff to this?

- **`for` loops**: alike in being a way to "consume" an iterator; differs because a `for` loop is control-flow syntax with implicit `break`/`continue` support, while consumer methods are single expressions that return a value; prefer `for` when you need early-exit logic mid-iteration beyond what `take_while`/`find` express cleanly, consumer methods for expression-oriented pipelines.
- **Eager evaluation in other languages (e.g., Python list comprehensions building intermediate lists)**: alike in expressing "transform then filter"; differs because Rust's adapters never build the intermediate collections — no `Vec` is allocated between `.map()` and `.filter()`, whereas naive translations in other languages might materialize each step; this laziness is central to why iterator chains compile down to tight loops with no overhead.
- **`Peekable`**: alike in being an adapter (wraps an iterator, is itself lazy); differs because it specifically adds a `.peek()` method to look at the next item without consuming it, a capability plain adapters don't provide; use it when your consuming logic needs lookahead (e.g., simple parsers).

## `FusedIterator`

### What is it?

`FusedIterator` is a marker trait (no methods) asserting that once an iterator's `next()` returns `None`, all subsequent calls to `next()` will also return `None` — it never "restarts" or oscillates between `Some` and `None`. It solves a real correctness gap: the base `Iterator` contract technically permits `next()` to return `Some` again after a `None`, and some adapters can only safely apply certain optimizations if they know that won't happen.

### How it works?

Most standard iterators (ranges, slice iterators, `Vec`'s owned iterator, and anything built purely from adapters over a fused source) implement `FusedIterator` automatically. `.fuse()` wraps any iterator to guarantee the property even if the underlying one doesn't naturally have it.

```rust
use std::iter::FusedIterator;

fn assert_fused<I: FusedIterator>(_iter: I) {}

fn main() {
    let v = vec![1, 2, 3];
    assert_fused(v.iter()); // slice::Iter implements FusedIterator

    let unreliable = std::iter::from_fn(|| None::<i32>); // technically well-behaved, but from_fn's contract isn't guaranteed fused by type
    let fused = unreliable.fuse(); // now guaranteed
    assert_fused(fused);
}
```

- `.fuse()` returns a `Fuse<I>` wrapper that remembers once `None` has been seen and short-circuits to `None` forever after, regardless of what the wrapped iterator's `next()` would otherwise do.
- This matters most when writing generic code that assumes fusedness — e.g., some internal optimizations in adapters like `chain` skip re-polling an exhausted left-hand iterator only when they can prove it's fused.
- In practice, you rarely need to call `.fuse()` manually since almost every iterator you'll actually construct (from collections, ranges, or adapter chains over those) is already fused; it mainly matters for iterators built from raw external state (FFI, hand-rolled state machines) where the "always `None` after `None`" property isn't structurally obvious.

Here's concretely what `chain` gets out of fusedness:

```rust
fn main() {
    let a = vec![1, 2].into_iter();
    let b = vec![3, 4].into_iter();
    let mut chained = a.chain(b);

    // Once `a`'s items are exhausted, `Chain` must know for sure that
    // polling `a` again will keep returning `None` before it's safe to
    // move on to polling `b` without re-checking `a` every single time.
    for _ in 0..2 { chained.next(); }               // draws from `a`
    println!("{:?}", chained.next());                // Some(3) — now drawing from `b`
    println!("{:?}", chained.next());                // Some(4)
    println!("{:?}", chained.next());                // None — both sides exhausted
}
```

- Because `vec::IntoIter` is `FusedIterator`, `Chain` can permanently mark the left side "done" the first time it sees `None` and skip polling it on every subsequent call — a real, measurable branch saved per item once you're into the right-hand iterator.

### What are similar stuff to this?

- **`Iterator` itself**: alike in that `FusedIterator` extends `Iterator` and doesn't change what values are produced; differs because it adds zero new methods, purely a compile-time promise; think of it as a refinement layer on top of the base contract, opted into via `impl FusedIterator for MyType {}`.
- **`DoubleEndedIterator`/`ExactSizeIterator`**: alike in being marker/capability traits layered on `Iterator`; differs in *what* they promise — fusedness is about `None`-then-`None` behavior, while these are about additional capabilities (iterate from the back, know the exact remaining count); an iterator can implement any combination of these independently.
- **Idempotence in general programming**: alike in the "repeating an operation doesn't change the outcome" idea; differs because `FusedIterator` is a specific, narrow guarantee about post-exhaustion behavior, formalized as a trait the compiler can check bounds against, not a general design principle.

## `DoubleEndedIterator`

### What is it?

`DoubleEndedIterator` extends `Iterator` with `next_back()`, letting you pull items from **both ends** of a sequence. It solves the need for reverse iteration and meet-in-the-middle algorithms without collecting into a separate reversible structure first.

### How it works?

Types with a well-defined "other end" — slices, `Vec`, `VecDeque`, ranges over integers — implement it.

```rust
fn main() {
    let v = vec![1, 2, 3, 4, 5];

    let mut iter = v.iter();
    println!("{:?}", iter.next());      // Some(1) — from the front
    println!("{:?}", iter.next_back()); // Some(5) — from the back
    println!("{:?}", iter.next());      // Some(2)
    println!("{:?}", iter.next_back()); // Some(4)
    println!("{:?}", iter.next());      // Some(3)
    println!("{:?}", iter.next());      // None — both ends met
}
```

- `next()` and `next_back()` consume from the same underlying sequence, converging toward the middle — once they meet, both return `None`.
- `.rev()` is built directly on `DoubleEndedIterator`: it swaps the meaning of `next()`/`next_back()`, so `v.iter().rev()` just walks the same iterator backward without any allocation.
- Adapters preserve `DoubleEndedIterator` when it's semantically sound: `.map()` over a double-ended iterator is still double-ended (mapping doesn't care about direction), but `.filter()` needs to check the predicate from either end as you pull, which it does correctly since it just delegates to whichever `next`/`next_back` you call.

```rust
fn main() {
    let v = vec![10, 20, 30, 40];
    let doubled_reversed: Vec<i32> = v.iter().map(|x| x * 2).rev().collect();
    println!("{doubled_reversed:?}"); // [80, 60, 40, 20]
}
```

- `.rev()` requires the iterator up to that point (`Map<slice::Iter<i32>>`) to implement `DoubleEndedIterator`, which it does because both `slice::Iter` and `Map` propagate that capability.
- Not every adapter can preserve it — `.filter_map()` can, but `Take` (the type behind `.take(n)`) does not implement `DoubleEndedIterator` at all in `std`, because it doesn't know where "the back" of a taken prefix is without first knowing the source's total length; as a result, `.take(n).rev()` simply won't compile, regardless of what the source iterator implements.

### What are similar stuff to this?

- **`.rev()`**: alike in being the most common consumer of this trait; differs because `.rev()` is a specific adapter built *on top of* `DoubleEndedIterator`, not the trait itself; you need the trait bound if you're writing generic code that calls `.next_back()` directly, `.rev()` if you just want to iterate backward.
- **Collecting into a `Vec` and reversing (`.collect::<Vec<_>>().into_iter().rev()`)**: alike in achieving reverse order; differs because this allocates an intermediate `Vec` and loses laziness, whereas `DoubleEndedIterator::next_back` walks the original sequence directly with no extra allocation; prefer the trait-based approach whenever the source already supports it.
- **`ExactSizeIterator`**: alike in being an additional capability trait some iterators implement; differs in purpose — double-endedness is about direction, exact-size is about length; the two often co-occur (slices are both) but are logically independent (an infinite double-ended-from-one-side generator wouldn't be exact-size).

## `ExactSizeIterator`

### What is it?

`ExactSizeIterator` is a marker trait promising that `.len()` returns the *exact* number of remaining elements (not just a hint), and that this count is cheap (O(1)) to compute. It solves the problem of pre-allocating exactly-sized buffers or reporting precise progress without walking the whole iterator to count it.

### How it works?

It requires `Iterator` and adds a `len()` default method built on `size_hint()`, but the trait's contract demands `size_hint()` returns `(n, Some(n))` — an exact bound, not just a lower/upper estimate.

```rust
fn main() {
    let v = vec![1, 2, 3, 4, 5];
    let mut iter = v.iter();

    println!("{}", iter.len()); // 5 — exact, O(1)
    iter.next();
    println!("{}", iter.len()); // 4 — updates as items are consumed
}
```

- `Vec`'s iterator tracks a start and end pointer internally, so computing the remaining count is just pointer subtraction — genuinely O(1), which is the whole point of the trait's contract.
- Contrast with an iterator over, say, a linked list or a `Filter` adapter: neither can report an exact remaining count without additional bookkeeping (a `Filter` doesn't know how many *remaining* elements will pass the predicate without evaluating them), so those types do not implement `ExactSizeIterator`.
- `collect()` into a `Vec` uses `size_hint()` (which every iterator provides, exact or not) to pre-reserve capacity — `ExactSizeIterator` isn't required for that optimization, but when it's available the pre-allocation is exact rather than a heuristic lower bound.

```rust
fn last_n<I: ExactSizeIterator>(iter: I, n: usize) -> Vec<I::Item> {
    let skip = iter.len().saturating_sub(n);
    iter.skip(skip).collect()
}
```

- This function needs to know the *exact* remaining length up front to compute how many elements to skip — a `size_hint()` lower bound alone wouldn't be trustworthy enough for correct behavior, so the bound is `ExactSizeIterator`, not plain `Iterator`.
- Calling `.skip(skip)` still works because `skip` is available on any `Iterator`; only the length computation needed the stronger guarantee.

### What are similar stuff to this?

- **`size_hint()`**: alike in both being about predicting element count; differs because `size_hint()` is a default `Iterator` method returning `(usize, Option<usize>)` — a *lower bound* and an *optional upper bound* that can be imprecise — while `ExactSizeIterator::len()` demands the count be exact; every iterator has `size_hint()`, only some qualify for `ExactSizeIterator`.
- **`.count()`**: alike in producing element counts; differs because `.count()` is a consumer that works on *any* `Iterator` by actually walking every remaining element (O(n)), whereas `ExactSizeIterator::len()` is O(1) and non-consuming (doesn't advance the iterator); prefer `.len()` when available and you still need the iterator afterward, `.count()` as a universal fallback when you're fine consuming it.
- **`Vec::len()` / slice `.len()`**: alike in reporting exact sizes; differs because those are properties of the *collection*, not an iterator over it — `ExactSizeIterator` is specifically about an iterator mid-traversal knowing how many items remain, which happens to often be derived from a collection's length minus items already consumed.

## Collecting

### What is it?

`collect()` is the generic consumer that turns any iterator into any type implementing `FromIterator<Item>`. It solves the problem of needing one universal "materialize this sequence" method rather than separate `to_vec()`, `to_hash_map()`, `to_string()` methods scattered across every possible target type.

### How it works?

`collect::<B>()` calls `B::from_iter(self)` under the hood, where `B: FromIterator<Self::Item>`. Type inference (often via an explicit annotation or turbofish) picks which `FromIterator` implementation runs.

```rust
use std::collections::{HashMap, HashSet};

fn main() {
    let v: Vec<i32> = (1..=5).collect();
    let doubled: Vec<i32> = v.iter().map(|x| x * 2).collect();
    let set: HashSet<i32> = v.iter().copied().collect();
    let map: HashMap<i32, i32> = v.iter().map(|&x| (x, x * x)).collect();
    let s: String = vec!['r', 'u', 's', 't'].into_iter().collect();

    println!("{v:?} {doubled:?} {set:?} {map:?} {s}");
}
```

- The *same* `.collect()` call compiles to entirely different code depending on the target type annotation — `Vec<i32>`, `HashSet<i32>`, `HashMap<i32, i32>`, and `String` each have their own `FromIterator` implementation.
- Type inference needs *some* anchor to know what to build: either an explicit `let x: TargetType = ...` binding, a function return type, or the turbofish `.collect::<Vec<_>>()`. Without any of these, `collect()` alone won't compile — it's genuinely ambiguous.
- `collect()` into `Result<C, E>` or `Option<C>` has a special short-circuiting behavior: collecting an iterator of `Result<T, E>` into `Result<Vec<T>, E>` stops at the first `Err` and returns it, rather than collecting `Err`s as items.

```rust
fn parse_all(inputs: &[&str]) -> Result<Vec<i32>, std::num::ParseIntError> {
    inputs.iter().map(|s| s.parse::<i32>()).collect()
}

fn main() {
    println!("{:?}", parse_all(&["1", "2", "3"]));   // Ok([1, 2, 3])
    println!("{:?}", parse_all(&["1", "x", "3"]));   // Err(ParseIntError { .. })
}
```

- `collect()` here targets `Result<Vec<i32>, ParseIntError>` (inferred from the function's return type), which uses `impl FromIterator<Result<A, E>> for Result<Vec<A>, E>` — a genuinely different collection strategy than collecting into `Vec<Result<i32, _>>` would be.
- This is one of the most useful `collect()` patterns in real code: turn a batch of fallible operations into "all succeed, or the first failure," in one line, no manual loop needed.

### What are similar stuff to this?

- **`FromIterator` (the trait behind `collect`)**: alike in being literally the mechanism `collect()` dispatches to; differs because `FromIterator::from_iter()` can be called directly without going through `.collect()` at all (`Vec::from_iter(range)`); `collect()` is just the more common, method-chainable spelling.
- **`Extend`**: alike in also building up a collection from an iterator; differs because `Extend::extend()` appends into an *existing* collection (`vec.extend(more_items)`), while `collect()` always creates a brand-new collection from scratch; prefer `extend` when you already have a collection to grow, `collect` when starting fresh.
- **`.sum()` / `.product()`**: alike in being consumers that fold an iterator into a single output value; differs because they're specialized for numeric accumulation via the `Sum`/`Product` traits, while `collect()` is general-purpose for any `FromIterator` target; conceptually `sum`/`product` are collect-like consumers restricted to arithmetic reduction.

## Custom iterators

### What is it?

A custom iterator is a type you define yourself that implements `Iterator` by providing `next()`. It solves the need to expose your own data structure or algorithm as something that works with every `for` loop and every adapter (`map`, `filter`, `zip`, ...) in the standard library, for free.

### How it works?

Implement `Iterator` for your type, provide `type Item` and `fn next(&mut self) -> Option<Self::Item>`, and every default method (`map`, `take`, `collect`, ...) becomes available automatically.

```rust
struct Fibonacci {
    curr: u64,
    next: u64,
}

impl Fibonacci {
    fn new() -> Self {
        Fibonacci { curr: 0, next: 1 }
    }
}

impl Iterator for Fibonacci {
    type Item = u64;

    fn next(&mut self) -> Option<u64> {
        let new_next = self.curr + self.next;
        let result = self.curr;
        self.curr = self.next;
        self.next = new_next;
        Some(result)
    }
}

fn main() {
    let first_ten: Vec<u64> = Fibonacci::new().take(10).collect();
    println!("{first_ten:?}"); // [0, 1, 1, 2, 3, 5, 8, 13, 21, 34]
}
```

- `Fibonacci` is an infinite iterator — `next()` always returns `Some`, never `None` — so `.take(10)` is essential to bound it before `.collect()`; collecting an infinite iterator directly would hang forever (or exhaust memory).
- Once `Iterator` is implemented, `.take()`, `.map()`, `.zip()`, `.enumerate()`, and every other default method work immediately — you wrote one method (`next`) and got the entire adapter/consumer ecosystem for free.
- State lives in the struct's fields (`curr`, `next`) — each call to `next()` mutates that state and computes the next value, which is the general pattern for any hand-rolled iterator wrapping a stateful computation.

To also make your type usable in `for x in my_collection` (by value, reference, or mutable reference), implement `IntoIterator` on the collection itself, typically by delegating to an inner iterator:

```rust
struct Grid {
    cells: Vec<i32>,
}

impl IntoIterator for Grid {
    type Item = i32;
    type IntoIter = std::vec::IntoIter<i32>;

    fn into_iter(self) -> Self::IntoIter {
        self.cells.into_iter()
    }
}

fn main() {
    let grid = Grid { cells: vec![1, 2, 3] };
    for cell in grid { // works because Grid: IntoIterator
        print!("{cell} ");
    }
}
```

- `IntoIter = std::vec::IntoIter<i32>` reuses `Vec`'s own owned-iterator type rather than writing a new struct — a common and idiomatic shortcut when your custom type is a thin wrapper over a standard collection.
- This is the difference between "is an iterator" (`Iterator`) and "can produce an iterator" (`IntoIterator`) discussed earlier — `Grid` itself is not an iterator (it has no `next()`), but it's iterable via delegation.

### What are similar stuff to this?

- **`std::iter::from_fn`**: alike in producing a custom sequence of values; differs because `from_fn` builds an anonymous iterator from a closure inline, with no named type or `impl Iterator` block needed; prefer a named struct + `impl Iterator` when the iterator has meaningful state/methods of its own or needs to be part of a public API's type signature, `from_fn` for quick, local, throwaway sequences.
- **Generators/`Iterator` via `Coroutine` (as unstable/experimental features)**: alike in wanting to express "yield a sequence of values" more directly, closer to Python-style `yield`; differs because Rust's stable story requires manually writing the state machine (as `Fibonacci` does above) or using `from_fn`, while generator syntax (still unstable, gated behind nightly features as of this writing) would let you write imperative `yield` statements that desugar to the same kind of state machine automatically.
- **Implementing `Iterator` vs. just returning `impl Iterator<Item = T>` from a function**: alike in exposing iteration; differs because a named struct implementing `Iterator` gives you a nameable, documentable type (useful in public APIs, as the return type itself, or if it needs extra inherent methods), while `impl Iterator<Item = T>` return types hide the concrete type entirely; prefer `impl Iterator` return types for internal/private helper functions, named structs when the iterator type itself is part of your public contract.

## `from_fn`

### What is it?

`std::iter::from_fn` builds an iterator directly from a closure: each call to `next()` on the resulting iterator just calls your closure, and the closure's `Option<T>` return value directly becomes `next()`'s return value. It solves the boilerplate of writing a whole struct + `impl Iterator` block for iterators that are really just "some stateful closure that produces values."

### How it works?

```rust
fn main() {
    let mut count = 0;
    let counter = std::iter::from_fn(move || {
        count += 1;
        if count <= 5 { Some(count) } else { None }
    });

    let values: Vec<i32> = counter.collect();
    println!("{values:?}"); // [1, 2, 3, 4, 5]
}
```

- The closure captures `count` by move and mutates it on every call — this *is* the iterator's state, no separate struct needed.
- `from_fn` returns `Some(value)` to keep going, `None` to stop, exactly matching `Iterator::next`'s own signature — that's why the mapping is direct with no extra glue code.
- Anything you could write as a hand-rolled `struct` + `impl Iterator` with simple state can usually be expressed more tersely as `from_fn`, at the cost of not having a named, documentable type.

`from_fn` composes naturally with other iterators as a source, useful for things like reading chunks until an external resource is exhausted:

```rust
fn main() {
    let mut queue = vec![1, 2, 3, 4, 5, 6, 7];

    let drained = std::iter::from_fn(|| {
        if queue.is_empty() { None } else { Some(queue.remove(0)) }
    });

    let first_three: Vec<i32> = drained.take(3).collect();
    println!("{first_three:?}"); // [1, 2, 3]
    println!("remaining queue: {queue:?}"); // [4, 5, 6, 7]
}
```

- The closure borrows `queue` mutably (no `move` needed here since it stays in the same scope) and pops from the front each call, stopping naturally once empty.
- `.take(3)` limits consumption to three items even though the underlying closure-based iterator could keep going — laziness means `queue.remove(0)` is only called three times, leaving the rest of `queue` untouched.
- This pattern is handy for adapting an arbitrary "get next thing" callback (e.g., reading lines from a non-iterator API) into the full `Iterator` ecosystem without writing a dedicated type.

### What are similar stuff to this?

- **Named struct + `impl Iterator`**: alike in producing identical runtime behavior for simple cases; differs because a struct gives you a nameable, reusable, potentially-documented type with room for additional methods, while `from_fn`'s return type is an opaque `std::iter::FromFn<F>`; prefer `from_fn` for local, one-off, or private iterator construction, structs for anything public or complex enough to warrant its own identity.
- **`std::iter::successors`**: alike in also building an iterator from a closure; differs because `successors(first, |prev| ...)` is specifically for sequences where each item is derived from the *previous* one (like the Fibonacci example, though expressed differently), taking an initial value plus a step closure, whereas `from_fn` has no built-in notion of "previous value" — your closure manages all state itself; prefer `successors` when the recurrence is a clean function of the last value, `from_fn` for anything with more complex or multiple pieces of state.
- **`std::iter::repeat_with`**: alike in wrapping a closure as an iterator; differs because `repeat_with` calls the closure forever, always returning `Some(closure())`, with no way for the closure itself to signal termination — termination is controlled externally (e.g., via `.take(n)`); prefer `repeat_with` for infinite/unconditional generation, `from_fn` when the generating logic itself needs to decide when to stop.
