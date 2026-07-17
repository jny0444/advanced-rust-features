# Advanced Pattern Matching

Rust's pattern matching is not just a `switch` statement with extra syntax — it is a full destructuring and binding language that shows up in `match`, `if let`, `while let`, `let`, function parameters, and `for` loops. This chapter goes deep on the mechanics: how patterns bind by reference vs. by value, how the compiler proves exhaustiveness, and the newer ergonomics like `let-else` and or-patterns.

## `ref` and `ref mut`

### What is it?

`ref` and `ref mut` are pattern-binding modifiers that bind a value **by reference** instead of moving or copying it out of the place being matched. They exist because a pattern binding's default mode depends on context, and sometimes you need to force a borrow explicitly instead of moving the matched value. Modern **match ergonomics** (see below) infer this automatically in most everyday code, so you'll rarely need to write `ref`/`ref mut` yourself — but understanding them explains the underlying binding mechanism that match ergonomics is quietly doing on your behalf.

### How it works?

When you write `let x = value`, `x` takes ownership. Inside a pattern, if the scrutinee is not itself a reference, a plain binding like `Some(x)` will **move** the inner value out. `ref`/`ref mut` change that binding to borrow instead:

```rust
struct Wrapper {
    data: String,
}

fn main() {
    let w = Wrapper { data: String::from("hello") };

    // Without `ref`, `d` would move `w.data` out of `w`, so we
    // couldn't use `w` afterward. `ref` borrows it instead.
    match w {
        Wrapper { ref data } => println!("data = {data}"),
    }

    println!("w.data is still usable: {}", w.data);
}
```

- `ref data` binds `data: &String` rather than `data: String`.
- Because it's a borrow, `w` remains valid after the match.
- `ref mut` is the mutable-borrow counterpart, giving `&mut T` inside the arm.

```rust
fn increment_all(values: &mut Vec<Option<i32>>) {
    for v in values.iter_mut() {
        if let Some(ref mut n) = v {
            *n += 1;
        }
    }
}
```

- `v` here is `&mut Option<i32>`, so matching against `Some(n)` without `ref mut` would try to move `n` out of a borrowed place — a compile error.
- `ref mut n` binds `n: &mut i32`, letting us mutate in place through `*n += 1`.
- In modern Rust, **match ergonomics** (stabilized in 2018) often make `ref`/`ref mut` unnecessary: matching `&mut Option<i32>` with `Some(n)` directly infers `n: &mut i32` automatically. You mainly need explicit `ref`/`ref mut` today when matching a *value* place (not already a reference) but you don't want to move out of it, or in older code predating match ergonomics.

### What are similar stuff to this?

- **Match ergonomics (default binding modes)**: alike in that both end up producing reference bindings; differs because match ergonomics infers the mode from the scrutinee's reference-ness automatically, while `ref`/`ref mut` force it explicitly on a non-reference scrutinee; prefer match ergonomics (just match on `&value` or `&mut value`) in new code, and reach for explicit `ref`/`ref mut` only when you need fine control over a specific binding while others in the same pattern move.
- **`&pattern` / `&mut pattern`**: alike in that both deal with references in patterns; differs because `&pat` *matches against* a reference type (destructuring through it), whereas `ref` *binds* a sub-part of a value as a reference; prefer `&pat` when the scrutinee is already `&T` and you want to peel the reference off, and `ref` when the scrutinee is `T` and you want to avoid moving a field.
- **`.as_ref()` / `.as_mut()`**: alike in that both convert an owned-ish value into a borrowed view without consuming it; differs because these are method calls on `Option`/`Result` (not pattern syntax) that return `Option<&T>`/`Option<&mut T>`; prefer them when you want to chain `.map()` or combinators instead of writing a `match`.

## `@` bindings

### What is it?

The `@` operator lets you bind a name to a value **while also** matching it against a sub-pattern (like a range or literal). It solves the problem of wanting both "does this value satisfy a shape/range check" and "give me the whole value under a name" in one pattern.

