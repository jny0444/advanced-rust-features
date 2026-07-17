# Closures and Captures

Closures are anonymous, capturing functions — but "capturing" is where all the complexity lives. This chapter covers the `Fn`/`FnMut`/`FnOnce` trait hierarchy, how capture modes are inferred (and how `move` changes that), why some closures coerce to plain function pointers and others don't, how to return closures from functions, and how higher-ranked trait bounds (HRTB) interact with closures that take reference arguments.

## `Fn`, `FnMut`, `FnOnce`

### What is it?

`Fn`, `FnMut`, and `FnOnce` are the three traits the compiler implements automatically for every closure, describing **how many times and in what mode** a closure's captured environment can be used when called. They exist because closures aren't a single monolithic type — the trait a closure implements is determined by what it does with its captures.

### How it works?

The three traits form a hierarchy: `Fn: FnMut: FnOnce`. Every `Fn` closure is also `FnMut`, and every `FnMut` is also `FnOnce` — the reverse doesn't hold.

```rust
fn call_fn<F: Fn()>(f: F) { f(); f(); }
fn call_fn_mut<F: FnMut()>(mut f: F) { f(); f(); }
fn call_fn_once<F: FnOnce()>(f: F) { f(); }

fn main() {
    let name = String::from("Ferris");
    let greet = || println!("hello, {name}"); // only reads `name` -> Fn
    call_fn(greet);

    let mut count = 0;
    let mut increment = || { count += 1; println!("count = {count}"); }; // mutates -> FnMut
    call_fn_mut(increment);

    let text = String::from("owned");
    let consume = move || { drop(text); }; // moves out of its capture -> FnOnce only
    call_fn_once(consume);
}
```

- `greet` only reads `name` through a shared reference, so it implements `Fn` (and transitively `FnMut`/`FnOnce`) — it can be called any number of times.
- `increment` mutates `count` through a captured `&mut`, so it implements `FnMut` (and `FnOnce`) but *not* `Fn` — calling it requires the closure binding itself to be `mut`.
- `consume` moves `text` out of its own captured storage (via `drop`), which can only happen once — so it implements only `FnOnce`. Trying to call it twice is a compile error.
- The trait is inferred from the *body*, not from `move`: `move` only changes capture-by-value vs. capture-by-reference, it says nothing about whether the closure is `Fn`/`FnMut`/`FnOnce`.

The signatures matter for the bound you should write on a generic function:

```rust
fn call_twice<F: Fn(i32) -> i32>(f: F, x: i32) -> i32 {
    f(x) + f(x)
}
```

- Use `Fn` bounds when your function needs to call the closure more than once.
- Use `FnMut` when the closure needs internal mutable state but you still call it repeatedly (e.g., a counter used inside `for_each`).
- Use `FnOnce` when you only ever call it a single time — this is the *most permissive* bound, since it accepts `Fn` and `FnMut` closures too, so prefer it as a function parameter bound whenever a single call is all you need.

### What are similar stuff to this?

- **Plain function pointers (`fn(i32) -> i32`)**: alike in being callable; differs because a bare `fn` pointer captures nothing and is a concrete, non-generic type, whereas `Fn`/`FnMut`/`FnOnce` are traits implemented by unique, often zero-sized, compiler-generated closure types; prefer `fn` pointers when you truly need no captures and want a stable ABI-friendly type (e.g., callback tables), closure traits when captures are needed.
- **`dyn Fn`/`dyn FnMut`/`dyn FnOnce` trait objects**: alike in referring to the same trait hierarchy; differs because `dyn Fn(...)` erases the concrete closure type behind a vtable, enabling heterogeneous storage (`Vec<Box<dyn Fn()>>`) at the cost of a dynamic dispatch and heap allocation (when boxed); prefer generics (`impl Fn`) for monomorphized, zero-cost call sites, `dyn` when you need to store different closures in one collection or return different closure types from different branches.
- **Manual structs implementing `Fn`-like behavior via a method (`Callable` trait pattern)**: alike in encapsulating "state + behavior"; differs because it's not compiler-sugar — you write the struct and its fields explicitly, and it doesn't compose with `Fn`-bound generic code unless you also implement the actual `Fn` traits (which currently requires nightly for user types, since `Fn::call` is unstable to implement); closures remain the idiomatic choice for ad hoc callable state on stable Rust.

## Capture modes

### What is it?

