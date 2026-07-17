# Threads and Shared State

## Spawning Threads with `thread::spawn` and `JoinHandle`

### What is it?

`std::thread::spawn` creates a new OS thread and runs a closure on it. It's the foundation of Rust's concurrency story: a thin, safe wrapper around the operating system's native thread creation (`pthread_create` on Unix, `CreateThread` on Windows), enforced at compile time by the `Send + 'static` bounds discussed in the Send/Sync chapter. You reach for it when you have genuinely parallel work — CPU-bound computation, or blocking I/O you want to run alongside other work — and don't need the lighter-weight cooperative scheduling that async tasks provide.

### How it works?

1. `thread::spawn(f)` takes an `FnOnce() -> T` closure bounded by `Send + 'static`, starts an OS thread running it, and immediately returns a `JoinHandle<T>` — it does not block the caller.
2. The new thread runs independently; if you drop the `JoinHandle` without joining, the thread keeps running detached in the background.
3. Calling `.join()` on the handle blocks the current thread until the spawned thread finishes, and returns `Result<T, Box<dyn Any + Send>>` — `Err` if the spawned thread panicked.
4. A panic in a spawned thread does **not** crash the process or other threads by default; it unwinds just that thread and is captured by `.join()`.

```rust
use std::thread;

fn main() {
    let handle = thread::spawn(|| {
        let sum: u64 = (1..=1000).sum();
        sum
    });

    println!("main thread keeps going while the sum is computed");

    match handle.join() {
        Ok(sum) => println!("sum = {sum}"),
        Err(_) => eprintln!("worker thread panicked"),
    }
}
```

- `handle.join()` returning a `Result` is Rust's way of surfacing "the other thread might have panicked" without silently losing that information, unlike many languages where a background thread's panic vanishes.
- The closure's return value `T` must also be `Send`, since it travels from the worker thread back to whichever thread calls `.join()`.
- The `Err` variant's payload type is `Box<dyn Any + Send>` — `panic!`'s argument, type-erased, since a panic can be given any `Send` value (usually a `&str` or `String`, but not necessarily). Getting the message back out requires a runtime downcast:

```rust
use std::thread;

fn main() {
    let handle = thread::spawn(|| {
        panic!("worker exploded");
    });

    match handle.join() {
        Ok(()) => println!("worker finished normally"),
        Err(payload) => {
            if let Some(msg) = payload.downcast_ref::<&str>() {
                println!("worker panicked with: {msg}");
            } else if let Some(msg) = payload.downcast_ref::<String>() {
                println!("worker panicked with: {msg}");
            } else {
                println!("worker panicked with a non-string payload");
            }
        }
    }
}
```

- `downcast_ref::<T>()` returns `Option<&T>` — `Some` only if the erased payload's concrete type actually matches `T`; `panic!("literal")` produces a `&'static str` payload, while `panic!("{}", computed)` produces a `String`, which is why real code typically checks both.
- Because `spawn` requires `'static`, closures that borrow local stack data need `move` and either owned data or `Arc`-wrapped shared data — you cannot capture a plain `&local_variable` since the compiler can't prove the spawned thread won't outlive it. The root cause is that `spawn` returns immediately and hands you a detachable `JoinHandle` — nothing forces the caller to `.join()` before its own stack frame (and thus `local_variable`) goes away, so the compiler has to assume the worst case: the thread could still be running long after the borrow would have gone stale. Scoped threads, covered later in this chapter, close exactly this gap by making the join mandatory and compiler-enforced.

### What are similar stuff to this?