### How it works?

`name @ pattern` binds `name` to whatever the scrutinee is, provided it also matches `pattern`.

```rust
fn classify(n: i32) -> &'static str {
    match n {
        low @ i32::MIN..=-1 => {
            println!("negative value captured: {low}");
            "negative"
        }
        0 => "zero",
        mid @ 1..=9 => {
            println!("small positive: {mid}");
            "small"
        }
        _ => "large",
    }
}
```

- `low @ i32::MIN..=-1` matches any negative `i32` and binds the whole matched value to `low`, so you don't have to re-derive it inside the arm.
- Without `@`, you'd need `i32::MIN..=-1 => { let low = n; ... }`, duplicating the scrutinee name.
- `@` composes with enum variants too: `msg @ Message::Ping { .. }` binds the whole enum value even though the sub-pattern only inspects its discriminant/shape.

`@` also composes with struct patterns, letting you bind the whole struct while still checking specific fields: `pt @ Point { x: 0, y: 0 }` matches only when both fields are zero, and gives you `pt` as the whole struct — handy instead of matching field-by-field and reconstructing it if you need the struct whole.

### What are similar stuff to this?

- **Plain sub-patterns without `@`**: alike in that both test shape/ranges; differs because without `@` you lose access to the whole matched value inside the arm; prefer plain patterns when you only need the parts, `@` when you need the whole thing too.
- **Guards (`if` clauses)**: alike in that both add extra conditions to an arm; differs because guards are arbitrary boolean expressions evaluated after a successful pattern match, while `@` is part of the pattern-matching machinery itself and participates in exhaustiveness; prefer `@` for range/literal capture, guards for cross-binding conditions (e.g., comparing two bound variables).
- **Binding modes in nested enums**: alike in that both are about capturing structure; differs because `@` explicitly names an intermediate node in the pattern tree, while ordinary nested patterns only name the leaves; use `@` whenever an interior node (not just leaves) needs a name.

## Match guards

### What is it?

A match guard is an `if condition` clause attached to a `match` arm, evaluated only if the pattern itself matches. It solves the problem of patterns being purely structural — guards let you add arbitrary runtime logic (including comparisons between bindings) that patterns alone cannot express.

### How it works?

The guard runs after the pattern matches but before the arm's body executes; if the guard is `false`, matching falls through to the next arm.

```rust
fn compare(a: i32, b: i32) -> &'static str {
    match (a, b) {
        (x, y) if x == y => "equal",
        (x, y) if x > y => "first is larger",
        _ => "second is larger",
    }
}
```

- The tuple pattern `(x, y)` matches unconditionally; the guard then decides which arm's *body* actually runs.
- Guards can reference any bindings introduced earlier in the same pattern, including ones from `@` or nested destructuring.
- **Exhaustiveness danger**: the compiler cannot prove a guard is exhaustive, so `match` still requires a catch-all (`_`) even if your guards logically cover every case — the compiler doesn't reason about guard logic, only pattern shape.
- Guards compose with or-patterns too: in `(x, y) | (y, x) if x > y`, the guard applies to *both* alternatives, which compiles because both alternatives bind the same names (`x`, `y`); binding different variable sets across alternatives would be a compile error.

### What are similar stuff to this?

- **`@` bindings**: alike in that both refine what a plain structural pattern would match; differs because `@` is still part of pattern matching (participates in exhaustiveness, only compares/ranges), while guards are full boolean expressions evaluated separately; prefer `@` for simple range capture, guards for anything needing computation or cross-field comparison.
- **Filtering after the match (early `return`/`continue` inside the arm body)**: alike in achieving conditional logic; differs because that happens *inside* the arm after commit, whereas a guard can reject the arm and let matching continue to try other arms; prefer guards when you want fallthrough behavior, in-body checks when the arm is already the only sensible choice.
- **`matches!` macro with a guard-like expression**: alike in reusing pattern+condition; differs because `matches!(expr, pattern if cond)` produces a `bool` for use in an ordinary `if`, not a full `match` arm; prefer `matches!` for one-off boolean checks, guards inside `match` when you need to branch to different code per case.

