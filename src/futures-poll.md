# Futures and Poll

> **Just enough `Pin` for now:** this chapter's code takes `self: Pin<&mut Self>` in every `poll` signature. For everything here, you can safely read `Pin<&mut Self>` as "a `&mut Self` that comes with an extra promise: the value it points to will never be moved again." That's the only fact you need to follow the examples below. The full story — why that promise is needed, how it's enforced, and how to build self-referential types safely — is the entire subject of the next chapter, Pin and Unpin.

## The `Future` Trait

### What is it?

`Future` is the trait at the heart of async Rust: a value that represents a computation which may not be finished yet, and which knows how to make progress when asked. Unlike futures/promises in many other languages, a Rust `Future` does nothing on its own just by existing — it is entirely **passive** until something actively drives it forward by calling `poll`. This "push vs. pull" design is deliberate: it lets Rust implement async without a mandatory runtime baked into the language, and without allocating for every intermediate step, because the executor controls exactly when and how work happens.

### How it works?

The trait, from `std::future`, is:

```rust
use std::pin::Pin;
use std::task::{Context, Poll};

trait Future {
    type Output;
    fn poll(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Self::Output>;
}
```

1. `Output` is the type produced when the future finishes (e.g., `Output = String` for a future that eventually yields a `String`).
2. `poll` is the single method that does all the work. Called with a pinned mutable reference to the future (see the Pin/Unpin chapter for why) and a `Context` that carries a `Waker`.
3. `poll` returns `Poll::Ready(value)` if the computation is finished, or `Poll::Pending` if it needs more time — in which case the future is responsible for arranging a later wake-up via the `Waker` it got from `Context`.
4. A `Future` is never polled again spontaneously by the runtime "just in case" — it is the future's contract to *guarantee* that once it returns `Pending`, it will call `.wake()` on a stored waker when (and only when) it can actually make more progress. Never doing so leaves the task asleep forever; that's a bug, not UB, but effectively a permanent hang.

```rust
use std::pin::Pin;
use std::task::{Context, Poll};
use std::future::Future;

struct ReadyImmediately(i32);

impl Future for ReadyImmediately {
    type Output = i32;
    fn poll(self: Pin<&mut Self>, _cx: &mut Context<'_>) -> Poll<i32> {
        Poll::Ready(self.0)
    }
}
```

- This is the simplest possible future: it never needs to wait, so every call to `poll` immediately returns `Ready`. `std::future::ready(value)` is the library equivalent of this.
- Notice `poll` takes `self: Pin<&mut Self>` rather than `&mut self` — this is required by the trait signature and matters enormously once a future contains internal state referencing its own fields, covered fully in the Pin/Unpin chapter.
- A future is only useful in combination with something that repeatedly calls `poll` until it sees `Ready` — that "something" is the executor, covered in the Async Runtimes chapter.

### What are similar stuff to this?

- **`Iterator`**: the closest conceptual sibling — both are "pull-based" traits with a single method you call repeatedly (`next()` vs `poll()`) until a terminal signal (`None` vs `Ready`); the difference is an iterator's `next()` always makes forward progress synchronously, while a future's `poll()` might need to wait for something external and relies on the waker to avoid busy-looping.
- **JavaScript `Promise`**: alike in representing "a value, eventually," but a `Promise` starts running the moment it's created (push-based) and doesn't need anything analogous to polling; a Rust `Future` does *nothing* until polled, which is why an unawaited/unspawned future is completely inert — a common beginner surprise.
- **`Poll<T>`**: the return type itself is essentially a specialized two-variant enum, structurally identical to `Option<T>` (`Ready(T)` vs `Some(T)`, `Pending` vs `None`) but semantically distinct — `Pending` implies "ask again later, after being woken," which `None` never implies for an `Option`.

## `Context` and `Waker`

### What is it?

