# Channels and Message Passing

## `mpsc::channel` (Multi-Producer, Single-Consumer, Unbounded)

### What is it?

`std::sync::mpsc::channel` creates a pair of endpoints — a `Sender<T>` and a `Receiver<T>` — that let threads communicate by sending owned values instead of sharing mutable memory. "mpsc" stands for multi-producer, single-consumer: you can clone the `Sender` to hand it to many threads, but there is exactly one `Receiver`. This channel is **unbounded** (asynchronous): `send()` never blocks, it just queues the value, no matter how far behind the consumer is. It embodies Rust's preferred concurrency philosophy — "do not communicate by sharing memory; instead, share memory by communicating" — by moving ownership of a value from one thread to another rather than exposing shared mutable state.

### How it works?

1. `mpsc::channel::<T>()` returns `(Sender<T>, Receiver<T>)`, backed by an internal queue.
2. `sender.send(value)` moves `value` into the channel and returns immediately (`Result<(), SendError<T>>` — `Err` only if every receiver has been dropped, at which point the value is handed back to you inside the error).
3. `receiver.recv()` blocks until a value is available or every sender has been dropped (returning `Err(RecvError)` in that case); `try_recv()` polls without blocking; `Receiver` also implements `Iterator` directly (each `next()` call is just a blocking `recv()` that maps `Ok` to `Some` and treats disconnection as `None`), and since every `Iterator` gets `IntoIterator` for free (see the Iterators chapter), that's what actually makes `for msg in receiver` compile.
4. Because `send` moves `T` rather than sharing a reference, there is no possibility of a data race on the sent value — ownership transfers cleanly, enforced by the type system exactly like any other move.

```rust
use std::sync::mpsc;
use std::thread;

fn main() {
    let (tx, rx) = mpsc::channel::<String>();

    for id in 0..3 {
        let tx = tx.clone();
        thread::spawn(move || {
            tx.send(format!("hello from worker {id}")).unwrap();
        });
    }
    drop(tx); // drop the original sender so the channel can close

    for message in rx {
        println!("{message}");
    }
}
```

- `tx.clone()` gives each worker its own `Sender` handle to the same underlying queue — this is what makes it "multi-producer"; the `Receiver` has no equivalent `.clone()`, enforcing single-consumer at the type level.
- `drop(tx)` on the original sender is necessary here: the `for message in rx` loop only terminates once *every* clone of `tx` (including the original) has been dropped; forgetting this line would hang forever waiting for a sender that will never arrive.
- The messages can arrive in any interleaving across the three workers — the channel doesn't guarantee cross-producer ordering, only that each individual sender's messages arrive in the order it sent them (FIFO per-sender, not globally).

### What are similar stuff to this?

- **`mpsc::sync_channel`**: the bounded sibling covered next — alike in API, differs by blocking `send()` when the buffer is full; prefer unbounded `channel` when producers must never block on the consumer being slow, and you're confident memory won't grow unboundedly.
- **Shared state (`Arc<Mutex<VecDeque<T>>>`)**: could hand-roll the same producer/consumer pattern, but you'd need to manually implement blocking/waking (typically with a `Condvar`) and there's no built-in "disconnected" signal; channels give you both for free and are the idiomatic choice.
- **Async channels (`tokio::sync::mpsc`, conceptually)**: the same conceptual API, but `send`/`recv` are `async fn`s that yield to the executor instead of blocking an OS thread; use the async version inside an async runtime, the `std` version for plain OS threads.

## `mpsc::sync_channel` (Bounded / Rendezvous Channel)

### What is it?

`sync_channel(bound)` creates a channel with a fixed-capacity buffer. Once the buffer is full, `send()` **blocks** until the receiver makes room by consuming a value. This gives you backpressure: a fast producer cannot run arbitrarily far ahead of a slow consumer, which bounds memory usage and naturally throttles producers to the consumer's pace — a crucial property for long-running systems where an unbounded channel could otherwise grow without limit and exhaust memory.

### How it works?