## Exhaustiveness

### What is it?

Exhaustiveness checking is the compiler's guarantee that a `match` covers every possible value of the scrutinee's type. It solves the "forgot a case" class of bugs at compile time rather than at runtime — there's no way to ship a `match` that silently does nothing for an unhandled variant.

### How it works?

The compiler performs exhaustiveness analysis over the pattern's type structure — enum variants, struct shapes, ranges over integers, and combinations thereof.

```rust
enum Shape {
    Circle { radius: f64 },
    Square { side: f64 },
    Triangle { base: f64, height: f64 },
}

fn area(s: Shape) -> f64 {
    match s {
        Shape::Circle { radius } => std::f64::consts::PI * radius * radius,
        Shape::Square { side } => side * side,
        Shape::Triangle { base, height } => 0.5 * base * height,
        // No `_` arm needed — every variant is covered.
    }
}
```

- If you later add a `Shape::Rectangle` variant, every `match` on `Shape` without a wildcard arm becomes a compile error until updated — this is the main payoff: refactors can't silently skip new cases. The actual compiler error looks like this:

```text
error[E0004]: non-exhaustive patterns: `Shape::Rectangle { .. }` not covered
  --> src/main.rs:9:11
   |
9  |     match s {
   |           ^ pattern `Shape::Rectangle { .. }` not covered
   |
note: `Shape` defined here
help: ensure that all possible cases are being handled by adding a match arm with a wildcard pattern or an explicit pattern as shown
```

- Adding a wildcard `_ => ...` opts back out of that safety net for future variants, so it's a deliberate trade-off between flexibility and refactor-safety.
- `#[non_exhaustive]` on an enum forces downstream crates to always include a wildcard arm, so the library author can add variants later without breaking semver for consumers.

Exhaustiveness also applies to integers and other range-like types via range patterns: `match b { 0 => .., 1..=127 => .., 128..=255 => .. }` over a `u8` needs no wildcard because those three arms together cover all 256 possible values — the compiler computes coverage over the type's full value range, and leaving even one value uncovered is a hard error, not a warning.

### What are similar stuff to this?

- **`if`/`else if` chains**: alike in branching on conditions; differs because the compiler does not verify that an `if`/`else` chain covers every possible input — there's no structural exhaustiveness check; prefer `match` whenever the domain is a closed enum/range and you want the compiler's safety net.
- **`#[non_exhaustive]`**: alike in interacting with exhaustiveness; differs because it's an attribute on the *type definition* that changes what counts as exhaustive for external crates, not a matching construct itself; use it when publishing a library enum/struct you expect to extend later.
- **`unreachable!()` in a wildcard arm**: alike in "handling" the catch-all case; differs because it's a runtime panic path rather than a compile-time guarantee — it documents *your* belief that a case is impossible, but the compiler doesn't verify that belief the way it verifies true exhaustiveness; use it when you've manually reasoned a case away (e.g., after validation) but the type system can't express that invariant.

## Or-patterns

### What is it?

Or-patterns (`pat1 | pat2 | pat3`) let a single match arm accept multiple alternative shapes. They solve the duplication problem of writing the same arm body multiple times for related patterns.

### How it works?

The `|` combinator can appear at the top level of a `match` arm, or nested inside other patterns (stabilized as "nested or-patterns" in Rust 2021).

```rust
enum Direction {
    North,
    South,
    East,
    West,
}

fn is_vertical(d: Direction) -> bool {
    match d {
        Direction::North | Direction::South => true,
        Direction::East | Direction::West => false,
    }
}
```

- Both `Direction::North` and `Direction::South` share one arm body — no duplicated `=> true` lines.
- Every alternative in an or-pattern must bind the same set of variable names with the same types (as shown earlier with guards), otherwise the compiler rejects it.

Or-patterns nest inside other patterns too, which is where they get genuinely powerful:

```rust
enum Shape {
    Rect { w: u32, h: u32 },
    Circle { r: u32 },
}

fn is_degenerate(s: Shape) -> bool {
    match s {
        Shape::Rect { w: 0, .. } | Shape::Rect { h: 0, .. } | Shape::Circle { r: 0 } => true,
        _ => false,
    }
}
```

- Each alternative can be a differently-shaped sub-pattern of the *same* enum or even structurally unrelated types, as long as they type-check against the scrutinee.
- `..` fills in "don't care" for the remaining fields, keeping each alternative focused on the field it's testing.
- Or-patterns also work in `if let`, `while let`, and function parameters: `fn f(Some(1) | Some(2): Option<i32>)`-style patterns are valid wherever a pattern is.

### What are similar stuff to this?

- **Range patterns (`1..=5`)**: alike in expressing "one of several values" compactly; differs because ranges only work for ordered/steppable types and represent a contiguous span, while `|` can combine arbitrary, non-contiguous, differently-shaped patterns; prefer ranges for contiguous numeric spans, `|` for a discrete enumerated set or heterogeneous shapes.
- **Multiple `match` arms with identical bodies**: alike in the observable behavior; differs because that duplicates the arm body in source, which drifts when one copy is edited and not the other; prefer or-patterns whenever bodies would otherwise be textually identical.
- **`matches!(x, a | b | c)`**: alike in reusing the same `|` syntax; differs because `matches!` collapses the whole thing to a `bool` for use outside of `match`; prefer `matches!` for a quick predicate, or-patterns inside `match` when you need arm-specific behavior beyond true/false.

## Matching references

### What is it?

Matching references is about how patterns behave when the scrutinee is `&T` or `&mut T` rather than `T` directly — governed by **match ergonomics**, which let you write patterns that look like they're for `T` even when matching through a reference.

### How it works?

Before match ergonomics (pre-2018), matching a `&Option<T>` required explicit `&` patterns or `.as_ref()`. Today, the compiler tracks a "default binding mode" that automatically adjusts:

```rust
fn print_lengths(strings: &[String]) {
    for s in strings {
        // `s` here is `&String` because iterating `&[String]` yields `&String`.
        match s {
            s if s.is_empty() => println!("(empty)"),
            s => println!("{} chars", s.len()),
        }
    }
}
```

- `s` in each arm binds as `&String`, matching the reference-ness of the scrutinee, without writing `&s` anywhere.
- Match ergonomics propagates through nested structures too: matching `&Some(x)` against `Some(x)` binds `x: &T`, not `T`.

Explicit reference patterns are still useful when you want to peel a reference off directly rather than let ergonomics infer it: writing `&(x, y)` against a `&(i32, i32)` scrutinee destructures through the reference explicitly, binding `x`/`y` as plain, copied `i32` values rather than `&i32`. This style was mandatory before match ergonomics; today it's a matter of taste — some codebases prefer explicit `&pat` for clarity about what's being copied vs. borrowed.

### What are similar stuff to this?

- **`.copied()` / `.cloned()` on iterators**: alike in converting references to owned values; differs because these are iterator adapter methods, not pattern constructs, and apply uniformly to every item rather than per-arm; prefer them in iterator chains, reference patterns in `match`/`if let` when logic differs per shape.
- **`ref`/`ref mut` bindings**: alike in producing reference bindings; differs because `ref` forces a reference binding on a non-reference scrutinee, while matching references is about how patterns interact with a scrutinee that's *already* a reference; the two often compose (e.g., `&mut` scrutinee plus `ref mut` deep inside a moved-through struct).
- **Deref coercion**: alike in "seeing through" indirection; differs because deref coercion is a type-coercion rule for method calls and function arguments, not a pattern-matching feature; both let you write code "as if" the indirection weren't there, but at different layers of the language.

## `if let` and `while let`

### What is it?

