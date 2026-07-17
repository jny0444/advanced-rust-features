# Async/Await

> **Chapter-order note:** this chapter assumes you've already read Futures and Poll (the `Future` trait, `poll`, `Waker`) and Pin and Unpin. From Pin, you only need one takeaway here: an `async fn`'s compiler-generated state machine is often self-referential, so it's pinned and immovable once polling starts — you don't need the mechanics of `Pin<P>`, projections, or `PhantomPinned` to follow this chapter, just the intuition "it can't move, and that's why it's safe."

## `async fn` as a Compiler-Generated State Machine

### What is it?

`async fn` is syntax that lets you write asynchronous code that *reads* like ordinary sequential code, while the compiler transforms it behind the scenes into a state machine implementing the `Future` trait from the previous chapter. Nothing about `async`/`.await` is magic at the language-semantics level — it's a desugaring. Understanding that desugaring is the single most useful mental model for debugging async code, because it explains borrow errors, `Send` bounds, and performance characteristics that otherwise look mysterious.

### How it works?

1. Every `async fn` compiles to a regular function that, instead of running its body immediately, constructs and returns an anonymous, compiler-generated struct implementing `Future`.
2. That struct's fields are, roughly: every local variable that's still alive across at least one `.await` point, plus an internal enum discriminant tracking "which suspension point am I resuming from."
3. Calling the `async fn` does **no work** — it just builds this struct. Work only happens when something calls `.poll()` on it (directly, or indirectly via `.await`ing it inside another `async fn`, or handing it to an executor via `spawn`).
4. Each `.await` point becomes a state/branch in the generated `poll` method: resume into the right state, poll the awaited sub-future, and either continue to the next state (if it was `Ready`) or return `Pending` (propagating the sub-future's waker registration transparently).

```rust
async fn fetch_and_double(id: u32) -> u32 {
    let value = fetch_value(id).await; // suspension point 1
    let doubled = value * 2;
    log_result(doubled).await;         // suspension point 2
    doubled
}

async fn fetch_value(_id: u32) -> u32 { 21 }
async fn log_result(_value: u32) {}
```

- Conceptually, `fetch_and_double` desugars to something like a struct with fields `{ id: u32, state: State, value: Option<u32> }`, where `State` is an enum with a variant per suspension point (`Start`, `AwaitingFetch`, `AwaitingLog`, `Done`), and a hand-written `poll` matching on `state` and falling through each stage.
- `value` must be stored as a field because it's a local variable that's still needed *after* the second `.await` — this is exactly the kind of "reference/data that survives a suspension point" situation that makes these generated structs potentially self-referential, and is the entire reason `Future::poll` takes `Pin<&mut Self>` (see the Pin/Unpin chapter).
- Calling `fetch_and_double(5)` alone does nothing observable — no `fetch_value` call happens, no logging — until the returned future is actually polled (typically via `.await` from a caller, ultimately bottoming out at something an executor drives).

### What are similar stuff to this?

- **Generators/coroutines** (as in Python, JS, or Rust's experimental `generator` feature): the same core transformation — a function body split into resumable segments around suspension points — `async fn` is essentially a generator specialized to always yield exactly through the `Future` protocol.
- **Manually implementing `Future`** (previous chapter): `async fn` is precisely a code-generation shortcut for what you'd otherwise hand-write as a `poll` method and an explicit state enum; understanding one deeply explains the other.
- **CPS (continuation-passing style) transforms**: a classical compiler technique for turning sequential code into resumable pieces, conceptually related to what the state-machine desugaring achieves, though the compiler doesn't literally implement it via closures/continuations — it's a direct enum-based state machine for efficiency.

## Suspension Points (`.await`)

### What is it?

A suspension point is anywhere an `async fn`'s execution can pause and hand control back to whatever is driving it, resuming later from exactly that spot. In today's Rust, the *only* way to create a suspension point is the `.await` operator applied to a value implementing `IntoFuture` (which includes every `Future`). Nothing else in an `async fn` body can suspend — a long, blocking, synchronous computation with no `.await` in it will run to completion in one go, monopolizing whatever thread is polling it.

### How it works?

1. `expr.await` desugars (conceptually) to: poll the future produced by `expr`; if `Ready(v)`, the whole `.await` expression evaluates to `v` and execution continues in the same poll call; if `Pending`, immediately return `Poll::Pending` from the *enclosing* `async fn`'s generated `poll`, remembering exactly where to resume.
2. Because suspension only happens at explicit `.await` points, async Rust is **cooperatively scheduled**: a task voluntarily yields control only where the code says so, never being preempted mid-statement by the runtime the way an OS thread can be preempted by the scheduler at any instruction.
3. This has a direct, practical consequence: a CPU-heavy loop with no `.await` inside an async task will starve every other task sharing that executor thread, because nothing forces it to yield. This is a common real-world async footgun, not a rare edge case.
4. `.await` can only be used directly inside an `async fn` or `async` block — using it in a plain synchronous function is a compile error, since there's no generated state machine to suspend.

```rust
async fn cooperative_example() {
    for i in 0..3 {
        do_some_io(i).await; // yields here — other tasks get a chance to run
    }
}

async fn greedy_example() {
    // No .await anywhere in this loop: on a single-threaded executor,
    // this blocks every other task until it finishes, however long that takes.
    let mut total = 0u64;
    for i in 0..1_000_000_000u64 {
        total = total.wrapping_add(i);
    }
    println!("{total}");
}

async fn do_some_io(_i: i32) {}
```

- `cooperative_example` yields at every iteration's `.await`, letting the executor interleave other tasks between iterations — this is what makes many tasks share a small thread pool efficiently.
- `greedy_example` is a real anti-pattern: heavy CPU work belongs either broken up with periodic yields (`tokio::task::yield_now().await`, conceptually) or moved to a dedicated blocking thread (`spawn_blocking`, covered in the Async Runtimes chapter) — never left to run uninterrupted inside a cooperatively-scheduled task pool.
- The compiler enforces the "await only inside async context" rule purely syntactically; it has nothing to do with whether suspension would actually occur at runtime.

### What are similar stuff to this?

- **OS thread preemption**: the mechanism `thread::spawn`-based concurrency relies on instead — the OS scheduler can interrupt a thread at (almost) any point, so a CPU-heavy loop on one OS thread doesn't starve *other OS threads* the way it starves other tasks on a shared async executor thread; this is the central trade-off between "many cheap cooperative tasks" and "fewer, preemptively-scheduled OS threads."
- **`yield` in generators**: the direct syntactic cousin — both mark "pause here, resume later from this exact point"; `.await` is specifically a `yield`-like point that's also tied to polling a sub-future, rather than yielding an arbitrary value.
- **Explicit yielding (`yield_now`)**: a library-level suspension point with no actual work attached — it always returns `Pending` once, immediately followed by being ready again, purely to give other tasks a scheduling turn; useful exactly when you have a genuinely long CPU-bound stretch you can't easily avoid inside async code.

## Cancellation

### What is it?

Cancellation in async Rust is not a special API or signal — it is simply **dropping the future**. Because a future does nothing unless polled, and holds all its suspended state as ordinary struct fields, dropping it at any point (mid-suspension, between `.await`s, wherever) is both sufficient and sound to stop the operation: the struct's `Drop` impl (auto-generated, running the `Drop` of whichever local variables are currently live in that state) runs, and no more polling ever happens. This is elegant and dangerous in equal measure — elegant because cancellation composes for free with ordinary ownership and scope, dangerous because it means an operation can be abandoned at literally *any* suspension point, and code must be written to tolerate that.

### How it works?

1. Every `.await` point is a place where, if the *outer* future gets dropped before this one resumes, execution simply never continues past that point — there is no "cancellation exception" thrown into the middle of the async function; the state machine's `poll` method is just never called again, and then the whole thing (including any partially-completed sub-futures) is dropped.
2. This means an `async fn` can be interrupted **between any two statements** that are separated by an `.await` — a much finer granularity than, say, a thread that only checks a cancellation flag at specific points.
3. Combinators expose this directly: `tokio::select!` (conceptually) races several futures and, the instant one completes, drops all the others — mid-flight, wherever they happened to be suspended. Timeouts (`.timeout(duration)`, conceptually) are implemented the same way: race the real future against a timer future, and whichever resolves first causes the other to be dropped.
4. Because cancellation is just `Drop`, anything that needs to run on cancellation (releasing a lock, rolling back a partial write, decrementing a counter) belongs in that type's `Drop` impl — exactly the same RAII discipline used everywhere else in Rust, not a separate "on-cancel" callback mechanism.

```rust
struct GuardedResource {
    name: String,
}

impl Drop for GuardedResource {
    fn drop(&mut self) {
        println!("releasing {}", self.name);
    }
}

async fn do_work_with_cleanup() {
    let _guard = GuardedResource { name: "connection".into() };
    step_one().await;
    // If the future returned by `do_work_with_cleanup` is dropped while
    // suspended at the .await above, `_guard`'s Drop still runs — cleanup
    // is guaranteed regardless of where cancellation happens.
    step_two().await;
}

async fn step_one() {}
async fn step_two() {}
```

- `_guard`'s `Drop` fires whether `do_work_with_cleanup`'s future runs to completion normally *or* gets dropped mid-suspension at either `.await` — this uniformity is precisely why RAII and async cancellation combine so well in Rust.
- **Footgun, not UB**: cancellation being "just drop" means an operation can be torn down in the middle of a logical multi-step sequence (e.g., after step one of a two-phase commit but before step two) — this is memory-safe (no UB), but it is very possible to leave *external* state (a database row, a file, a remote server) in an inconsistent half-done condition if the code wasn't written with cancellation-safety in mind.
- Cancellation-safety is a real design discipline in async codebases: operations that mutate shared external state across multiple `.await` points often need explicit compensation/rollback logic, or need to be restructured so a partial cancellation can't leave things inconsistent — the language gives you the mechanism (Drop) but not a guarantee that any given piece of code correctly uses it.

### What are similar stuff to this?

- **RAII / `Drop` for threads**: threads have no equivalent built-in cancellation at all — `JoinHandle` has no `.cancel()`; you must build your own cooperative cancellation with a flag or channel. Async's drop-to-cancel is strictly more powerful (finer granularity, automatic) but that power is exactly what makes cancellation-safety a design concern unique to async code.
- **C#/JS cancellation tokens**: an explicit, opt-in cancellation mechanism you have to check periodically — contrasts with Rust's implicit, always-available drop-based cancellation; Rust's approach needs no cooperation from the awaited code to be *interruptible*, but does need cooperation to be *safe to interrupt at every point*.
- **Structured concurrency (`select!`, scoped task groups)**: cancellation composes naturally with structured concurrency patterns — "run these three requests, take the first that succeeds, cancel the rest" is a two-line `select!` precisely because dropping the losing futures is the entire cancellation mechanism.

## `async fn` vs. `impl Future`

### What is it?

Every `async fn foo(...) -> T` is exactly equivalent, from the caller's perspective, to a plain function `fn foo(...) -> impl Future<Output = T>` — the two are interchangeable ways of expressing the same signature, differing only in *how you write the body*. `async fn` gives you the ergonomic sequential syntax with `.await`; hand-writing `impl Future` (or returning a concrete named future type) gives you direct, manual control over the state machine, at the cost of significantly more boilerplate.

### How it works?

1. `async fn` bodies use `.await` and ordinary control flow; the compiler builds the state machine and its `Future` impl for you.
2. `fn foo() -> impl Future<Output = T>` bodies must construct and return some concrete type that implements `Future` — often by calling combinator functions (`async {}` blocks, `.map()`, `.then()`) rather than hand-writing a `poll` method, since hand-writing one is verbose (as seen in the previous chapter).
3. A key practical difference: with `async fn`, the *entire* body's borrows and lifetimes flow automatically into the generated future's fields, correctly capturing everything needed to resume at any suspension point — with manual `impl Future`, you must design that struct and its lifetime relationships yourself.
4. `async fn` in a **trait** has historically been more restricted than free functions (it desugars to a hidden associated type the trait couldn't previously express in stable Rust); Rust 1.75+ stabilized `async fn` directly in traits for the common cases, though some advanced scenarios (dyn-compatibility, added flexibility over the hidden future type) still push people toward the `-> impl Future<Output = T> + Send` spelling or the `async-trait` crate's macro-based approach for full control.

```rust
use std::future::Future;

// Idiomatic, ergonomic version.
async fn add_async(a: i32, b: i32) -> i32 {
    a + b
}

// Exactly equivalent signature, written by directly returning a future
// built from an async block rather than using `async fn` sugar.
fn add_impl_future(a: i32, b: i32) -> impl Future<Output = i32> {
    async move { a + b }
}
```

- Both functions have effectively the same external signature and calling convention (`.await` either one to get an `i32`) — callers cannot tell which style produced the future.
- `add_impl_future` still uses an `async move {}` block internally — you rarely hand-write a `poll` method from scratch in application code; the `impl Future` return type is usually paired with an `async` block or an existing combinator, not a manual state machine, unless you're building a library-level primitive.
- One place the distinction matters in practice: `-> impl Future<Output = T> + Send` lets you explicitly spell out an additional bound (`Send`) on the returned future's type, which is occasionally necessary to satisfy a caller's requirements (e.g., a multi-threaded executor's `spawn`) in situations where the plain `async fn` sugar doesn't give you a place to write that bound directly on the return type.

### What are similar stuff to this?

- **`-> impl Iterator<Item = T>` vs. hand-implementing `Iterator`**: the exact same ergonomic trade-off in the synchronous world — `impl Trait` return position hides the concrete type while sparing you from writing the full trait implementation by hand, in both the futures and iterators cases.
- **Boxed futures (`Pin<Box<dyn Future<Output = T> + Send>>`)**: needed when you must erase the concrete future type entirely (e.g., returning different concrete `async fn` types from different branches of an `if`, or storing heterogeneous futures in a collection) — `impl Future` alone requires a single, uniform concrete type per function, while `Box<dyn Future<...>>` accepts any of them at the cost of a heap allocation and dynamic dispatch.
- **`async-trait` crate (conceptually)**: a macro that rewrites `async fn` in a trait into a `-> Pin<Box<dyn Future<...> + Send>>` signature automatically, historically used to work around trait-`async fn` limitations before native support landed; still relevant for full `dyn`-compatibility or when you need to box regardless.

## `Send` Bounds on `async fn` and Their Generated Futures

### What is it?
Whether the future an `async fn` produces implements `Send` is not something you declare directly on the function — it's *derived*, entirely automatically, from whether every type held across an `.await` point inside the function body is itself `Send`. This matters enormously in practice because most multi-threaded executors' `spawn` requires `F: Future + Send + 'static`, so a non-`Send` future simply cannot be spawned onto them — and the error you get when this happens is often confusing, pointing at a `.await` line rather than at the actual non-`Send` value.

### How it works?

Recall from the previous chapter: the compiler generates a struct holding every local variable still alive across a suspension point. That struct's `Send`-ness is computed the same way any ordinary struct's is — by checking whether *every field* is `Send`. If even one local you happen to hold across an `.await` is `!Send` (most commonly `Rc<T>`, `RefCell<T>`'s guard, or a `MutexGuard` from `std::sync::Mutex` held across an await point), the entire generated future becomes `!Send`.

```rust
use std::rc::Rc;

async fn not_send_across_await() {
    let data = Rc::new(42); // Rc is !Send
    some_async_step().await; // `data` is still alive here — it's used below
    println!("{}", data);   // so it's captured in the generated struct,
                              // making the whole future !Send
}

async fn send_ok() {
    {
        let data = Rc::new(42);
        println!("{}", data);
    } // `data` is dropped here, BEFORE the await point below
    some_async_step().await; // nothing !Send is alive across this point
}

async fn some_async_step() {}
```

- `not_send_across_await`'s generated future holds an `Rc<i32>` as one of its fields (because `data` is used both before *and* after the `.await`), and since `Rc<T>` is never `Send`, the whole future inherits that — trying to `tokio::spawn(not_send_across_await())` fails to compile with an error about the future not being `Send`, and the error message will point at the `.await` line as the "held across await" culprit even though the real issue is the `Rc`. Abbreviated, it looks something like:

```text
error: future cannot be sent between threads safely
   |
   = help: within `impl Future<Output = ()>`, the trait `Send` is not implemented for `Rc<i32>`
note: future is not `Send` as this value is used across an await
   |
   |     some_async_step().await;
   |                       ^^^^^^ await occurs here, with `data` maybe used later
```

  The `note:` line pointing at the `.await` is the compiler's best attempt to show you *where* the non-`Send` value is held live — but the actual fix is almost always at the *variable's* declaration or scope, not at the `.await` itself, which is why this diagnostic trips people up the first few times they see it.
- `send_ok` sidesteps the problem entirely by ensuring `data` is dropped (via the inner block's scope ending) *before* the `.await` — nothing non-`Send` is alive at the suspension point, so nothing non-`Send` ends up in the generated struct's fields, and the future is `Send`.
- This is a purely mechanical, structural analysis — the compiler doesn't understand *why* you're holding a value, only *whether* it's alive across a `.await`; the practical rule of thumb is "drop or scope out anything `!Send` before you hit an `.await`," and prefer `std::sync::Mutex`/`parking_lot::Mutex` guards that are dropped before any `.await` (or, better, an async-aware `tokio::sync::Mutex` designed to be held across `.await` points safely) over holding a lock guard spanning a suspension point.

### What are similar stuff to this?

- **`Send`/`Sync` auto-derivation on ordinary structs** (see the Send/Sync chapter): the exact same structural, field-by-field derivation mechanism — `async fn`'s generated state machine is, from the compiler's perspective, just another struct, so nothing new is happening here beyond applying a familiar rule to a compiler-generated type you don't get to see directly.
- **Closures capturing `!Send` types**: a close sibling problem — a closure that captures an `Rc` is itself `!Send` for the same structural reason, and `thread::spawn`'s `F: Send` requirement rejects it exactly as a multi-threaded executor rejects a non-`Send` future; both are instances of "the compiler-generated capture struct inherits non-Send-ness from its fields."
- **`Box<dyn Future<Output = T> + Send>`**: the type-erasure escape hatch when you need to store or return futures that might or might not be `Send` behind a uniform interface — but note that boxing doesn't *make* a future `Send`; you still need every concrete future you box to already be `Send` if the trait object itself asserts `+ Send`, since erasure never manufactures a guarantee that wasn't structurally true underneath.

## `async` Blocks

### What is it?
An `async` block (`async { ... }` or `async move { ... }`) is an expression, usable anywhere a value is expected, that produces an anonymous type implementing `Future` — the exact same desugaring `async fn` uses for its body, just without the surrounding function declaration. It exists for constructing futures inline: returning different concrete futures from different branches of an `if`/`match` (as long as they're later unified via boxing or `impl Future` isn't required to name one concrete type), or capturing a closure-like environment into a spawned task.

### How it works?

```rust
use std::future::Future;

fn make_future(multiplier: i32) -> impl Future<Output = i32> {
    async move {
        let base = 10;
        base * multiplier
    }
}

fn main() {
    let fut = make_future(4);
    // fut is inert until polled/awaited — same rule as any other Future.
    let result = futures_lite_executor_placeholder(fut);
    println!("{result}");
}

// Stand-in for "some executor runs this to completion" — not real std API.
fn futures_lite_executor_placeholder<F: Future>(_f: F) -> i32 { 40 }
```

- `async move { ... }` captures its environment by move, exactly like a `move ||` closure — this is almost always what you want when the block is being returned out of the function that created it (as above) or spawned onto a task, since the block's future may well outlive the stack frame that constructed it, and a borrowing capture would risk a dangling reference.
- Plain `async { ... }` (without `move`) borrows its environment instead, which only compiles when the resulting future's lifetime is clearly bounded by those borrows — useful for a block you `.await` immediately in the same scope, rare for one you return or spawn.
- `async` blocks are the primary building block behind hand-written `impl Future` return types (as seen in the previous chapter's `add_impl_future` example) and behind combinator-style code that needs to construct a future value without the ceremony of a whole separate `async fn` definition — e.g., inline inside a `.then()` call or a `match` arm that must produce a future.

**Refresher from the Closures chapter:** every closure expression, even two textually identical ones, gets its own unique, anonymous, compiler-generated type — which is exactly why you sometimes need `Box<dyn Fn(...)>` to store closures of "the same shape" together. `async` blocks work the same way, for the same underlying reason (each is its own compiler-generated struct implementing `Future`, just like each closure is its own compiler-generated struct implementing `Fn`/`FnMut`/`FnOnce`). Because each `async` block, like each `async fn`, has its own unique anonymous compiler-generated type, two *textually identical* async blocks are still different types — this is invisible until you try to unify them:

```rust
fn choose(flag: bool) -> std::pin::Pin<Box<dyn std::future::Future<Output = i32>>> {
    if flag {
        Box::pin(async { 1 })
    } else {
        Box::pin(async { 2 })
    }
    // Without Box::pin + dyn, these two async blocks would be two DIFFERENT
    // anonymous types, and the if/else branches couldn't unify to one type.
}
```

- Each `async { 1 }` and `async { 2 }` compiles to its own distinct, unnamed struct type — even though they look nearly identical, the compiler does not consider them the same type, exactly as it wouldn't consider two textually-identical closures the same type.
- `Box::pin(...)` erases both into the same `Pin<Box<dyn Future<Output = i32>>>` type, which is what makes the `if`/`else` branches unifiable — this is the same "erase to a trait object when concrete types differ across branches" pattern that shows up throughout Rust (see Trait Objects), applied specifically to futures.

### What are similar stuff to this?

- **Closures (`move || { ... }`)**: the direct non-async sibling — same anonymous-unique-type behavior, same move-vs-borrow capture choice, same reason you sometimes need to erase into `Box<dyn Fn(...)>` to unify types across branches; `async move { }` is essentially "a closure whose body is `.await`-aware and whose 'calling' happens via `poll` instead of a function call."
- **`async fn`**: covered throughout this chapter — an `async fn`'s body is, under the hood, exactly an `async move` block wrapping the function's statements, with the function signature providing the parameter list and name; understanding `async` blocks directly demystifies what `async fn` is doing for you automatically.
- **Immediately-invoked async blocks (`async { ... }.await`)**: a pattern occasionally used to introduce a local "sub-scope" that can use `?` for error handling or `return` for early-exit without affecting the enclosing function's control flow — conceptually similar to an immediately-invoked closure in synchronous code, adapted to the async/`.await` world.

## Async Closures: Status

### What is it?
An "async closure" would be a closure whose *body* is itself async and whose *call* returns a future — conceptually, `async |x| { x.await }` as a single unit, rather than a plain closure that happens to return an `async` block. As of the versions covered by this book, native `async || {}` closure syntax has landed as a stable feature in recent Rust (stabilized in Rust 1.85, 2025), following a long period where the common workaround was a plain closure manually returning an `async move` block — worth understanding both, since the workaround pattern remains extremely common in code and libraries predating or not yet requiring the newer edition. If you're not sure whether your toolchain supports it, run `rustc --version`: you need 1.85 or newer (and, if you're pinned to an older edition/toolchain for other reasons, expect to fall back to the workaround pattern below regardless of edition).

### How it works?

The long-standing workaround — a synchronous closure whose body is an `async` block — is still completely valid and, for many purposes, indistinguishable in effect from a native async closure:

```rust
use std::future::Future;

fn call_with_workaround<F, Fut>(f: F)
where
    F: Fn(i32) -> Fut,
    Fut: Future<Output = i32>,
{
    let _fut = f(21); // calling f is synchronous; it returns a future to await
}

fn main() {
    call_with_workaround(|x| async move { x * 2 });
}
```

Native async closures remove some of this ceremony and, more importantly, correctly express borrowing captures that are used *inside* the future rather than captured by the outer synchronous closure call:

```rust
// Native syntax (recent stable Rust): the closure itself is async.
// let closure = async |x: i32| -> i32 { x * 2 };
// let future = closure(21); // calling it produces a Future directly
```

- The workaround pattern's key limitation: the outer closure `F: Fn(i32) -> Fut` is called synchronously and must return a *complete*, ready-to-poll future value on that one synchronous call — this works fine for simple cases, but subtly restricts how the closure can capture and use borrowed data compared to genuinely treating the whole thing as one async unit, especially around `Fn` vs `FnMut` vs `FnOnce` distinctions layered on top of the future's own state.
- Native async closures are designed to resolve exactly this ergonomic and borrowing gap, giving the compiler a single, unified construct to reason about instead of "a closure that happens to return a future" — but the mental model (call it, get a future, poll/await the future) stays identical either way, which is why the workaround pattern remains a perfectly reasonable thing to read and write, and is what you'll see in most code and library APIs written before this feature's stabilization.
- For library authors targeting a wide range of Rust versions, the `Fn(Args) -> Fut where Fut: Future<Output = T>` bound shape shown in the workaround above remains the more portable spelling; treat native async closure syntax as the modern, more ergonomic surface over the same underlying idea, not a different concurrency model.

### What are similar stuff to this?

- **Plain closures returning `async` blocks**: the workaround pattern itself, covered above — functionally capable of expressing nearly everything a native async closure can, at the cost of an extra layer of `Fn(...) -> impl Future<...>` bound ceremony at every call site that accepts one.
- **`async fn` in traits / RPITIT** (see the Associated Types/GATs chapter): a related but distinct gap in the language's async story — that chapter's RPITIT stabilization is what let plain `async fn` work in trait definitions; async closures are the free-standing-value version of wanting the same "async, but as a first-class callable" ergonomics.
- **JavaScript's `async () => {}` arrow functions**: the direct syntactic and semantic inspiration — JS async arrow functions have always been "just" a function that returns a `Promise`, exactly mirroring how Rust's async closures are "just" a callable that returns a `Future`; if you're comfortable with JS's version, the Rust feature (native or workaround) maps onto it closely.