1. `mpsc::sync_channel::<T>(bound)` — same `(Sender<T>, Receiver<T>)` shape as `channel`, but backed by a fixed-size buffer.
2. `send()` blocks if the buffer already holds `bound` items; it unblocks as soon as the receiver removes one.
3. A `bound` of `0` creates a **rendezvous channel**: there is no buffer at all, so `send()` blocks until a `recv()` is *simultaneously* ready to take the value — the two sides directly hand off, meeting at the same point in time.
4. Everything else (`recv`, `try_recv`, `Iterator` impl, multi-producer via `.clone()`, disconnect-on-drop semantics) behaves identically to the unbounded channel.

```rust
use std::sync::mpsc;
use std::thread;
use std::time::Duration;

fn main() {
    let (tx, rx) = mpsc::sync_channel::<u32>(2); // buffer holds at most 2

    let producer = thread::spawn(move || {
        for i in 0..5 {
            println!("sending {i}");
            tx.send(i).unwrap(); // blocks once 2 unconsumed items are buffered
            println!("sent {i}");
        }
    });

    thread::sleep(Duration::from_millis(200)); // let the buffer fill up first
    for _ in 0..5 {
        let value = rx.recv().unwrap();
        println!("received {value}");
        thread::sleep(Duration::from_millis(50)); // slow consumer
    }

    producer.join().unwrap();
}
```

- The producer will print `sending 0`, `sent 0`, `sending 1`, `sent 1`, `sending 2` — then block on `send(2)` until the main thread starts consuming, because the buffer (capacity 2) is now full with `0` and `1` still sitting there during the artificial sleep.
- This blocking is the entire point: it's a compile-time-enforced backpressure mechanism, not something you have to build yourself with a semaphore or a bounded queue plus a condvar.
- A bound of `0` is genuinely useful on its own (not just a degenerate case) as a pure synchronization handoff — it's how you implement a "wait until the other side is ready to receive this exact value" pattern without any buffering at all.

### What are similar stuff to this?

- **`mpsc::channel` (unbounded)**: alike in API, differs entirely in blocking behavior; prefer `sync_channel` whenever unbounded producer growth is a real risk (e.g., a fast producer and a slow, possibly-stuck consumer) — it trades throughput for a hard memory ceiling.
- **Semaphores**: conceptually related — both limit "how much work can be in flight" — but a semaphore just gates concurrency count without transferring any data, whereas `sync_channel` moves an actual value on each handoff.
- **TCP flow control**: a real-world analog at the networking layer — a bounded buffer plus blocking-until-drained is exactly how TCP prevents a fast sender from overwhelming a slow receiver; `sync_channel` is the same idea applied to in-process thread communication.

## The Oneshot Pattern

### What is it?

A "oneshot" channel is a channel designed to carry exactly one value from exactly one sender to exactly one receiver, then be done — the archetypal use case is "spawn a task, get a single result back later." The standard library doesn't ship a dedicated oneshot type, but the pattern is a single, well-known idiom, and it's worth understanding both how to build one and why a specialized oneshot (like the one in Tokio) can be cheaper than a general-purpose mpsc channel used the same way.

### How it works?

There are two common ways to build one on top of what's already covered in this book:

1. **Using `mpsc::sync_channel(1)`** (or even the unbounded `channel`) and simply sending one value: this is the pragmatic, zero-extra-code approach, since a channel that only ever transports a single message *is* a oneshot channel, just with slightly more overhead (queue machinery for a queue that never holds more than one item).
2. **Hand-rolled with `Arc<(Mutex<Option<T>>, Condvar)>`**: gives full control and mirrors how a real oneshot is implemented internally — a shared slot for the value plus a condvar to wake the waiting receiver.

```rust
use std::sync::mpsc;
use std::thread;

// Pattern 1: the pragmatic oneshot via an existing channel type.
fn compute_async(input: u32) -> mpsc::Receiver<u32> {
    let (tx, rx) = mpsc::sync_channel(1);
    thread::spawn(move || {
        let result = input * input;
        let _ = tx.send(result); // ignore error: receiver may have been dropped
    });
    rx
}

fn main() {
    let rx = compute_async(7);
    // ... do other work here while the computation runs ...
    let result = rx.recv().unwrap();
    println!("result = {result}");
}
```

