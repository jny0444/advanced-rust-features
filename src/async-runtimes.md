# Async Runtimes and Tasks

## Why Async Rust Has No Built-in Runtime

### What is it?

Unlike Go or JavaScript, Rust's standard library ships the *language* mechanism for async (the `Future` trait, `async`/`.await`, `Pin`) but deliberately ships **no runtime** to actually execute futures — no default thread pool, no built-in I/O event loop. This is a foundational design decision: it lets `async fn` be usable in embedded, kernel, and other no-std or highly specialized contexts where a general-purpose thread-pool-plus-epoll runtime would be entirely wrong, while still letting general application code pull in a full-featured runtime like Tokio or `async-std` as an ordinary dependency. Everything in this chapter is about the pieces such a runtime must provide, described conceptually — the concepts apply whether or not any particular runtime crate is installed.

To ground that concept in something you can actually run, here's the minimum needed to execute a real async program with Tokio, the most widely used runtime:

```toml
# Cargo.toml
[dependencies]
tokio = { version = "1", features = ["full"] }
```

```rust
#[tokio::main]
async fn main() {
    println!("hello from an async main!");
}
```

`#[tokio::main]` is an attribute macro (see the Procedural Macros chapter) that rewrites this into an ordinary, synchronous `fn main()` which creates a Tokio runtime and blocks on your `async fn main` body as its first spawned task — it's the standard, minimal way to get from "no runtime exists yet" to "my async code is actually running." Keep this concrete example in mind as you read the rest of this chapter, since most of what follows is described conceptually/illustratively rather than as copy-pasteable code.

### How it works?

A complete async runtime needs three cooperating pieces, each solving a distinct problem:

1. **An executor** — something that owns a collection of pending tasks (top-level spawned futures) and repeatedly polls each one when it's been woken, until it completes.
2. **A reactor** — something that watches external event sources (sockets, timers, files) and calls `.wake()` on the right `Waker` when one of them becomes ready, so the executor knows which task to poll next instead of polling everything constantly.
3. **Tasks** — the unit the executor schedules: a spawned, top-level future plus the bookkeeping (a `Waker` implementation that knows how to re-queue this specific task) needed to drive it.

```rust
// PSEUDOCODE — illustrative sketch, not a complete or runnable runtime,
// and not valid Rust as written (commented out for that reason). It
// shows the shape every executor conceptually has: a queue of runnable
// tasks, and a loop that pops one, polls it, and requeues it later if
// woken again.
//
// struct Executor {
//     ready_queue: std::sync::mpsc::Receiver<TaskId>,
//     tasks: HashMap<TaskId, Pin<Box<dyn Future<Output = ()> + Send>>>,
// }
//
// impl Executor {
//     fn run(&mut self) {
//         while let Ok(task_id) = self.ready_queue.recv() {
//             if let Some(fut) = self.tasks.get_mut(&task_id) {
//                 let waker = waker_for(task_id, /* re-queue sender */);
//                 let mut cx = Context::from_waker(&waker);
//                 if fut.as_mut().poll(&mut cx).is_ready() {
//                     self.tasks.remove(&task_id);
//                 }
//             }
//         }
//     }
// }
```

- The `ready_queue` here is exactly the kind of thing a `Waker::wake()` call feeds into: waking a task really just means "push its ID back onto the queue the executor is reading from."
- Notice the executor never inspects *why* a task is ready — it doesn't know or care whether a socket became readable, a timer fired, or a channel got a message; that knowledge lives entirely in the reactor and in whatever `Future` impl registered the waker.
- This separation (executor knows nothing about I/O; reactor knows nothing about task scheduling) is what allows mixing and matching — e.g., using Tokio's reactor for networking while writing a custom small executor for a specific embedded use case, at least in principle.

### What are similar stuff to this?

- **Node.js's event loop**: conceptually the same executor+reactor pairing (libuv is the reactor, the JS event loop is the executor), but built into the runtime by default with no equivalent of Rust's "bring your own executor" choice.
- **Green threads / goroutines (Go)**: solve the same "many concurrent logical threads over few OS threads" problem, but Go's runtime preempts goroutines automatically and schedules them without the programmer writing `.await`; Rust's cooperative, explicit-suspension-point model (previous chapter) trades that automatic preemption for zero-cost, no-hidden-runtime-required futures.
- **epoll/kqueue/IOCP directly**: the actual OS primitives a real reactor is typically built on (readiness or completion-based I/O multiplexing); a reactor is essentially a Rust-ergonomic wrapper translating "this fd is ready" OS notifications into `Waker::wake()` calls.