- **`thread::Builder`**: the configurable version of `spawn` — lets you set a thread name (useful in debuggers/panics) and stack size before spawning; alike in producing a `JoinHandle`, differs in returning `io::Result` since OS thread creation can fail; prefer it when you need a named thread pool or non-default stack size.
- **Async tasks (`tokio::spawn` etc.)**: superficially similar API (`spawn` + a handle you can await), but tasks are cooperatively scheduled green threads multiplexed onto a small pool of OS threads, not 1:1 OS threads; prefer OS threads for CPU-bound or blocking work, tasks for I/O-bound work with high concurrency (thousands of tasks would mean thousands of OS threads, which doesn't scale).
- **`std::process::Command`**: spawns a whole new *process*, not a thread — no shared memory at all, communication only via pipes/exit codes; choose it for isolation and using external programs, threads for shared-memory parallelism within one process.

## `Mutex<T>`

### What is it?

`Mutex<T>` (mutual exclusion) is a lock that wraps a value and ensures only one thread can access it at a time. Unlike mutexes in C or C++, Rust's `Mutex<T>` **owns the data it protects** rather than being a bare lock you remember to pair with the right variable — you cannot get at the `T` without going through the lock, so it is structurally impossible to forget to lock before touching the data.

### How it works?

1. `Mutex::new(value)` wraps a value.
2. `.lock()` blocks until the lock is acquired, then returns `LockResult<MutexGuard<'_, T>>` — `Err` only if the mutex was *poisoned* (a previous holder panicked while holding the lock).
3. `MutexGuard` implements `Deref`/`DerefMut` to `T`, so you use it like a smart pointer to the inner value.
4. When the guard is dropped (end of scope), the lock is released automatically — RAII guarantees you cannot forget to unlock, even when unwinding through a panic.

```rust
use std::sync::{Arc, Mutex};
use std::thread;

fn main() {
    let counter = Arc::new(Mutex::new(0));
    let mut handles = vec![];

    for _ in 0..10 {
        let counter = Arc::clone(&counter);
        handles.push(thread::spawn(move || {
            let mut guard = counter.lock().unwrap();
            *guard += 1;
            // guard dropped here, lock released
        }));
    }

    for h in handles {
        h.join().unwrap();
    }

    println!("total = {}", *counter.lock().unwrap());
}
```

- `Arc::clone(&counter)` bumps the atomic refcount so each thread gets its own owning handle to the *same* underlying `Mutex`; this `Arc<Mutex<T>>` pairing is the idiomatic shared-mutable-state pattern.
- `.lock().unwrap()` is common in examples; in production code you'd usually decide deliberately how to handle poisoning rather than blindly unwrapping, since a panic in one thread poisoning the mutex will then panic every other thread that tries to lock it (unless you use `.into_inner()` to recover the poisoned value).

Concretely, poisoning cascades like this:

```rust
use std::sync::{Arc, Mutex};
use std::thread;

fn main() {
    let data = Arc::new(Mutex::new(0));

    let data2 = Arc::clone(&data);
    let _ = thread::spawn(move || {
        let _guard = data2.lock().unwrap();
        panic!("oops, this thread dies while holding the lock");
    })
    .join(); // the panic is caught here, but the mutex is now poisoned

    // Every subsequent .lock().unwrap() on `data` now panics too, even
    // though this thread did nothing wrong itself:
    let result = data.lock();
    println!("is poisoned: {}", result.is_err());
}
```

- One thread's panic while holding the guard is enough to poison the `Mutex` permanently — every future `.lock()` call from *any* thread returns `Err(PoisonError)` instead of ever succeeding again, unless someone explicitly recovers the value with `.into_inner()` on the `PoisonError`. A single unhandled panic in a shared-lock codebase can therefore quietly turn into "every thread touching this data starts panicking too."
- Holding the guard for as short a time as possible (e.g., not across an `.await` or a blocking call) avoids contention; a common bug is holding a guard longer than necessary and serializing work that didn't need to be serialized.
- **UB/footgun note**: `Mutex<T>` prevents *data races* (the compiler-checked kind), but it does not prevent **deadlocks** — locking two mutexes in inconsistent order across threads is a classic bug that compiles fine and hangs at runtime. Rust's safety guarantees are about memory safety, not liveness.

### What are similar stuff to this?

- **`RwLock<T>`**: alike in protecting shared data, differs by allowing many concurrent readers *or* one exclusive writer instead of always-exclusive access; prefer it when reads vastly outnumber writes.
- **`parking_lot::Mutex`** (external crate, conceptually): a faster, non-poisoning alternative with a smaller guard and no OS-level fairness guarantees baked in; alike in API shape, differs by never poisoning (a panicking holder just unlocks normally) and being generally faster under contention; prefer when poisoning semantics are unwanted and you're willing to add a dependency.
- **Atomics (`AtomicUsize`, etc.)**: alike in protecting a single value across threads, differs by using lock-free hardware instructions instead of blocking; prefer atomics for simple counters/flags where the operation maps directly to a hardware instruction, `Mutex` for anything more complex (multiple fields, invariants spanning fields, non-trivial types).

## `RwLock<T>`

### What is it?

`RwLock<T>` (read-write lock) is a synchronization primitive that distinguishes between shared (read) access and exclusive (write) access, allowing any number of readers *or* a single writer at a time, but never both simultaneously. It's the right tool when your access pattern is read-heavy: `Mutex` would serialize every reader unnecessarily, while `RwLock` lets them proceed in parallel.

### How it works?

1. `.read()` returns a `RwLockReadGuard` — many of these can be held concurrently.
2. `.write()` returns a `RwLockWriteGuard` — exclusive; blocks until all readers and any other writer have released.
3. Like `Mutex`, both methods return `LockResult<...>` and can be poisoned by a panicking holder.
4. The exact fairness policy (whether waiting writers can starve behind a stream of readers, or vice versa) is **platform-dependent** — the standard library does not guarantee a specific fairness algorithm.

```rust
use std::sync::{Arc, RwLock};
use std::thread;

fn main() {
    let data = Arc::new(RwLock::new(vec![1, 2, 3]));

    let reader_handles: Vec<_> = (0..3)
        .map(|_| {
            let data = Arc::clone(&data);
            thread::spawn(move || {
                let guard = data.read().unwrap();
                println!("reader sees: {:?}", *guard);
            })
        })
        .collect();

    for h in reader_handles {
        h.join().unwrap();
    }

    {
        let mut guard = data.write().unwrap();
        guard.push(4);
    }
}
```

- Multiple readers running the closure can genuinely execute in parallel — none of them block each other, unlike the equivalent `Mutex` version.
- The write block is scoped tightly (`{ ... }`) so the exclusive lock is held for the minimum necessary time, letting readers resume as soon as possible.
- Because fairness isn't guaranteed, a write-starved `RwLock` under a flood of readers is a real possibility on some platforms — if writer latency matters, measure it, don't assume.

### What are similar stuff to this?

- **`Mutex<T>`**: alike in guarding data behind a lock, differs by not distinguishing reader/writer access at all; prefer `Mutex` when writes are frequent or reads are cheap enough that the reader/writer bookkeeping overhead isn't worth it.
- **`AtomicPtr` + epoch-based reclamation (crossbeam-epoch, conceptually)**: a lock-free alternative achieving similar "many readers, occasional writer" goals without blocking at all; alike in read-heavy optimization, differs by being far more complex and avoiding OS-level blocking entirely; prefer only when `RwLock` contention is a measured bottleneck.
- **`std::sync::OnceLock`**: alike in supporting concurrent reads, differs by only ever being written once; prefer it for lazy global initialization instead of an `RwLock<Option<T>>`.

## `Condvar`

### What is it?

A `Condvar` (condition variable) lets threads sleep until notified that some condition might now be true, instead of busy-polling a flag in a loop. It's always used together with a `Mutex` — the mutex protects the shared condition state, and the condvar provides the "sleep until poked" mechanism, atomically releasing the mutex while waiting and reacquiring it upon waking.

### How it works?

1. A thread locks the associated `Mutex`, checks the condition, and if it's not yet true, calls `condvar.wait(guard)`, which atomically unlocks the mutex and blocks.
2. Another thread locks the mutex, changes the state, and calls `condvar.notify_one()` or `notify_all()`.
3. The waiting thread wakes up, **reacquires the mutex**, and `.wait()` returns the guard — but it must re-check the condition in a loop, because of *spurious wakeups* (a wait can return without an actual `notify` call — the underlying OS primitive is allowed to wake a waiter early for its own implementation reasons, with no promise tied to your specific condition) and because another thread might have grabbed the state first.

```rust
use std::sync::{Arc, Condvar, Mutex};
use std::thread;

fn main() {
    let pair = Arc::new((Mutex::new(false), Condvar::new()));
    let pair2 = Arc::clone(&pair);

    thread::spawn(move || {
        let (lock, cvar) = &*pair2;
        let mut ready = lock.lock().unwrap();
        *ready = true;
        cvar.notify_one();
    });

    let (lock, cvar) = &*pair;
    let mut ready = lock.lock().unwrap();
    while !*ready {
        ready = cvar.wait(ready).unwrap();
    }
    println!("worker signaled readiness");
}
```

- The `while !*ready` loop — not an `if` — is mandatory: `.wait()` can spuriously return, so you must always re-check the actual condition after waking, never assume the wake-up implies the condition holds.
- `cvar.wait(ready)` consumes the guard and returns a new one once reacquired, which is why the loop reassigns `ready = cvar.wait(ready).unwrap()`.
- `notify_one` wakes at most one waiter; `notify_all` wakes every waiter — using the wrong one is a common source of "why is this thread never waking up" bugs when multiple waiters are involved but only `notify_one` was called.

### What are similar stuff to this?

- **Channels (`mpsc`)**: often replace condvars entirely for producer/consumer signaling; alike in "wait for something to happen," differs by transferring actual data rather than just a wake signal; prefer channels when you're also passing data, condvars for pure state-change notification tied to a `Mutex`-protected invariant.
- **Thread parking (below)**: a lighter-weight, single-thread-targeted wake mechanism; alike in blocking until signaled, differs by not requiring an associated mutex or shared condition variable; prefer parking for simple one-to-one "pause this specific thread" cases.
- **Async `Notify`/`watch` channels (tokio, conceptually)**: the async-world equivalent of a condvar, waking a task instead of blocking an OS thread; same conceptual pattern, different scheduling substrate.

## Scoped Threads

### What is it?

Scoped threads (`std::thread::scope`, stabilized in Rust 1.63) let spawned threads borrow data from the parent stack frame *without* needing `'static` or `Arc`, because the API guarantees — at compile time — that the scope cannot end until every thread spawned within it has finished. This closes a long-standing ergonomic gap: before scoped threads, borrowing local data across `thread::spawn` required unsafe code or ceremony like `Arc`, even for clearly-structured, short-lived parallelism.

### How it works?

1. `thread::scope(|s| { ... })` takes a closure that receives a `Scope` handle `s`.
2. Inside, `s.spawn(closure)` spawns a thread whose closure can borrow anything with a lifetime that outlives the scope — including local stack variables in the enclosing function.
3. `thread::scope` does not return until **every** thread spawned via `s` has completed (it joins them all implicitly), so the borrows are always valid for the threads' entire lifetime.
4. Because of this guarantee, the compiler can soundly allow non-`'static`, non-owned borrows into the spawned closures.

```rust
use std::thread;

fn main() {
    let numbers = vec![1, 2, 3, 4, 5, 6];
    let mid = numbers.len() / 2;
    let (left, right) = numbers.split_at(mid);

    let (sum_left, sum_right) = thread::scope(|s| {
        let handle_left = s.spawn(|| left.iter().sum::<i32>());
        let handle_right = s.spawn(|| right.iter().sum::<i32>());
        (handle_left.join().unwrap(), handle_right.join().unwrap())
    });

    println!("{} + {} = {}", sum_left, sum_right, sum_left + sum_right);
}
```

- Neither closure needs `move` or `Arc`; both borrow directly from `left`/`right`, which are slices into the parent's `numbers` — impossible with plain `thread::spawn` without extra indirection.
- If any spawned thread panics, `thread::scope` propagates the panic after joining the rest, so you don't leak threads on the error path.
- This is the idiomatic tool for "fan out over a fixed, known-in-advance chunk of borrowed data and fan back in" — classic data-parallel patterns like parallel map-reduce over slices.

### What are similar stuff to this?

- **`rayon::scope`/`rayon::join`** (external crate, conceptually): a higher-level, work-stealing take on the same idea, automatically balancing many small tasks across a thread pool instead of one OS thread per `spawn` call; prefer `rayon` for fine-grained data parallelism over many items, `thread::scope` for a small, fixed number of coarse-grained tasks.
- **Plain `thread::spawn` + `Arc`**: alike in achieving parallelism over shared data, differs by requiring shared ownership (and often cloning) instead of borrowing; prefer scoped threads whenever the parallel work is naturally bounded by an enclosing function call, `Arc` when threads must outlive the spawning frame.
- **Async task spawning with borrowed data**: notably *harder* than scoped threads, because async tasks can be arbitrarily delayed or moved between executor threads, so `tokio::spawn` requires `'static` with no scoped equivalent in the standard async model — this is one place threads are actually more flexible than tasks.

## Thread Parking

### What is it?

Parking (`std::thread::park` / `Thread::unpark`) is the most primitive thread-blocking mechanism in the standard library: a thread calls `park()` to sleep until someone calls `unpark()` on its `Thread` handle. It's the low-level building block that higher-level primitives like `Condvar` and channels are conceptually related to, useful when you want to hand-roll a simple wait/notify protocol between exactly one waiter and one or more notifiers without the overhead of a `Mutex`+`Condvar` pair.

### How it works?

1. `thread::park()` blocks the *current* thread until it is unparked.
2. Any other thread holding that thread's `Thread` handle (from `thread::current()` or a `JoinHandle::thread()`) can call `.unpark()` to wake it.
3. Crucially, each thread carries a single-slot "unpark token": calling `unpark()` before the target thread parks is not lost — the next `park()` call returns immediately instead of blocking. This avoids the classic **missed-wakeup race**: without the token, if thread B calls `unpark()` *before* thread A has actually called `park()` yet, that signal would have nowhere to go and would simply be dropped — thread A would then call `park()` afterward and block forever, having missed a wakeup that already happened. The single-slot token sidesteps this by letting the wakeup "wait" for the park, but only for *one* pending unpark; calling `unpark()` twice in a row before a single `park()` still only consumes one token.
4. `park_timeout(duration)` bounds how long the park can last, turning it into a "wait, but give up after a while" primitive.

```rust
use std::thread;
use std::time::Duration;

fn main() {
    let worker = thread::spawn(|| {
        println!("worker: waiting for permission to proceed");
        thread::park();
        println!("worker: unparked, continuing");
    });

    thread::sleep(Duration::from_millis(50));
    println!("main: granting permission");
    worker.thread().unpark();

    worker.join().unwrap();
}
```

- `worker.thread()` gives the main thread a handle to the *worker's* `Thread` object, which is what exposes `.unpark()` — you always unpark a specific thread, never "some thread."
- Because the unpark token survives an early `unpark()` call, this code is safe even if `unpark()` happened to run before `park()` (e.g., if the sleep were removed) — no missed-wakeup, unlike a naive flag-based busy loop without synchronization.
- Parking is `unsafe`-free and simple, but it does not compose well for multiple independent conditions or multiple waiters — that's exactly the gap `Condvar` fills with its associated-`Mutex` design.

### What are similar stuff to this?

- **`Condvar`**: alike in "block until told to wake up," differs by supporting an arbitrary shared condition and multiple waiters coordinated through a `Mutex`; prefer parking for a single, simple one-shot or repeated wake signal to one specific thread, `Condvar` for anything richer.
- **Channels (`mpsc::sync_channel` with capacity 0)**: can implement a similar rendezvous pattern by sending a unit value as the "go" signal; alike in producer/consumer wake-up, differs by also being usable for actual data transfer; prefer parking when there's truly no data to send, just a wake-up.
- **Async `Waker`** (see the Futures chapter): the async analog — instead of parking an OS thread, a future stores a `Waker` and the executor re-polls the task when woken; same underlying "sleep until notified" idea, different execution model (cooperative tasks instead of OS threads).