- `let _ = tx.send(result)` deliberately ignores the `Result`: if the caller dropped `rx` because it no longer cares about the answer, that's a completely normal outcome for a oneshot, not an error worth propagating.
- Returning a `Receiver<T>` directly from `compute_async` gives the caller a handle representing "a value that will exist eventually" — this is conceptually a synchronous ancestor of an async `Future` (see the Futures chapter), just backed by blocking `.recv()` instead of polling.
- A dedicated oneshot type (as in Tokio) typically avoids the queue/linked-list machinery a general mpsc needs to support multiple sends and multiple producers, storing the value inline in a single `UnsafeCell`-backed slot guarded by an atomic state — faster, but only correct because it *hard-codes* the single-value, single-consumer contract that a general channel has to support dynamically.

### What are similar stuff to this?

- **`JoinHandle<T>`**: is *itself* effectively a specialized oneshot for a thread's return value — `.join()` blocks for exactly one result, exactly like `rx.recv()` above; the pattern is so common the standard library bakes it directly into `thread::spawn`.
- **`std::sync::OnceLock<T>`**: superficially similar ("gets a value exactly once") but is about lazy *shared* initialization readable by many threads afterward, not about transferring a value from one specific producer to one specific consumer.
- **Async oneshot channels (`tokio::sync::oneshot`, conceptually)**: the async-world version, where the receiver side implements `Future` so `.await`ing it yields the task instead of blocking a thread; the underlying state machine (a slot plus a way to wake the other side) is conceptually identical, just waking a `Waker` instead of a `Condvar`.

## Beyond `std`: Select, Multi-Consumer, and Crossbeam-style Ideas

### What is it?