Capture mode is how a closure accesses each variable from its enclosing scope: by shared reference, by mutable reference, or by value (move). It solves the same problem ordinary borrowing solves — letting closures use outer variables without unnecessarily giving up ownership — but the compiler must *infer* the least-restrictive mode per variable, per closure.

### How it works?

The compiler inspects the closure body and picks the minimal capture mode needed for each variable independently:

```rust
fn main() {
    let data = vec![1, 2, 3];
    let read_only = || println!("{data:?}"); // captures `data` by shared reference (&Vec<i32>)
    read_only();
    read_only();
    println!("still usable: {data:?}"); // fine, only borrowed

    let mut counter = 0;
    let mut bump = || counter += 1; // captures `counter` by mutable reference (&mut i32)
    bump();
    bump();
    println!("counter = {counter}");
}
```

- `read_only` only needs `&Vec<i32>`, so it captures by reference — `data` remains usable in the enclosing function.
- `bump` needs `&mut i32`, so it captures `counter` by mutable reference — you cannot use `counter` directly while `bump` is alive (its borrow is live for as long as `bump` might be called again), and the *closure binding* itself must be declared `mut` to call it.
- Since Rust 2021, capturing is **disjoint per field**: closures can capture individual struct fields independently rather than the whole struct, so `|| println!("{}", s.field_a)` only borrows `s.field_a`, leaving `s.field_b` free for use elsewhere.
- This has one real edge-case consequence worth knowing about: if `s.field_b` implements `Drop`, a 2018-edition closure would capture the *whole* `s`, so `field_b` stays alive for as long as the closure does; a 2021-edition closure capturing only `field_a` no longer holds `field_b`, so `field_b` drops at the closure's enclosing scope end instead — potentially *earlier* than before. In practice this only bites code whose correctness depends on a field's destructor running at a specific time (rare, but the reason `cargo fix --edition` emits a lint asking you to add a dummy `let _ = &whole_struct;` if it detects the risk).

```rust
struct Loud(&'static str);
impl Drop for Loud {
    fn drop(&mut self) {
        println!("dropping {}", self.0);
    }
}

struct Bar { i: i32, foo: Loud }

fn main() {
    let bar = Bar { i: 1, foo: Loud("foo") };
    {
        // Body only touches `bar.i`, so 2021's disjoint capture takes only
        // that field (a `Copy` i32) — `bar.foo` is NOT moved into the closure.
        let c = move || println!("i = {}", bar.i);
        c();
        println!("end of inner block, dropping c (but not bar.foo!)");
    } // c drops here — no "dropping foo" printed yet, because bar.foo
      // still belongs to `bar`, not to `c`.
    println!("about to leave main");
} // bar.foo finally drops here, at the end of main — under 2018 rules,
  // the whole `bar` (including `foo`) would have been swept into the
  // closure, so `foo` would have dropped earlier, at the end of the
  // inner block instead.
```

```rust
struct Pair { a: String, b: String }

fn disjoint_capture_demo() {
    let pair = Pair { a: "left".into(), b: "right".into() };
    let use_a = || println!("{}", pair.a); // captures only `pair.a`
    println!("{}", pair.b); // fine even while `use_a` exists, thanks to disjoint capture
    use_a();
}
```