## Executors and Task Spawning

### What is it?

An executor is the component that actually runs futures to completion by repeatedly polling them. "Spawning" a task means handing a future to the executor to be run independently, concurrently with everything else the executor is managing — conceptually the async equivalent of `thread::spawn`, except the "thread" here is a lightweight, cooperatively-scheduled task multiplexed onto a much smaller number of real OS threads.

### How it works?

1. `spawn(future)` (as exposed conceptually by any runtime, e.g. `tokio::spawn`) requires the future to be `'static` (it must not borrow anything from the spawning scope, since the executor may run it arbitrarily long after `spawn` returns) and typically `Send` (because a multi-threaded executor may move the task between worker threads at will, including between individual poll calls).
2. Spawning returns a task handle (conceptually similar to `JoinHandle` for threads) that itself implements `Future`, letting you `.await` the spawned task's eventual output from elsewhere, or drop the handle to detach it (letting it run in the background, unlike joining a thread).
3. Internally, most production executors are **work-stealing**: several worker OS threads each maintain their own queue of runnable tasks, and an idle worker will "steal" a task from a busier worker's queue rather than sit unused — this is exactly analogous to `rayon`'s work-stealing for CPU-bound parallelism, applied instead to I/O-bound task scheduling.
4. A single-threaded executor is also a completely valid and common configuration (useful when your workload doesn't benefit from parallelism, or when you specifically want to avoid `Send` requirements on your futures) — the executor/task/reactor model doesn't inherently require multiple OS threads at all.

```rust
// PSEUDOCODE — conceptual usage, assumes an async runtime is present;
// the shape is the same across runtimes even though exact function
// names differ.
//
// async fn run() {
//     let handle = spawn(async {
//         compute_something().await
//     });
//
//     // main task keeps going concurrently with the spawned one
//     do_other_work().await;
//
//     let result = handle.await.unwrap();
//     println!("{result}");
// }
```

- `spawn` returns immediately with a handle — it does not block waiting for the spawned future to run, exactly mirroring `thread::spawn`'s relationship to `JoinHandle`.
- Dropping the handle without awaiting it (unlike `JoinHandle`, which you'd normally still `.join()`) is a completely normal pattern for "fire and forget" background tasks in async code — the spawned task keeps running on the executor regardless of whether anyone is watching for its result.
- If a spawned task panics, most runtimes catch the panic at the task boundary (similar to `thread::spawn`) and report it through the handle rather than crashing the whole executor — but this is a runtime-specific behavior, not a language guarantee.

### What are similar stuff to this?

- **`thread::spawn`/`JoinHandle`**: the direct OS-thread analog covered in the Threads chapter; alike in "spawn independent work, get a handle back," differs in cost (a task is typically a small heap allocation and no new OS thread/stack, versus a full OS thread with its own stack, usually megabytes reserved) — this cost difference is *why* you can spawn tens of thousands of tasks but not tens of thousands of OS threads.
- **Scoped threads (`thread::scope`)**: notably, spawned async tasks have no equivalent scoped-borrowing relaxation — `spawn` universally requires `'static` because a task may be rescheduled and outlive the calling function's stack frame in ways a scoped thread's join-before-scope-ends guarantee prevents for threads.
- **`rayon::spawn`**: conceptually similar name and "run this independently" intent, but rayon's thread pool is designed for CPU-bound, typically short-lived, non-blocking-on-I/O work, while async executors are designed around tasks that frequently suspend waiting on I/O — using the wrong tool for the other's job (CPU-bound work on an async executor, or I/O-blocking calls in a rayon task) causes real performance problems in both directions.

## Blocking Work Inside an Async Runtime

### What is it?

"Blocking" here means any operation that occupies an OS thread without yielding — a synchronous file read, a CPU-heavy computation with no `.await`, or a call into a blocking C library. Running such an operation directly inside an async task is a serious anti-pattern: because a small number of OS threads are cooperatively sharing many tasks, one task that blocks its thread for any real length of time prevents the executor from polling *every other task* scheduled on that same thread, potentially stalling unrelated work across the whole application.

### How it works?

1. The fix runtimes provide is a dedicated **blocking thread pool**, separate from the main pool of worker threads driving async tasks — conceptually exposed as something like `spawn_blocking(closure)`, which moves the closure onto that separate pool and returns a future you can `.await` for its result, without ever occupying an async worker thread with blocking work.
2. This effectively bridges the two concurrency models covered in this book: `spawn_blocking` hands work to what is, underneath, ordinary OS-thread-based concurrency (much like `thread::spawn`), while giving you back an async-friendly handle to `.await` the result from your task.
3. The async worker thread that called `spawn_blocking` is immediately freed up to poll other tasks while the blocking work runs elsewhere — this is the entire point, and is exactly analogous to how a `Future` awaiting I/O registers a waker and frees the thread rather than blocking on the I/O directly.
4. As a rule of thumb: anything that would block for a nontrivial, unbounded amount of time — file I/O without an async wrapper, heavy CPU computation, calling into blocking FFI — belongs in `spawn_blocking` (or equivalent) rather than directly `.await`ed inline in an async task.

```rust
// Conceptual usage.
//
// async fn handle_request(path: String) -> std::io::Result<String> {
//     // std::fs::read_to_string is a *blocking* syscall — running it
//     // directly here would stall the async worker thread.
//     let contents = spawn_blocking(move || std::fs::read_to_string(path)).await??;
//     Ok(contents)
// }
```

- The double `??` in that sketch reflects a common real shape, and it's worth unpacking layer by layer: `spawn_blocking(closure)` returns a task handle; `.await`ing that handle produces `Result<T, JoinError>` (did the blocking task itself panic or get cancelled? — the *first* `?`), where `T` here is whatever the closure returned, which is itself `std::io::Result<String>` (did the file read succeed? — the *second* `?`). Two independent failure modes, two `?`s, applied outside-in.
- This pattern generalizes: any CPU-heavy synchronous algorithm (image processing, cryptographic hashing, parsing a huge file) that would otherwise run for milliseconds-to-seconds inside a task belongs on the blocking pool too, not just I/O — "blocking" means "occupies the thread without yielding," which very much includes pure computation.
- Failing to do this doesn't cause UB or a crash — it causes **latency spikes and reduced concurrency** across the whole application, often intermittent and confusing to diagnose, which makes it a particularly sneaky class of async performance bug.

### What are similar stuff to this?

- **`std::thread::spawn`**: what a blocking-pool thread essentially *is* under the hood — the abstraction just manages a pool of such threads and gives you an async-ergonomic handle back, rather than you managing raw `JoinHandle`s and bridging them to async yourself.
- **Async I/O APIs (`tokio::fs`, conceptually)**: the *other* valid fix for blocking file I/O specifically — rather than moving a *synchronous* filesystem call to a blocking pool, use an API that's natively async (though note that on most OSes, "async file I/O" is often itself implemented internally via a blocking-thread-pool anyway, since true async filesystem syscalls are less universally available than async network I/O).
- **GIL-releasing in Python's `asyncio`**: a distant conceptual cousin — Python's async model has an analogous "don't block the event loop" rule, and its own `run_in_executor` equivalent to `spawn_blocking`, for exactly the same underlying reason (one event loop, don't let one task monopolize it).

## Tokio vs. `async-std`: A Conceptual Comparison

### What is it?

Tokio and `async-std` are the two best-known general-purpose async runtimes in the Rust ecosystem (this section describes them purely conceptually — no crate installation is required to understand the comparison, and the *ideas* generalize to any runtime you might encounter). Both implement the same executor/reactor/task model described above; the interesting differences are in API philosophy, ecosystem gravity, and scope, not in the fundamental concurrency model, which is dictated by the `Future`/`Waker` contract that every runtime must honor identically.

### How it works?

1. **API philosophy**: Tokio historically exposed its own rich, runtime-specific API surface (`tokio::fs`, `tokio::net`, `tokio::sync::{Mutex, mpsc, oneshot}`, its own `spawn`/`spawn_blocking`) tuned closely to its own executor internals. `async-std` was explicitly designed to mirror the *synchronous* standard library's naming and shapes as closely as possible (`async_std::fs::File`, `async_std::net::TcpStream`) so switching from sync to async code felt like a smaller conceptual leap.
2. **Ecosystem gravity**: because so many libraries (HTTP clients/servers, database drivers, gRPC frameworks) picked one runtime to build directly on top of, using "the other" runtime for a given library often meant compatibility shims or simply wasn't supported — runtime choice in practice was as much an ecosystem-compatibility decision as a technical one. Tokio became the dominant choice for most of the ecosystem over time.
3. **Scheduling model**: both offer multi-threaded, work-stealing executors as their default production configuration, and both support a single-threaded mode; the concrete scheduling algorithms and tuning knobs differ, but the *user-facing* mental model (spawn tasks, they get load-balanced across worker threads, blocking work goes to a separate pool) is essentially identical.
4. **What stays constant across any runtime**: the `Future` trait, `Poll`, `Waker`, `.await`, and `Pin` are all standard-library, runtime-agnostic concepts — a `Future` you write yourself (or that `async fn` generates for you) has no dependency on which runtime eventually polls it. This is precisely why the previous three chapters describe universal concepts rather than any specific runtime's API.

```rust
// Illustrative shape shared by both ecosystems — real code would import
// from tokio:: or async_std:: rather than this made-up module path.
//
// mod runtime {
//     pub async fn read_file(path: &str) -> std::io::Result<String> { todo!() }
//     pub fn spawn<F: std::future::Future + Send + 'static>(fut: F) { todo!() }
// }
//
// async fn handler() -> std::io::Result<String> {
//     runtime::read_file("data.txt").await
// }
```

- `handler`'s body is entirely runtime-agnostic in shape — swap the `runtime::` module for a real Tokio or `async-std` import and the calling code barely changes, because both expose "async read a file" and "spawn a task" as conceptually identical operations.
- The actual friction in practice isn't the language-level concepts (identical either way) — it's runtime-specific types leaking into your function signatures (a `tokio::sync::Mutex` guard, an `async-std`-specific stream type) that make code harder to port between runtimes without an abstraction layer.
- Some crates (e.g., ones providing `AsyncRead`/`AsyncWrite`-based abstractions) exist specifically to let library authors stay runtime-agnostic, mirroring how `std::io::Read`/`Write` let synchronous code stay agnostic about *which* concrete reader/writer it's given.

### What are similar stuff to this?

- **libuv vs. other event loops (JS/Node ecosystem)**: a rough cross-language analog — one dominant low-level I/O event loop implementation that most of an ecosystem builds atop, similar to how much of the Rust async ecosystem gravitated toward Tokio specifically.
- **`smol`** (a smaller, minimalist runtime, conceptually): represents a third point on the same spectrum — same executor/reactor/task fundamentals, but deliberately smaller in scope and dependency footprint than either Tokio or `async-std`, useful as a mental benchmark for "how minimal can a fully working runtime be."
- **WASM-targeted async runtimes**: worth knowing conceptually exist as yet another point on the spectrum — browser/WASM environments have no OS threads to work-steal across at all, so a WASM-targeted executor is necessarily single-threaded and often built around the browser's own microtask queue instead of an OS-level reactor, while still implementing the exact same `Future`/`Waker` contract described in this book.

## Work-Stealing Schedulers in Depth

### What is it?
Work stealing is the specific load-balancing strategy production multi-threaded executors use to keep every worker thread busy without a central bottleneck: each worker thread owns its own local queue of runnable tasks, pulls from that queue first, and only reaches into *another* worker's queue — "stealing" a task from the back of it — when its own queue runs dry. It solves the problem of uneven task distribution (some tasks finish faster than others, some spawn many children, some workers happen to get a burst of ready tasks) without requiring every worker to coordinate through one shared, contended queue on every single scheduling decision.

Why sweat these details as an application author rather than just trusting the runtime? Because work stealing means a task's execution can migrate to a *different OS thread* between any two of its own suspension points — invisibly, with no code of yours triggering it. That single fact is the root cause of a real, easy-to-hit footgun: ordinary `thread_local!` storage, which assumes "whichever thread touches this is *my* thread," can silently start reading a different thread's value after an `.await`, producing bugs that only show up under concurrency and are notoriously hard to reproduce. Keep that "my task might not stay on this thread" fact in mind through the rest of this section.

### How it works?

1. Each worker thread maintains a local, typically single-producer/single-consumer-optimized queue — pushing and popping from your *own* queue is cheap because there's no cross-thread contention on the common case.
2. When a worker's local queue is empty, it looks at other workers' queues (often in a randomized order, to avoid every idle worker piling onto the same busy one) and steals a batch of tasks — usually from the *opposite* end of the victim's queue (stealing from the back while the owner pushes/pops from the front) specifically to minimize contention between the owner and the thief.
3. A global injector queue typically also exists as the entry point for tasks arriving from *outside* the worker pool entirely (e.g., a call to `spawn` from a non-worker thread, or a newly woken task whose waker doesn't know which specific worker to target) — workers check this occasionally in addition to stealing from siblings.
4. This design means a task's execution can genuinely migrate between OS threads across its own suspension points — a future can be polled on worker thread 1, become `Pending`, get woken, and be polled next on worker thread 3 — which is precisely why a spawned future must be `Send`: its state has to be safely movable between threads, because the scheduler makes no promise it will stay put.

```rust
// PSEUDOCODE — purely illustrative shape of the local-queue-plus-stealing
// structure; real production schedulers (Tokio's, for instance) are
// considerably more sophisticated, with backoff strategies and batching,
// but this captures
// the essential idea.
//
// struct Worker {
//     local_queue: VecDeque<Task>,
//     id: usize,
// }
//
// impl Worker {
//     fn find_next_task(&mut self, siblings: &[Worker], injector: &GlobalQueue) -> Option<Task> {
//         self.local_queue.pop_front()
//             .or_else(|| injector.try_pop())
//             .or_else(|| siblings.iter().find_map(|w| w.steal_from_back()))
//     }
// }
```

- The preference order — local queue, then global injector, then stealing from a sibling — reflects a cost hierarchy: local access is essentially free, the injector has some but bounded contention (many workers, one queue, but relatively infrequent checks), and stealing is the most expensive path since it touches another worker's private data structure and is reserved for the case where a worker would otherwise sit idle.
- This is directly analogous to how `rayon` load-balances CPU-bound work-stealing parallelism (mentioned elsewhere in this book) — the *algorithm* is essentially the same; only the *payload* differs (short synchronous closures for rayon, potentially-long-lived, suspend-and-resume async tasks for an executor).
- A practical consequence for application code: because tasks can move between worker threads at essentially any suspension point, task-local state that assumes "I'm always on the same OS thread" (e.g., raw `thread_local!` storage used incorrectly) can behave surprisingly — this is one of the reasons runtimes provide their own task-local storage primitives (conceptually, something like `tokio::task_local!`) that are explicitly designed to travel *with* the task across worker threads, rather than being pinned to whichever thread happened to create them.

### What are similar stuff to this?

- **`rayon`'s work-stealing thread pool**: essentially the same algorithm applied to CPU-bound, non-suspending work; the "steal from the back, pop from the front" discipline and the local/global queue hierarchy are shared concepts, differing mainly in what's being scheduled (short synchronous jobs vs. long-lived pollable tasks).
- **Single-threaded (current-thread) executors**: the degenerate, no-stealing-possible case — a single-threaded runtime configuration has exactly one worker and one local queue, no injector contention, and no stealing at all; understanding work stealing also clarifies exactly what you give up (load balancing across cores) by choosing this simpler mode.
- **Operating system process schedulers (e.g., Linux's CFS with per-CPU run queues)**: OS-level schedulers use a structurally similar per-CPU-queue-plus-migration design for the same underlying reason (minimize cross-core contention while still balancing load) — async executors' work stealing is essentially a user-space, task-granularity echo of the same idea already solved at the OS process/thread level.

## `LocalSet` and `!Send` Futures

> **Tokio-specific API:** `LocalSet` is Tokio's name and shape for this concept, not a `std` or universal-across-runtimes construct. Other runtimes solve the same "run `!Send` futures on one designated thread" problem with their own APIs (e.g., `async-std` has its own task-spawning story) — the underlying idea below generalizes, the exact type and method names don't.

### What is it?
Not every future can or should be `Send` — code built around `Rc<RefCell<T>>` for cheap shared mutable state (rather than `Arc<Mutex<T>>`), or FFI bindings to single-threaded C libraries, produces futures that are structurally `!Send`. A `LocalSet` (Tokio's name for the concept; other runtimes have equivalents) is a runtime construct specifically for running such non-`Send` futures — it pins a set of tasks to run only on the single thread that's actively driving the `LocalSet`, sidestepping the `Send` requirement that ordinary multi-threaded `spawn` imposes entirely.

### How it works?

1. Ordinary `spawn` (as covered earlier in this chapter) requires `Send` because a work-stealing multi-threaded executor might move the task to any worker thread. `spawn_local` (the `LocalSet`/current-thread analog) has no such requirement, because it guarantees the task will only ever be polled by the single thread that owns the `LocalSet` — the "might migrate across workers" concern that motivates the `Send` bound simply doesn't apply.
2. A `LocalSet` must itself be actively driven — typically by `.await`ing it (or a `run_until` helper) from within an async context on the thread that created it; it doesn't get its own background thread automatically, unlike a task spawned onto a full multi-threaded runtime.
3. This creates a genuinely useful pattern for otherwise-Send-heavy applications: run the bulk of your application on a normal multi-threaded runtime, but carve out one specific thread with its own `LocalSet` for the handful of tasks that must use `Rc`-based or otherwise non-`Send` state, communicating between the two worlds via ordinary thread-safe channels.

```rust
// Illustrative — Tokio's actual API; shown conceptually.
//
// use tokio::task::LocalSet;
// use std::rc::Rc;
// use std::cell::RefCell;
//
// #[tokio::main]
// async fn main() {
//     let local = LocalSet::new();
//     let shared = Rc::new(RefCell::new(0));
//
//     local.spawn_local({
//         let shared = Rc::clone(&shared);
//         async move {
//             *shared.borrow_mut() += 1; // Rc/RefCell — fine, never leaves this thread
//         }
//     });
//
//     local.await; // drives every task spawned on this LocalSet to completion
// }
```

- `Rc::clone(&shared)` and `.borrow_mut()` would both be outright disallowed (well, `Rc` isn't `Send` so the surrounding future can't be `spawn`ed at all) on an ordinary multi-threaded `spawn` — `spawn_local` exists precisely to make this combination legal by removing the migration guarantee that makes `Send` necessary in the first place.
- `local.await` is what actually drives the `LocalSet`'s tasks — a `LocalSet` sitting unawaited does no work at all, exactly mirroring the "futures do nothing until polled" rule from the Futures chapter, just applied to a whole collection of tasks instead of one.
- Mixing `LocalSet`-based single-threaded tasks with a broader multi-threaded application is a real, supported pattern — not a fallback for "couldn't get `Send` working" — used deliberately when `Rc`/`RefCell`-based code is cheaper (no atomic refcounting, no lock contention) and provably confined to one thread's worth of work.

### What are similar stuff to this?

- **Ordinary `spawn` requiring `Send + 'static`**: the baseline this section is the exception to — understanding *why* `spawn` needs `Send` (work-stealing migration) directly explains why `spawn_local`/`LocalSet` can drop that requirement (no migration possible by construction).
- **Single-threaded (current-thread) runtime configuration**: related but distinct — a whole runtime configured as single-threaded removes the `Send` requirement for *every* task on it, while `LocalSet` lets you carve out non-`Send` tasks selectively *within* an otherwise multi-threaded application; choose `LocalSet` when only part of your workload needs this, a fully current-thread runtime when none of it needs multi-core parallelism at all.
- **Thread-local storage (`thread_local!`)**: a related single-thread-confinement tool at a different layer — `thread_local!` confines a *value* to a specific OS thread, while `LocalSet` confines a whole *task's* execution to a specific thread; both are ways of making "this doesn't need to be thread-safe" a structurally enforced fact rather than a convention.

## Timers and I/O, Conceptually

### What is it?
Timers and I/O readiness are the two most common sources of `Poll::Pending` in real async code, and both are handled by the same reactor mechanism sketched earlier in this chapter — but it's worth being explicit about what a timer future and an I/O future are actually doing internally, since "waiting" means something structurally different from a thread blocking on `sleep` or a blocking `read` call.

### How it works?

1. **Timers**: a timer future (conceptually, `tokio::time::sleep(duration)`) does not block anything when polled — on its first poll, it registers a "wake me at this deadline" entry with the runtime's timer subsystem (often a data structure like a hierarchical timer wheel, chosen specifically because it makes inserting, removing, and firing many timers cheap) and returns `Pending` immediately, freeing the calling thread to do other work. A separate part of the runtime periodically checks for expired timers and calls `.wake()` on each one's stored waker exactly once its deadline passes.
2. **I/O readiness**: an async socket read (conceptually, `tokio::net::TcpStream::read`) similarly does not block the thread — on poll, it attempts a non-blocking read at the OS level; if data is immediately available, it returns `Ready` right away; if the OS reports "would block" (no data yet), it registers interest with the reactor's OS-level readiness mechanism (`epoll` on Linux, `kqueue` on BSD/macOS, IOCP on Windows) and returns `Pending`, and the reactor's own background polling loop (usually running on a dedicated thread) calls `.wake()` the moment the OS reports the socket has become readable.
3. Both cases follow the identical shape already established for the hand-rolled `SignalOnce` example in the Futures chapter: check right now, if not ready register a waker somewhere external, return `Pending`, and trust that "somewhere external" to call `wake()` at the right moment — timers and I/O are simply two different concrete instances of "somewhere external," backed by a timer wheel and an OS readiness API respectively, rather than a hand-maintained `Mutex<SignalState>`.
4. This is exactly why blocking, synchronous I/O (`std::fs::read_to_string`, a synchronous `TcpStream::read`) doesn't compose with this model at all — those calls occupy the OS thread directly with no polling, no waker registration, and no opportunity for the executor to run anything else in the meantime, which is the root cause of the "blocking work stalls the executor" problem covered earlier in this chapter and the reason `spawn_blocking` exists as the bridge between the two worlds.

```rust
// Conceptual sketch of what a timer future's poll implementation is
// roughly doing — real implementations use timer wheels for efficiency
// rather than a plain sorted list, but the poll contract is the same.
//
// impl Future for Sleep {
//     type Output = ();
//     fn poll(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<()> {
//         if Instant::now() >= self.deadline {
//             Poll::Ready(())
//         } else {
//             self.timer_wheel.register(self.deadline, cx.waker().clone());
//             Poll::Pending
//         }
//     }
// }
```

- Every poll call re-checks the deadline rather than assuming "I already registered, I'm done" — this mirrors the general rule from the Futures chapter that you should re-clone and re-register the waker on every `Pending` return, since a future might legitimately be polled by a different waker than the one it last saw.
- The timer wheel (or equivalent) is the reactor-side data structure that makes it cheap to ask "which of these thousands of pending timers, if any, have just expired" without a linear scan on every tick — a practical necessity once an application has many concurrent timeouts/delays in flight simultaneously.
- Neither timers nor I/O readiness require a dedicated OS thread *per task* the way blocking equivalents would — one reactor thread (or even the same thread as the executor, in simpler single-threaded runtimes) can service readiness notifications for enormous numbers of concurrently-waiting tasks, which is the core scalability argument for async I/O over one-thread-per-connection designs.

### What are similar stuff to this?

- **`std::thread::sleep`**: the blocking analog — occupies an entire OS thread for the duration, completely fine for a dedicated worker thread, entirely wrong inside an async task for the same "stalls the executor" reason blocking I/O is wrong there; never call it inside an `async fn` body outside of `spawn_blocking`.
- **JavaScript's `setTimeout` and the browser event loop's timer heap**: essentially the same conceptual mechanism — register a callback plus a deadline, let the event loop's own timer bookkeeping fire it later, never blocking the single JS thread while waiting.
- **Callback-based epoll/kqueue wrappers (e.g., libevent, libuv)**: the C-level ancestors reactors are typically built on — a Rust reactor is largely a safe, `Waker`-based skin over exactly this kind of readiness-notification library, translating "fd 7 is now readable" into "call this specific task's `wake()`."