`if let` and `while let` are conditional forms of pattern matching for when you only care about **one** pattern matching (plus an optional `else`), rather than exhaustively handling every case like `match`. They solve the verbosity of writing a full `match` with a `_ => {}` no-op arm just to test one shape.

### How it works?

`if let PATTERN = EXPR { ... } else { ... }` runs the block only if `EXPR` matches `PATTERN`, binding any variables from the pattern inside that block.

```rust
fn process(input: Option<i32>) {
    if let Some(n) = input {
        println!("got {n}");
    } else {
        println!("nothing to process");
    }
}
```

- Equivalent to `match input { Some(n) => {...}, _ => {...} }`, but reads more directly as "if this matches."
- `if let` chains can use `else if let` for multiple alternative patterns, and Rust 2024 introduced **`if let` chains** (`if let Some(a) = x && let Some(b) = y`) though that's edition-gated and still stabilizing — the 2021-safe equivalent is nested `if let`. This is an optional refinement, not something you need to know to read or write the rest of this book — nested `if let` covers every example here.

`while let` repeats a block as long as a pattern keeps matching — the classic use is draining an iterator or queue manually:

```rust
fn drain_stack(stack: &mut Vec<i32>) {
    while let Some(top) = stack.pop() {
        println!("popped {top}");
    }
}
```

- Each iteration calls `stack.pop()`, and the loop exits the moment it returns `None` instead of `Some(_)`.
- This is exactly how `Iterator`'s `next()`-based loops work under the hood — `while let Some(x) = iter.next()` is what a `for` loop desugars to.

### What are similar stuff to this?

- **`match` with a no-op wildcard arm**: alike in testing a single pattern; differs because `match` is exhaustive by construction (forcing you to write the `_` arm) while `if let` has no such requirement and reads more intentionally for the "one case matters" scenario; prefer `if let` for single-pattern checks, `match` when there are several meaningfully different cases.
- **`let-else`**: alike in testing one pattern against one expression; differs because `let-else` is for the "match or diverge" case (binding into the *outer* scope), while `if let` binds only inside its own block; prefer `let-else` when you want the happy-path binding to flow into the rest of the function without extra nesting.
- **`Option::map`/`and_then` combinators**: alike in handling the `Some`/`None` (or `Ok`/`Err`) cases functionally; differs because combinators are expression-oriented and compose without explicit control flow, while `if let`/`while let` are statement-level control flow; prefer combinators for short transformations, `if let`/`while let` when the branches have substantially different side effects or when looping.

## `let-else`

### What is it?

`let-else` (stabilized in Rust 1.65) is a pattern that binds variables from a successful match directly into the **enclosing scope**, and requires the `else` branch to diverge (`return`, `break`, `continue`, `panic!`, etc.) if the match fails. It solves the "arrow anti-pattern" of deeply nested `if let` chains just to unwrap several `Option`s in sequence.

### How it works?

```rust
fn parse_pair(input: &str) -> Option<(i32, i32)> {
    let mut parts = input.split(',');

    let Some(a_str) = parts.next() else {
        return None;
    };
    let Some(b_str) = parts.next() else {
        return None;
    };

    let Ok(a) = a_str.trim().parse::<i32>() else {
        return None;
    };
    let Ok(b) = b_str.trim().parse::<i32>() else {
        return None;
    };

    Some((a, b))
}
```

- Each `let ... else` either binds `a_str`/`b_str`/`a`/`b` into the function's scope and continues, or runs the `else` block, which **must** diverge — the compiler rejects an `else` block that falls through, since otherwise `a`/`b` wouldn't exist for the code after it.
- Compare this to the equivalent nested `if let Some(a_str) = ... { if let Some(b_str) = ... { ... } }` — `let-else` avoids one indentation level per unwrap, keeping the "happy path" flat.
- This is exactly the shape most early-return validation code wants: extract-or-bail, repeated several times.

### What are similar stuff to this?