`std::sync::mpsc` deliberately covers a narrow, common case well, but it has real gaps: no multi-consumer support (you cannot clone a `Receiver`), and no built-in way to wait on *several* channels at once and react to whichever becomes ready first. These gaps are exactly what crates like `crossbeam-channel` fill. You don't need the crate installed to understand the ideas — they're general concurrency patterns worth knowing conceptually, and they show up in other ecosystems (Go's channels + `select`, for instance) too.

### How it works?

1. **Multi-consumer (`mpmc`)**: a channel where the `Receiver` side is also cloneable, and each value sent is delivered to exactly *one* of the (possibly many) receivers — it's a shared work queue, not a broadcast. This is genuinely useful for worker-pool patterns (many workers pulling tasks from one queue) that `std::mpsc`'s single-consumer restriction cannot express without adding a `Mutex` around the one `Receiver`.
2. **`select!`**: a macro/mechanism that lets a thread wait on multiple channel operations simultaneously (e.g., "receive from channel A, or channel B, or a timeout — whichever happens first") and branch on whichever fired. Conceptually, this requires registering the waiting thread with every channel involved so any one of them can wake it, then having exactly one operation "win" and the others be retracted.
3. **Bounded/unbounded variants with better performance**: crossbeam-channel's implementation typically outperforms `std::mpsc` because it uses more specialized lock-free/low-contention internals rather than a single mutex-guarded linked list — a good illustration that "channel" is a *pattern*, and the implementation details behind the same API can vary a lot.

```rust
// Illustrative sketch of what a `select!`-style API expresses conceptually —
// this is not real std code, since std::mpsc has no select! macro.
//
// crossbeam_channel::select! {
//     recv(channel_a) -> msg => println!("got {msg:?} from A"),
//     recv(channel_b) -> msg => println!("got {msg:?} from B"),
//     default(Duration::from_millis(100)) => println!("timed out"),
// }
```

- The mental model to take away: `select` over channels is the message-passing equivalent of a `Condvar` waiting on multiple conditions at once, or of a Unix `select`/`epoll` waiting on multiple file descriptors — "wake me up when *any one* of these several things becomes ready."
- A hand-rolled emulation using only `std::mpsc` is awkward: you'd typically spawn a helper thread per channel that forwards into one shared channel, losing the ability to know *which* original channel fired without extra tagging — this is precisely the ergonomic gap dedicated `select!` support closes.
- Work-stealing thread pools (like `rayon`'s) build on multi-consumer-style queues internally: many worker threads pull from shared task queues, conceptually a many-producer-many-consumer channel optimized for the specific pattern of "distribute independent units of work."

### What are similar stuff to this?

- **`std::sync::mpsc`**: the baseline this section extends; alike in the send/receive vocabulary, differs by std being intentionally minimal (single consumer, no select); prefer std when your use case is a straightforward producer/consumer pipeline and you want zero extra dependencies.
- **Go channels + `select`**: nearly the exact same conceptual model (typed channels, blocking send/receive, `select` over several), which is unsurprising since both were influenced by Tony Hoare's CSP (Communicating Sequential Processes) formalism; the difference is Rust's ownership system additionally guarantees sent values can't be aliased after the move, which Go's channels don't enforce.
- **Actor-model frameworks** (e.g., Actix, conceptually): an "actor" is just a unit of state plus logic that owns its data exclusively and only ever touches it in response to messages arriving in its own mailbox — never through a shared reference. These frameworks build a higher-level abstraction (actors, mailboxes, supervision) on top of the same message-passing substrate; alike in "no shared mutable state, pass messages instead," differs by adding structure around lifecycle and routing; prefer raw channels for straightforward pipelines, an actor framework once you have many interacting stateful components.

## `try_recv` and Non-Blocking Polling

### What is it?
`Receiver::try_recv()` checks a channel for a pending message *without* blocking the calling thread — it returns immediately whether or not a message is available. It exists for situations where a thread cannot afford to sit idle waiting on a single channel: an event loop that needs to service several sources, a UI thread that must stay responsive, or any polling-style architecture where blocking indefinitely on `recv()` isn't an option.

### How it works?

```rust
use std::sync::mpsc::{self, TryRecvError};
use std::thread;
use std::time::Duration;

fn main() {
    let (tx, rx) = mpsc::channel::<u32>();

    thread::spawn(move || {
        thread::sleep(Duration::from_millis(150));
        tx.send(99).unwrap();
    });

    loop {
        match rx.try_recv() {
            Ok(value) => {
                println!("got {value}");
                break;
            }
            Err(TryRecvError::Empty) => {
                println!("nothing yet, doing other work...");
                thread::sleep(Duration::from_millis(30));
            }
            Err(TryRecvError::Disconnected) => {
                println!("sender gone, giving up");
                break;
            }
        }
    }
}
```

- `try_recv()` returns `Result<T, TryRecvError>` with exactly two failure modes: `Empty` (no message right now, but the channel is still open — try again later) and `Disconnected` (every `Sender` has been dropped, so no message will *ever* arrive — stop polling, it will never succeed).
- The distinction between `Empty` and `Disconnected` is exactly what makes `try_recv` usable in a polling loop: `Empty` is a normal, expected outcome you loop past, while `Disconnected` is a terminal signal you must handle differently (typically by breaking out or propagating an error), and conflating the two would either spin forever after disconnect or bail out prematurely on a merely-slow producer.
- Busy-polling with `try_recv` in a tight loop burns CPU for no benefit — this pattern is only appropriate when the thread genuinely has other useful work to interleave between checks (as sketched above with a sleep as a stand-in), or when integrated into a larger event loop that's also polling other sources; if a thread's *only* job is waiting on one channel, plain blocking `recv()` is simpler and strictly cheaper.

### What are similar stuff to this?

- **`recv_timeout(duration)`**: a middle ground between blocking `recv()` and non-blocking `try_recv()` — blocks, but only up to a bound, returning `Err(RecvTimeoutError::Timeout)` if nothing arrives in time; prefer it over a hand-rolled `try_recv` sleep loop whenever you just need "wait, but not forever."
- **Non-blocking I/O (`read`/`write` returning `WouldBlock`)**: the same non-blocking-check pattern at the OS I/O layer — `TryRecvError::Empty` is conceptually the channel equivalent of `std::io::ErrorKind::WouldBlock`, both meaning "nothing to do right now, don't wait, come back later."
- **Async `poll`-based futures** (see the Futures chapter): `try_recv`'s "check once, don't block, get told to come back later" shape is the direct conceptual ancestor of `Future::poll` returning `Poll::Pending` — async channels (`tokio::sync::mpsc`) essentially replace the busy-poll loop shown above with a proper waker registration, giving you the non-blocking-check semantics without the CPU cost.

## Disconnect Detection and Lifecycle Semantics

### What is it?
Channel "disconnection" is what happens when one side of a channel becomes permanently unreachable from the other's perspective — every `Sender` clone has been dropped (the receiver's future `recv()`s can never succeed again) or the single `Receiver` has been dropped (further `send()`s are pointless, since nothing will ever read them). Understanding exactly when disconnection is detected, and what it does and doesn't guarantee, avoids both hung programs and silently-dropped data.

### How it works?

1. Disconnection is tracked by the channel's internal shared state, updated via ordinary `Drop` glue on `Sender`/`Receiver` — there is no polling or timeout involved; the moment the last relevant handle is dropped, the channel's state flips, and any *already-blocked* call wakes up immediately with an error rather than waiting for some external check.
2. From the receiving side: `recv()` returns `Err(RecvError)` once every `Sender` (including all clones) has been dropped and the internal buffer is empty; if there are still buffered messages, `recv()` drains those first — disconnection only manifests once there is truly nothing left to receive.
3. From the sending side: `send(value)` returns `Err(SendError(value))` the moment the single `Receiver` has been dropped — critically, the value you tried to send is handed back to you inside the error, so a disconnect doesn't silently swallow data; the caller can inspect or reuse it.
4. Disconnection is a one-way, permanent state — a channel cannot "reconnect" once every handle on one side is gone; a fresh channel (a new pair from `channel()`/`sync_channel()`) is the only way to re-establish communication.

```rust
use std::sync::mpsc;

fn main() {
    let (tx, rx) = mpsc::channel::<String>();
    drop(rx); // simulate the receiver going away first

    match tx.send(String::from("anyone listening?")) {
        Ok(()) => println!("sent"),
        // `SendError<T>` is a tuple struct with one field — `SendError(value)`
        // destructures it positionally, the same way you'd destructure any
        // other single-field tuple struct like `Wrapper(inner)`.
        Err(mpsc::SendError(value)) => {
            println!("nobody was listening, got back: {value}");
        }
    }
}
```

- Dropping `rx` before calling `send` means the very first `send` fails immediately — no blocking, no delay; the `SendError` return happens synchronously as soon as the channel's internal state reflects the missing receiver.
- Getting the original `value` back out of `SendError` is a deliberate design choice distinguishing Rust's channels from many other languages' "fire and forget, silently drop on disconnect" semantics — it lets calling code decide what to do with an undeliverable value (log it, retry on a different channel, fall back to a default) instead of losing it.
- A common real bug shape is the mirror image of this example: forgetting to `drop` the original `Sender` after cloning it to worker threads (as shown in the very first section of this chapter) leaves one extra live `Sender` handle around, which means the receiver's `for message in rx` loop — or a final blocking `recv()` — never sees a `Disconnected`/`Err` and hangs forever, waiting for a sender that will genuinely never send again but also never goes away.

### What are similar stuff to this?

- **TCP connection close (FIN/RST)**: a close real-world analog — a TCP socket's peer closing the connection is detected asynchronously by the OS and surfaced to blocked reads/writes immediately, exactly like a channel's disconnect unblocking a waiting `recv()`; both are "the other side is provably gone, stop waiting" signals rather than timeouts.
- **`Weak<T>` references becoming unable to upgrade**: a different flavor of the same "the other side might already be gone" problem — `Weak::upgrade()` returning `None` once the last `Rc`/`Arc` strong reference is dropped is conceptually parallel to a channel's `Disconnected` error, both being ways of safely detecting a resource's owner has gone away without causing a use-after-free.
- **Dropping a `JoinHandle` without joining**: contrasted rather than alike — a detached `JoinHandle` gives you *no* disconnect signal at all (the thread just keeps running, or finishes silently); channels are specifically better here because both sides get an explicit, checkable signal the moment the other side becomes unreachable.

## `select` Over Multiple Channels, Conceptually

### What is it?
"Select" is the general operation of waiting on several channel operations at once and proceeding with whichever becomes ready first, without knowing in advance which one that will be. `std::sync::mpsc` has no built-in `select!` macro, so this section explains the concept precisely — the registration/wakeup mechanism underneath — using only what's already in this chapter, so the idea transfers directly to `crossbeam_channel::select!` or async `select!` macros when you encounter them.

### How it works?

1. A naive approach — calling `rx_a.recv()` then, if that's empty, `rx_b.recv()` — doesn't work, because blocking `recv()` on `rx_a` first means you can't notice `rx_b` becoming ready while still waiting on `rx_a`; you'd need to somehow wait on *both at once*.
2. The general mechanism a real `select!` uses: register the waiting thread's intent to be woken with *every* channel involved simultaneously, then block once on a single shared signal; whichever channel's operation completes first fires that shared signal, the thread wakes, determines which specific operation actually succeeded, and "unregisters" from the others.
3. A simplified, illustrative version of that idea, built by hand from primitives already covered in this chapter — forwarding two channels into one shared channel, with tagging to recover which source fired. **Caveat**: this forwarder-thread version is purely for building intuition about what `select` accomplishes; it is not something you'd actually write in production code (real code should reach for `crossbeam_channel::select!` or an async `select!`, both explained right after the example):

```rust
use std::sync::mpsc;
use std::thread;
use std::time::Duration;

enum Source {
    A(u32),
    B(String),
}

fn main() {
    let (tx_a, rx_a) = mpsc::channel::<u32>();
    let (tx_b, rx_b) = mpsc::channel::<String>();
    let (tx_merged, rx_merged) = mpsc::channel::<Source>();

    // Forwarder threads: each moves messages from its own channel into the
    // shared merged channel, tagging them so the origin isn't lost — this
    // is the manual emulation of "registering interest with both sources."
    let tx_merged_a = tx_merged.clone();
    thread::spawn(move || {
        if let Ok(v) = rx_a.recv() {
            let _ = tx_merged_a.send(Source::A(v));
        }
    });
    thread::spawn(move || {
        if let Ok(v) = rx_b.recv() {
            let _ = tx_merged.send(Source::B(v));
        }
    });

    thread::spawn(move || {
        thread::sleep(Duration::from_millis(50));
        tx_b.send(String::from("from B")).unwrap();
    });
    thread::spawn(move || {
        thread::sleep(Duration::from_millis(150));
        tx_a.send(7).unwrap();
    });

    // Whichever source fires first arrives here — this IS select's effect,
    // just implemented with an extra layer of forwarding threads instead
    // of a single primitive wait.
    match rx_merged.recv().unwrap() {
        Source::A(v) => println!("A won with {v}"),
        Source::B(s) => println!("B won with {s}"),
    }
}
```

- This hand-rolled version genuinely reproduces `select`'s externally-visible behavior (react to whichever source is ready first) but at the cost of one extra OS thread per source — a real `select!` implementation avoids that entirely by registering the *same* single waiting thread with every source directly (via lower-level primitives like condvars or, in the async world, wakers), which is both cheaper and doesn't require spinning up throwaway forwarding threads.
- The `Source` enum tagging is the same idea a real `select!` macro's generated code performs internally — since the whole point of racing several *differently-typed* channels is to still know afterward which one actually won and what type its payload is.
- This is precisely why `std::sync::mpsc` alone is an awkward fit for select-heavy code, and why reaching for `crossbeam_channel` (which implements real select support directly, without forwarding threads) is the practical answer once you need this pattern more than once or twice in a codebase.

### What are similar stuff to this?

- **Unix `select`/`poll`/`epoll`**: the OS-level namesake and direct inspiration — waiting on multiple file descriptors for readiness follows exactly the same "register interest with several sources, wake on whichever fires first" shape, just at the level of file descriptors instead of typed channels.
- **`tokio::select!`**: the async-world equivalent, and generally the more practical tool if you're already inside an async runtime — it races multiple `.await`-able futures (which can wrap channel receives, timers, or anything else) and, as covered in the Async/Await chapter, drops the losing branches' futures automatically as part of normal cancellation semantics, with no forwarding threads needed.
- **`Condvar::wait_while` on shared state guarded by one `Mutex`**: an alternative way to wait on "any of several conditions" when the several sources can be modeled as fields of one shared, mutex-guarded struct rather than separate channels — trades the type-safety and message-passing ergonomics of channels for a single shared-state rendezvous point.