`Context` and `Waker` are the mechanism by which a pending future tells the executor "I'm not done, but here's how to know when to check on me again." Without this, an executor would have no choice but to busy-poll every pending future in a spin loop, burning CPU constantly. `Waker` inverts that: the future (or whatever it's waiting on — a timer, a socket, a channel) holds onto a cheap, clonable handle and calls `.wake()` on it exactly when there's new progress to be made, at which point the executor knows to poll that specific task again.

### How it works?

1. `Context<'_>` is a thin wrapper passed into every `poll` call; today its only real content is a reference to a `Waker` (retrieved via `cx.waker()`).
2. `Waker` is a type-erased, `Clone`-able, `Send + Sync` handle that supports exactly one meaningful operation: `.wake()`, which tells the task's executor "reschedule this task for polling."
3. **Skippable aside on internals:** under the hood, a `Waker` is built from a `RawWaker` plus a `RawWakerVTable` of function pointers (`clone`, `wake`, `wake_by_ref`, `drop`) — this vtable-based design lets *any* executor implement its own waking strategy (an OS thread condvar, an epoll registration, a simple queue push) without the `Future` trait needing to know which executor it's running under. You will essentially never construct a `RawWaker` yourself unless you're writing a custom executor from scratch — for everyday async code, `cx.waker()` and `.clone()`/`.wake()` are all you'll ever touch, so feel free to skip past this point on a first read.
4. A future that returns `Pending` **must** first clone the current waker (`cx.waker().clone()`) and stash it somewhere it will be called later — typically inside the callback registered with whatever external event it's waiting on (a socket becoming readable, a timer firing).

```rust
use std::pin::Pin;
use std::sync::{Arc, Mutex};
use std::task::{Context, Poll, Waker};
use std::future::Future;

struct SignalOnce {
    state: Arc<Mutex<SignalState>>,
}

struct SignalState {
    ready: bool,
    waker: Option<Waker>,
}

impl Future for SignalOnce {
    type Output = ();
    fn poll(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<()> {
        let mut state = self.state.lock().unwrap();
        if state.ready {
            Poll::Ready(())
        } else {
            // Stash a fresh waker every time — a previous one might be stale
            // if this future has been moved between tasks/executors.
            state.waker = Some(cx.waker().clone());
            Poll::Pending
        }
    }
}

// Elsewhere, e.g. on a timer thread or I/O completion callback:
fn signal_ready(state: &Arc<Mutex<SignalState>>) {
    let mut state = state.lock().unwrap();
    state.ready = true;
    if let Some(waker) = state.waker.take() {
        waker.wake(); // tells the executor: come poll me again
    }
}
```

- Storing the waker *inside the lock* and re-cloning it on every `poll` call is the robust pattern: futures can legitimately be polled by different wakers over their lifetime (e.g., if moved between tasks), so caching a waker from an earlier poll and never updating it is a subtle, real bug.
- `waker.wake()` doesn't run the future's code directly — it just notifies the executor to schedule this task for a future `poll` call; the actual `poll` happens later, on whatever thread the executor decides.
- This exact "shared state + stashed waker + external thread calls wake" shape is the pattern behind virtually every real `Future` that wraps I/O, timers, or channels — the mechanism is always the same even as the "something happens" trigger varies (socket readiness, timer expiry, message arrival).

### What are similar stuff to this?

- **Thread parking (`std::thread::park`/`unpark`)**: the OS-thread analog — both are "block until told to continue" mechanisms; the difference is parking blocks an entire OS thread while a waker just reschedules a lightweight task, which is exactly why async scales to many more concurrent "waiters" than one-OS-thread-per-task would.
- **Callback-based APIs (Node.js-style `callback(err, result)`)**: conceptually similar to a raw waker in that both are "notify me later," but Rust's `Future`/`Waker` combo composes structurally through `poll` and `.await` rather than nesting callbacks, avoiding "callback hell" while keeping the same underlying push-notification idea.
- **Observer/pub-sub patterns**: a `Waker` is essentially a single-subscriber observer registered against an event source; the vtable-based type erasure is what lets arbitrary event sources (timers, sockets, channels) all speak the same "wake" protocol without knowing about each other.

## `Poll::Ready` and `Poll::Pending`

### What is it?

`Poll<T>` is the two-variant return type every `poll` call produces: `Poll::Ready(T)` means "the future has finished, here is its output," and `Poll::Pending` means "not done yet — I've arranged to be woken when there's more progress to make." Understanding exactly what these two variants promise (and what they don't) is essential to writing or debugging any hand-written `Future` implementation or combinator.

### How it works?

1. Once a future returns `Poll::Ready(value)`, that future is considered **done** — polling it again is explicitly documented as unspecified/may-panic behavior (`Future`'s docs call this out directly: "once a future has completed... the `poll` function may panic, block forever, or cause other kinds of problems"). The standard idiom, `FusedFuture`, exists precisely to make "poll again after Ready" safe by remembering completion and returning `Pending` forever after — but **`FusedFuture` is not part of `std`**; it's a trait from the `futures` crate (`futures::future::FusedFuture`), paired with a `.fuse()` combinator that wraps any `std::future::Future` into one. The base `std::future::Future` trait itself offers no such guarantee.
2. `Poll::Pending` carries no data — it's purely a signal. All the "what to do when ready" information already lives in the waker that was stashed during this poll call.
3. Combinators build directly on this contract: `and_then` polls the first future, and only starts polling the second one after the first yields `Ready`; `join` (running two futures concurrently) polls *both* on each call and only returns `Ready` once *both* have individually returned `Ready`.

```rust
use std::pin::Pin;
use std::task::{Context, Poll};
use std::future::Future;

// A minimal hand-rolled version of a `join`-style combinator, illustrating
// how Pending/Ready propagate through composed futures.
struct JoinBoth<A, B> {
    a: A,
    b: B,
    a_result: Option<i32>,
    b_result: Option<i32>,
}

impl<A, B> Future for JoinBoth<A, B>
where
    A: Future<Output = i32> + Unpin,
    B: Future<Output = i32> + Unpin,
{
    type Output = (i32, i32);
    fn poll(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<(i32, i32)> {
        if self.a_result.is_none() {
            if let Poll::Ready(v) = Pin::new(&mut self.a).poll(cx) {
                self.a_result = Some(v);
            }
        }
        if self.b_result.is_none() {
            if let Poll::Ready(v) = Pin::new(&mut self.b).poll(cx) {
                self.b_result = Some(v);
            }
        }
        match (self.a_result, self.b_result) {
            (Some(a), Some(b)) => Poll::Ready((a, b)),
            _ => Poll::Pending,
        }
    }
}
```

- Each call to the outer `poll` may advance `a`, `b`, both, or neither — this is why `join`-style combinators poll every inner future unconditionally on each call rather than short-circuiting, since any of them may have become ready since the last poll.
- Once a sub-future's result is captured in `a_result`/`b_result`, it is never polled again — respecting the "don't poll after Ready" contract even inside a hand-rolled combinator.
- Returning `Poll::Pending` here implicitly relies on both `a.poll(cx)` and `b.poll(cx)` having already registered *something* with the passed-in `cx`'s waker if they themselves returned `Pending` — the combinator doesn't need to do any extra waker bookkeeping itself, because it forwarded the same `cx` down to both children.

### What are similar stuff to this?

- **`Result<T, E>` / `Option<T>`**: structurally two-variant enums like `Poll`, but semantically about success/failure or presence/absence rather than time — `Poll` is fundamentally about *when*, not *what*.
- **Generator/coroutine `yield`**: conceptually, returning `Pending` is like a generator yielding control back to its caller without finishing; the `Future` state machine (produced by `async fn`, see the Async/Await chapter) is literally implemented as a compiler-generated state machine resembling a generator under the hood.
- **Combinators (`map`, `and_then`, `join`, `select`)**: not part of the core trait, but the standard vocabulary built on top of `poll`/`Ready`/`Pending`; `map` transforms the `Ready` value, `and_then` sequences two futures, `join` runs several concurrently and waits for all, `select` runs several concurrently and resolves on the first — all expressible purely in terms of the three primitives this section covers.

## The `Stream` Trait, Conceptually

> **Not in `std`:** unlike `Future`, `Stream` is not part of the standard library. To use it in real code, add the `futures` crate (`futures::stream::Stream` and the `StreamExt` convenience methods) — or reach for a runtime-specific equivalent like `tokio_stream::Stream`. Everything below is the concept, illustrated with commented-out sketch code rather than a compilable `std` example, for exactly that reason.

### What is it?
A `Stream` is the async analog of `Iterator`: instead of one eventual value, it produces a *sequence* of values over time, each one arriving asynchronously. Where `Future::poll` returns `Poll<Output>` once, a stream's poll method returns `Poll<Option<Item>>` repeatedly — `Some(item)` for each value as it becomes available, and eventually `None` when the stream is exhausted. `Stream` is not (as of this writing) part of `std`— it lives in the `futures` crate and, in an unstable form, in `std::async_iter` — but the concept is foundational enough to async Rust (async channels, async I/O line-reading, WebSocket message loops) that understanding it conceptually alongside `Future` is essential.

### How it works?

```rust
// Illustrative — the real trait lives in the `futures` crate as
// `futures::stream::Stream`, or unstably in std as `AsyncIterator`.
//
// trait Stream {
//     type Item;
//     fn poll_next(
//         self: std::pin::Pin<&mut Self>,
//         cx: &mut std::task::Context<'_>,
//     ) -> std::task::Poll<Option<Self::Item>>;
// }
```

1. `poll_next` is called repeatedly, just like `Future::poll` — but where a future's `poll` is meaningless to call again after `Ready`, a stream's `poll_next` is designed to be called again and again, each time potentially yielding a new item.
2. Each call returns one of three outcomes: `Poll::Ready(Some(item))` (a value arrived, and there may be more), `Poll::Ready(None)` (the stream is permanently finished — like `Iterator::next` returning `None`), or `Poll::Pending` (no value yet — arrange a waker exactly as a `Future` would, and wait to be polled again).
3. A concrete future's relationship to a stream is: `Future` is to `Option<Output>` roughly as `Stream` is to an async, lazy, unbounded sequence of `Option<Item>`s — this is precisely why an async channel's receiver (`tokio::sync::mpsc::Receiver`, conceptually) implements something `Stream`-shaped: each `.recv().await` is one `poll_next`-equivalent step, and the stream ends (`None`) once the channel disconnects.

```rust
// Sketch of consuming a stream inside an async fn, using the `futures`
// crate's `StreamExt::next()` convenience method (not real std API, but
// the shape mirrors exactly how such code looks in practice):
//
// use futures::StreamExt;
//
// async fn print_all<S: futures::Stream<Item = i32> + Unpin>(mut stream: S) {
//     while let Some(item) = stream.next().await {
//         println!("{item}");
//     }
// }
```

- `stream.next().await` is a small adapter method (from `StreamExt`, analogous to how `Iterator`'s convenience methods live in the trait itself but a `Stream`'s ergonomic helpers are commonly provided via an extension trait) that turns one `poll_next` call into something directly `.await`-able, returning `Option<Item>` — mirroring `Iterator::next`'s signature exactly, just asynchronous.
- The `while let Some(item) = ... .await` loop is the direct asynchronous analog of `for item in iterator` — same termination condition (`None`), same per-item processing shape, different underlying suspension mechanism (cooperative yielding via `.await` instead of purely synchronous iteration).
- Just like a synchronous `Iterator`, nothing about `Stream` mandates *how* items are produced — a stream could be backed by an async channel, a paginated network API fetching the next page on demand, or a timer firing at intervals; the trait only fixes the "ask for the next item, asynchronously" shape.

### What are similar stuff to this?

- **`Iterator`**: the direct synchronous ancestor — `next()` vs `poll_next()`, `Option<Item>` vs `Poll<Option<Item>>`; every mental model you have for iterator adapters (`map`, `filter`, `take`) has a `Stream` equivalent in the `futures`/`tokio-stream` ecosystem, built the same compositional way.
- **`Future`**: the "exactly one value" sibling covered throughout this chapter — a `Stream` is sometimes informally described as "a `Future` that can resolve more than once," though it's a distinct trait rather than a literal generalization in the type system.
- **Async generators (unstable, `#[gen] fn` / `gen` blocks)**: an experimental language-level feature aiming to let you write a `Stream`-producing function with `yield` the same way `async fn` produces a `Future` — conceptually the streaming equivalent of what `async fn` did for futures, not yet stable, but worth knowing as the likely future ergonomic story for streams.

## `join!` and `select!`: Concurrent Composition

### What is it?
`join!` and `select!` are the two fundamental ways to run multiple futures concurrently within a single task (no spawning, no extra OS threads) by polling them all from one place. `join!` waits for *all* of them to finish and collects every result; `select!` waits for whichever finishes *first* and immediately abandons the rest. Both are usually provided by a runtime or the `futures` crate as macros, but their behavior is fully explainable in terms of the `poll`/`Waker` machinery already covered in this chapter — the `JoinBoth` example from the Poll section earlier is, in fact, a hand-rolled two-future `join`.

### How it works?

1. **`join!(fut_a, fut_b)`**: on every outer poll, it polls *every* inner future that hasn't yet completed, regardless of order, and only produces its own `Ready` once *all* of them have; a future that finishes early is simply not polled again, while the others continue being driven. This is exactly the pattern the `JoinBoth` struct implemented explicitly earlier in this chapter — `join!` is that same idea generalized to N futures and hidden behind a macro.
2. **`select!(fut_a, fut_b)`**: on every outer poll, it also polls every inner future, but the moment *any one* returns `Ready`, the whole `select!` expression completes with that result — and, critically, every other still-pending future is **dropped** at that point, since (per the Async/Await chapter) dropping is exactly how cancellation works in async Rust.
3. Both macros forward the *same* `Context`/`Waker` to every branch they poll — this is why a single task polling several futures via `join!`/`select!` doesn't need N separate wakers; whichever branch becomes ready calls `.wake()` on the one waker it was given, which reschedules the *whole* combined future for another poll, at which point the driving code figures out which branch(es) actually progressed.

```rust
// Illustrative macro usage — exact macros/imports vary by runtime
// (tokio::join!/tokio::select!, futures::join!/futures::select!).
//
// async fn race_example() {
//     tokio::select! {
//         result = fetch_from_primary() => {
//             println!("primary answered first: {result:?}");
//         }
//         result = fetch_from_backup() => {
//             println!("backup answered first: {result:?}");
//         }
//     }
//     // Whichever branch didn't win has already been dropped by this point.
// }
```

- The instant one branch's future resolves, `select!` drops the other branch's future mid-flight — if `fetch_from_backup` was suspended partway through, its state (including anything pending in its own `.await` chain) is torn down via ordinary `Drop`, exactly as covered in the Async/Await chapter's cancellation section; anything that needs cleanup on that path must rely on `Drop` impls, not on "finishing normally."
- `join!`, in contrast, never drops a branch early — every future you hand it is guaranteed to run to completion (assuming the whole `join!` expression itself isn't dropped from the *outside*), which makes it the right tool when you need every result and none can be safely abandoned, while `select!` is right when you only need the fastest/first answer and the rest are genuinely disposable.
- A common bug shape: reaching for `select!` when the "losing" branches are doing something with side effects that *shouldn't* be interrupted partway (e.g., a multi-step write) — this is precisely the cancellation-safety concern flagged in the Async/Await chapter, and `join!` (or spawning the side-effecting work independently so it isn't tied to the `select!`'s cancellation) is often the safer choice in that situation.

### What are similar stuff to this?

- **`std::thread::scope` running several closures**: the closest synchronous-thread analog to `join!` — spawn several scoped threads, then implicitly wait for all of them at scope end; the key difference is threads can't be "dropped" mid-flight the way futures can, so there's no thread equivalent of `select!`'s abandon-the-losers behavior without manual cancellation flags.
- **Promise.all / Promise.race (JavaScript)**: near-exact conceptual matches — `Promise.all` mirrors `join!` (wait for all, collect all results), `Promise.race` mirrors `select!` (first to settle wins); the underlying mechanics differ (JS promises are eagerly running and push-based, Rust futures are pull-based via poll), but the composition semantics map directly.
- **Channels with a `select`-style wait** (previous chapter): conceptually the message-passing version of the same "wait on whichever of several things is ready first" idea; `select!` over futures and `select!` over channels solve structurally the same problem in two different concurrency models, which is why both chapters converge on the same vocabulary.

## Cancellation Safety of `poll`

### What is it?
"Cancellation safety" for a `poll` implementation (or for code written inside an `async fn`, which compiles down to a `poll` implementation) means: does this code leave correct, consistent state behind if it is dropped *at any arbitrary point*, not just at its natural completion? Because `select!` and timeouts can drop a future at literally any suspension point (see the previous section and the Async/Await chapter), a `poll` method that assumes it will always be allowed to finish is a latent bug waiting for the first time it's raced against something else.

### How it works?

1. The specific hazard: a `poll` implementation that has already taken an *observable, external* action (sent part of a message, incremented a shared counter, acquired one of two locks) and then returns `Pending`, planning to complete the rest of that action on a *later* poll call — if the future is dropped before that later poll happens, the action is left half-done, with no further code ever running to finish or roll it back.
2. Contrast this with actions that are entirely *internal* to the future's own state (updating a field, stashing a waker) — those are safe by construction, because `Drop`ping the future just discards that state cleanly; the danger is specifically actions with effects *outside* the future's own memory that assume a future poll call will get to run.
3. The general fix pattern: structure `poll` so that any external action is either fully atomic within a single `poll` call (do it all, or not at all, never straddling a `Pending` return), or is itself represented by a value with its own `Drop` impl that knows how to clean up or roll back if abandoned partway — pushing the responsibility back into RAII, exactly where Rust's async cancellation story generally wants it.

```rust
use std::pin::Pin;
use std::task::{Context, Poll};
use std::future::Future;

enum TransferState {
    NotStarted,
    Withdrawn, // external effect #1 already happened; #2 has not
    Done,
}

// NOT cancellation-safe: withdrawal and deposit are two genuinely separate
// poll calls, with a real Pending in between — if this future is dropped
// while sitting in `Withdrawn`, the funds are gone from account A and were
// never credited to account B.
struct RiskyTransfer {
    state: TransferState,
}

impl Future for RiskyTransfer {
    type Output = ();
    fn poll(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<()> {
        match self.state {
            TransferState::NotStarted => {
                // pretend: withdraw funds from account A (an external effect)
                self.state = TransferState::Withdrawn;
                // Returning Pending here is the hazard: if this future is
                // dropped before the next poll, the withdrawal has already
                // happened but the matching deposit below never will.
                cx.waker().wake_by_ref();
                Poll::Pending
            }
            TransferState::Withdrawn => {
                // pretend: deposit into account B, completing the transfer
                self.state = TransferState::Done;
                Poll::Ready(())
            }
            TransferState::Done => Poll::Ready(()),
        }
    }
}
```

- The two-variant `state` machine makes the hazard concrete rather than hypothetical: `NotStarted -> Withdrawn` is one `poll` call that performs an external effect and then genuinely returns `Pending`, and `Withdrawn -> Done` is a *separate*, later `poll` call that completes it — any design where an external side effect happens in one `poll` call and its "completion" is deferred to a *future* poll call is only safe if you can guarantee that future poll call always happens — which cancellation (via `select!`, `timeout`, or simply dropping a spawned task's handle) makes impossible to guarantee in general.
- `cx.waker().wake_by_ref()` here immediately re-schedules the task so the next poll happens right away — in a real cancellation-unsafe bug, the second poll might be delayed arbitrarily (waiting on a socket, a timer, another task), which is exactly the window during which a `select!` or timeout could drop this future while it's stuck in `Withdrawn`.
- Real-world cancellation-unsafe patterns often look more like: `channel.reserve_send_slot().await` succeeding (reserving space) followed by a later `.await` that actually writes the value — if the future is dropped between those two steps, the reserved slot may be leaked or left in an inconsistent state unless the reservation itself is wrapped in something with a `Drop` impl that releases it.
- The practical takeaway matches the RAII discipline from the Drop/RAII chapter almost exactly: wrap any multi-step external resource acquisition in a guard type whose `Drop` releases or rolls back the resource, so that *however* the surrounding future gets torn down — normal completion, `select!` losing, an external timeout — the guard's destructor runs and leaves the world consistent, rather than relying on your `poll` method always running to its intended finish line.

### What are similar stuff to this?

- **Exception safety in C++ (strong vs. weak guarantees)**: a close conceptual cousin — both ask "if this operation is interrupted partway (by an exception unwinding, or here, by a future being dropped), is state left consistent?" — and both converge on the same RAII-based answer (guard objects with destructors) as the general solution.
- **Database transaction atomicity**: the same "all or nothing, no observable half-done state" requirement applied at a different layer — a cancellation-unsafe `poll` implementation is, in miniature, exactly the bug a database transaction's atomicity guarantee is designed to prevent at the storage layer.
- **Signal handlers and async-signal-safety (POSIX)**: a distant but related idea — code that might be interrupted at an arbitrary point and must not leave shared state corrupted; the async-Rust version is arguably easier to reason about, since interruption points are only ever at `.await`s (visible in the source), unlike a signal that can arrive between any two machine instructions.