- **`?` operator**: alike in "extract or bail early"; differs because `?` only works with `Try`-implementing types (`Option`, `Result`, and custom types via the `Try` trait) and always propagates the failure value outward, while `let-else` works with *any* pattern and lets you run arbitrary divergent code (custom error construction, logging, `panic!`, `continue` in a loop); prefer `?` for straightforward propagation, `let-else` when the failure path needs custom logic or the pattern isn't `Option`/`Result`.
- **`if let ... else { return }`**: alike in achieving the same net effect for the `Option`/`Result` case; differs because `let-else` binds into the outer scope directly with no nested block, which is why it was added despite being expressible with `if let`; prefer `let-else` for readability once you have more than one such unwrap in a row.
- **`.expect()`/`.unwrap()`**: alike in "give me the value or stop"; differs because these always panic on failure with no custom control flow, whereas `let-else`'s `else` branch can do anything divergent; prefer `unwrap`/`expect` for prototypes or truly-impossible failure cases, `let-else` for real control flow in production code.

## Destructuring

### What is it?

Destructuring is decomposing a compound value (tuple, struct, array, slice, or nested combinations) into its constituent parts in a single binding step. It solves the tedium of writing `let x = value.0; let y = value.1;`-style field-by-field extraction.

### How it works?

Any pattern position — `let`, function parameters, `match` arms, closure parameters — can destructure.

```rust
struct Point3D { x: f64, y: f64, z: f64 }

fn magnitude(Point3D { x, y, z }: &Point3D) -> f64 {
    (x * x + y * y + z * z).sqrt()
}

fn main() {
    let p = Point3D { x: 1.0, y: 2.0, z: 2.0 };
    println!("{}", magnitude(&p));

    // Tuple and array destructuring:
    let (a, b, c) = (1, 2, 3);
    let [first, .., last] = [10, 20, 30, 40, 50];
    println!("{a} {b} {c}, first={first} last={last}");
}
```

- Destructuring directly in a function parameter (`Point3D { x, y, z }: &Point3D`) avoids a separate `let` statement inside the body entirely — but note the fields bind as `&f64` here due to match ergonomics, since the parameter type is `&Point3D`.
- Array patterns support `..` as a "rest" marker (`[first, .., last]`) to skip an unknown number of middle elements — this requires a fixed-size array; slices need `[first, rest @ ..]` to capture the rest as a sub-slice.
- Struct destructuring can rename fields (`Point3D { x: px, y: py, .. }`) and use `..` to ignore remaining fields you don't care about.

Nested destructuring composes arbitrarily deep:

```rust
enum Event {
    Click { position: (i32, i32), button: u8 },
    Key(char),
}

fn handle(e: Event) {
    match e {
        Event::Click { position: (x, y), button: 0 } => {
            println!("left click at ({x}, {y})")
        }
        Event::Click { position, .. } => println!("other click at {position:?}"),
        Event::Key(c) => println!("key: {c}"),
    }
}
```

- `position: (x, y)` destructures the tuple field one level deeper than the struct-variant pattern itself, all in one pattern.
- `button: 0` combines destructuring with a literal match, narrowing to left-clicks specifically before falling back to the general `Click` case.

### What are similar stuff to this?

- **Field-access chains (`value.field.0`)**: alike in reaching the same underlying data; differs because destructuring binds independent local names in one step and works uniformly across `let`, function params, and `match`, while field access re-navigates the structure at every use site; prefer destructuring when you'll use several parts repeatedly, field access for a single one-off read.
- **Tuple struct / newtype unwrapping (`let Wrapper(inner) = w;`)**: alike in being a special case of struct destructuring; differs only in that tuple structs use positional patterns (`Wrapper(inner)`) instead of named-field patterns; conceptually the same mechanism, just different struct kinds.
- **Slice patterns with `..`**: alike in destructuring a sequence; differs from fixed-size array patterns because slices have a runtime-known length, so `..` must appear as `rest @ ..` (capturing a sub-slice) rather than skipping a statically-known number of elements; prefer slice patterns for `&[T]`/`Vec<T>` data, array patterns when the length is part of the type (`[T; N]`).