- Only `pair.a` is borrowed by `use_a`; `pair.b` remains freely accessible from the surrounding code.
- Under pre-2021 rules, the whole `pair` struct would have been captured, and the `println!("{}", pair.b)` line would still compile here (since it's just a read) but more complex mutation scenarios would have conflicted where 2021 edition doesn't.

### What are similar stuff to this?

- **`move` closures**: alike in being about how variables enter the closure; differs because `move` overrides inference and forces by-value capture for *every* used variable, rather than the compiler picking per-variable minimal modes; prefer default inference for short-lived closures used in the same scope, `move` when the closure must outlive the current scope (e.g., spawned threads, returned closures).
- **Ordinary function borrowing (`&T`/`&mut T` parameters)**: alike in expressing shared vs. exclusive access; differs because closure capture modes are inferred implicitly from usage inside the body, while function parameter borrow kinds are always written explicitly in the signature; both are governed by the same borrow-checker rules once desugared.
- **Rust 2018 (whole-variable) vs. 2021 (disjoint-field) capture**: alike in both being "automatic reference/move inference"; differs in *granularity* — 2018 captures the entire root variable even if only one field is used, 2021 captures only the fields actually touched; this is an edition-gated behavior change, not something you opt into per-closure.

## `move` closures

### What is it?

`move` is a keyword prefix (`move || ...`) that forces a closure to take ownership of every variable it uses from the environment, regardless of what the inferred minimal capture mode would otherwise be. It solves the lifetime problem of a closure needing to outlive the scope where it was created.

### How it works?

Without `move`, a closure capturing by reference is tied to the lifetime of the borrowed data. If the closure needs to be sent elsewhere — another thread, or returned out of the current function — those borrows would dangle. This is exactly the scenario the Book's own `thread::spawn` example uses to introduce `move` in the first place; the version below just makes explicit *why* the borrow would be rejected without it.

```rust
use std::thread;

fn spawn_worker() -> thread::JoinHandle<()> {
    let name = String::from("worker-1");
    thread::spawn(move || {
        println!("hello from {name}");
    })
}
```

- `thread::spawn` requires its closure to be `'static` (no borrowed data with a limited lifetime), because the spawned thread might outlive the calling function's stack frame.
- Without `move`, the closure would try to capture `name` by reference, and the compiler would reject it since `name` is dropped when `spawn_worker` returns, but the thread could still be running.
- `move` transfers ownership of `name` *into* the closure's own storage, so the closure carries its own copy of the data — no dangling reference is possible.

An important nuance: `move` affects **capture**, not the `Fn`/`FnMut`/`FnOnce` trait the closure implements.

```rust
fn main() {
    let text = String::from("hi");
    let printer = move || println!("{text}"); // moved capture, but only *reads* text
    printer(); // Fn — can be called repeatedly
    printer();
}
```

- Even though `text` is moved into `printer`, the closure body only reads it (via `println!`, which takes `&self`), so `printer` still implements `Fn` and can be called multiple times.
- If `Copy` types are captured with `move`, the original variable in the outer scope remains usable afterward (since a copy was made), unlike non-`Copy` types which become inaccessible outside the closure once moved in.

### What are similar stuff to this?

- **Default (non-`move`) capture**: alike in being the other end of the same mechanism; differs in ownership transfer — default capture borrows when possible, `move` never borrows if a move/copy is possible; prefer default for closures that stay within the enclosing scope's lifetime, `move` for anything crossing a scope boundary (threads, returned closures, async blocks stored elsewhere).
- **`Arc`/`Rc` cloning before `move`**: alike in solving the "closure needs to outlive its creator" problem; differs because cloning a reference-counted handle and moving *that* into the closure lets multiple closures share the underlying data, whereas plain `move` of a non-shared value gives exclusive ownership to one closure only; the common pattern is `let shared = Arc::clone(&data); move || { use shared }`.
- **`async move` blocks**: alike in the exact same "force ownership of captures" semantics; differs because it applies to `async {}` blocks (producing a `Future`) rather than closures producing a callable value; both exist for the same reason — the produced value (future or closure) may outlive the enclosing stack frame.

## Coercion to function pointers

### What is it?

A **non-capturing** closure (one that uses no variables from its environment) can coerce to a plain `fn` pointer type. This matters because it lets you pass closure-literal syntax anywhere a C-style function pointer is expected, without an explicit function definition.

### How it works?

The coercion only applies when the closure captures nothing — a captureless closure compiles down to essentially the same thing as a top-level `fn`, since there's no environment to carry.

```rust
fn apply(f: fn(i32) -> i32, x: i32) -> i32 {
    f(x)
}

fn main() {
    let double: fn(i32) -> i32 = |x| x * 2; // coerces: no captures
    println!("{}", apply(double, 21));
    println!("{}", apply(|x| x + 1, 41)); // closure literal coerces inline
}
```

- `|x| x * 2` captures nothing, so its unique compiler-generated closure type is coercible to `fn(i32) -> i32`, a concrete, non-generic function-pointer type.
- Once coerced, all the zero-cost-abstraction benefits of closures (potential inlining, unique types per closure) are gone — `fn` pointers are called through an actual pointer indirection, same as C function pointers.
- This coercion is why you can pass closure literals to APIs typed as `fn(...)  -> ...` (common in FFI-facing code or callback tables) as long as the closure captures nothing.

If the closure captures anything, the coercion is rejected, even for `Copy` captures:

```rust
fn main() {
    let step = 2;
    // let f: fn(i32) -> i32 = |x| x * step; // ERROR: closure captures `step`, cannot coerce to fn pointer
    let f: fn(i32) -> i32 = |x| x * 2; // fine, no capture
    println!("{}", f(10));
}
```

- Even though `step` is `Copy` and small, capturing it at all disqualifies the coercion — the closure type is no longer "no-environment," so it can't be represented as a bare pointer.
- If you need parameterized behavior through an `fn`-pointer-only API, you must bake the parameter into a distinct top-level `fn` or use generics/trait objects instead.

### What are similar stuff to this?

- **Generic `impl Fn(...)`/`F: Fn(...)` parameters**: alike in accepting closures; differs because generic bounds accept *any* closure (capturing or not) and get monomorphized per call site, while `fn` pointer parameters only accept non-capturing closures but give you a single, non-generic function; prefer generics for flexibility and performance, `fn` pointers for genuine function-pointer-table use cases (FFI, arrays of callbacks of one exact type).
- **`dyn Fn(...)` trait objects**: alike in being a single concrete type that can represent multiple different closures; differs because `dyn Fn` can hold *capturing* closures (it carries a vtable + boxed environment), whereas `fn` pointers cannot represent captures at all; prefer `dyn Fn` when you need captures but also need type erasure.
- **C function pointers (`extern "C" fn`)**: alike in being literally the same representation (a pointer to code, no environment); differs in calling convention annotation, relevant at the FFI boundary; a captureless Rust closure can coerce to `extern "C" fn(...)` too, which is exactly how you hand a Rust closure to a C callback API.

## Returning closures

### What is it?

Returning a closure from a function means the function's return type must express "some type that implements `Fn`/`FnMut`/`FnOnce`" without naming the actual (compiler-generated, unnameable) closure type. Rust offers two mechanisms: `impl Trait` in return position, and boxed trait objects.

### How it works?

Since each closure literal produces its own anonymous type, you can't write that type in a signature — you describe it by the trait it implements instead.

```rust
fn make_adder(step: i32) -> impl Fn(i32) -> i32 {
    move |x| x + step
}

fn main() {
    let add5 = make_adder(5);
    println!("{}", add5(10)); // 15
}
```

- `impl Fn(i32) -> i32` tells callers "you get *some* concrete type implementing `Fn(i32) -> i32`," without exposing which one — this is zero-cost: no heap allocation, no dynamic dispatch, the concrete type is monomorphized at compile time.
- `move` is required here because `step` is a parameter local to `make_adder`; without moving it into the closure, the closure would try to borrow a value that's about to go out of scope when the function returns.
- The limitation: `impl Trait` return types must resolve to exactly **one** concrete type per function — you can't conditionally return two different closure literals from different branches of an `if`/`else` with `impl Fn`, because each branch's closure is a distinct, unnameable type.

When you need to return different closures depending on a runtime condition, box them into a trait object:

```rust
fn make_op(add: bool) -> Box<dyn Fn(i32, i32) -> i32> {
    if add {
        Box::new(|a, b| a + b)
    } else {
        Box::new(|a, b| a - b)
    }
}

fn main() {
    let op = make_op(false);
    println!("{}", op(10, 3)); // 7
}
```

- `Box<dyn Fn(i32, i32) -> i32>` erases the concrete closure type behind a heap allocation and a vtable, so both branches can return *the same* boxed type even though the underlying closures are different.
- This costs an allocation and a dynamic dispatch per call, which `impl Trait` avoids — use `Box<dyn Fn>` only when type erasure is actually needed (multiple return paths, heterogeneous storage), not by default.

### What are similar stuff to this?

- **`impl Trait` in argument position**: alike in the same "trait, not concrete type" sugar; differs because in argument position it's just sugar for a generic parameter (monomorphized per caller), while in return position it commits the function to a single hidden concrete type; both avoid naming the closure type explicitly.
- **`Box<dyn Fn>` vs. generic `<F: Fn(...)>` type parameters**: alike in both accepting/returning arbitrary closures; differs in dispatch — generics are statically dispatched and inlined per instantiation, `dyn` is dynamically dispatched through a vtable; prefer generics for hot paths and when only one type is needed per call site, `dyn` for heterogeneous collections or multi-branch returns.
- **Function pointers (`fn(...) -> ...`) as return type**: alike in being nameable, concrete return types; differs because they only work for non-capturing closures (see coercion above), so they're far more restrictive than `impl Fn`/`Box<dyn Fn>`; use only when you know the closure(s) in question never capture anything.

## HRTB with closures

### What is it?

Higher-Ranked Trait Bounds (HRTB) are trait bounds that are universally quantified over a lifetime — written `for<'a> Fn(&'a T) -> U` — meaning the bound must hold *for every possible lifetime*, not just one specific lifetime chosen by the caller. This matters for closures because a closure that takes a reference argument is, by default, exactly this kind of "works for any lifetime" bound.

### How it works?

When you write a bound like `F: Fn(&i32) -> i32`, the compiler actually desugars this to `F: for<'a> Fn(&'a i32) -> i32` — the lifetime of the reference argument is higher-ranked (universally quantified) by default, because the trait itself doesn't carry a specific lifetime parameter for it.

```rust
fn apply_to_ref<F>(x: &i32, f: F) -> i32
where
    F: for<'a> Fn(&'a i32) -> i32,
{
    f(x)
}

fn main() {
    let x = 10;
    let result = apply_to_ref(&x, |n: &i32| *n * 2);
    println!("{result}");
}
```

- `for<'a> Fn(&'a i32) -> i32` says: "`f` must accept a reference of *any* lifetime `'a` and return an `i32`" — this is necessary because `apply_to_ref` is generic over the caller's borrow, and the closure must be usable no matter what that borrow's lifetime turns out to be.
- In this specific example you can actually omit the `for<'a>` and just write `F: Fn(&i32) -> i32` — the compiler infers the higher-ranked form automatically for `Fn`-family bounds with reference arguments. The explicit `for<'a>` syntax becomes necessary once lifetimes get more complex (e.g., relating a bound to another named lifetime elsewhere in the signature), or when writing this bound on a trait or type rather than a function.
- This is fundamentally different from a *single* named lifetime parameter (`fn apply_to_ref<'a, F: Fn(&'a i32) -> i32>(...)`), which would tie `F` to one specific lifetime chosen at the call site rather than letting it work for all of them — that version is strictly more restrictive and often fails to compile for closures that need to be called with multiple distinct short-lived borrows.

This next example is the same idea as `apply_to_ref` above, just with two reference arguments instead of one — here's the concrete failure mode HRTB avoids, a closure called with two *different*, non-overlapping short-lived borrows:

```rust
fn longest<'a>(f: impl for<'s> Fn(&'s str, &'s str) -> &'s str, a: &'a str, b: &'a str) -> &'a str {
    f(a, b)
}

fn main() {
    let s1 = String::from("hello");
    let s2 = String::from("world!");
    let result = longest(|x, y| if x.len() > y.len() { x } else { y }, &s1, &s2);
    println!("{result}");
}
```

- The closure passed in must work no matter what lifetime the two string references happen to have relative to each other — `for<'s>` captures "any single lifetime that both arguments share," which is exactly what a closure comparing two same-scope borrows needs.
- Without higher-ranking, you'd need to thread a specific lifetime parameter through the bound, which becomes unworkable once the closure is called multiple times with borrows of different, non-nested lifetimes within the same function.

### What are similar stuff to this?

- **Named-lifetime generic bounds (`fn f<'a, F: Fn(&'a T)>(...)`)**: alike in both constraining a closure's reference argument; differs because a named lifetime ties `F` to exactly one lifetime chosen by the caller/compiler at the call site, while `for<'a> Fn(&'a T)` requires `F` to work for *every* lifetime; prefer HRTB (the default, usually implicit) whenever the closure will be invoked with references of varying/unrelated lifetimes, named lifetimes only when you deliberately want to tie the closure to one specific borrow's lifetime.
- **HRTB on regular trait bounds (not just `Fn`)**: alike in the same `for<'a> Trait<'a>` syntax; differs because it's most visible with closures since `Fn`-family traits are the common case where you pass references without naming their lifetime, but the mechanism applies to any trait with a lifetime parameter; both use identical `for<'a>` syntax.
- **Generic type parameters**: alike in both being about "works for many things, not just one"; differs because ordinary generics (`fn f<T>(x: T)`) are chosen once per call site by the caller, while a higher-ranked lifetime is chosen internally by the callee, potentially differently, *each time the closure is invoked* within the same call — that's the whole distinction to remember; you don't need the term "rank-2 polymorphism" to use HRTB, just the fact that the lifetime varies per-call rather than per-call-site.
