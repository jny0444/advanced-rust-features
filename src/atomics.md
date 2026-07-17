# Atomics and Memory Ordering

## Atomic Types (`AtomicUsize`, `AtomicBool`, `AtomicPtr`, ...)

### What is it?

Atomic types are wrappers (`AtomicUsize`, `AtomicI32`, `AtomicBool`, `AtomicPtr<T>`, and friends) around primitive values that guarantee every operation on them — reads, writes, increments, swaps — executes as a single, indivisible hardware instruction, with no possibility of another thread observing a half-completed operation. They exist for building lock-free concurrent algorithms and simple shared counters/flags without paying for a full `Mutex`, and they are the actual foundation that `Mutex`, `Arc`, and channels are built on top of.

### How it works?

1. Every atomic type wraps a `Cell`-like value but forbids plain reads/writes; instead you call explicit methods: `.load()`, `.store()`, `.swap()`, `.fetch_add()`, `.compare_exchange()`, etc.
2. Every method takes an `Ordering` parameter, telling the compiler and CPU how much this operation is allowed to be reordered relative to surrounding memory accesses (covered in depth below).
3. Under the hood these compile to actual atomic CPU instructions (`LOCK XADD`, `CMPXCHG` on x86; `LDXR`/`STXR`/`CAS` on ARM) — this is real hardware support, not a software emulation. You don't need to know these mnemonics to use atomics correctly; they're mentioned here only to underline that "atomic" means the CPU itself guarantees indivisibility, not a Rust-level trick.
4. Because the operations are atomic at the hardware level, `AtomicUsize` is `Sync` even though `Cell<usize>` is not — this is the entire reason atomics exist as distinct types instead of just being "a `Cell` you're allowed to share."

Every atomic method below takes an `Ordering` argument — a quick intuition before the next section covers it properly: atomicity alone only guarantees a single operation on a single variable can't be observed half-done. It says nothing about *when*, relative to a thread's other memory accesses, that operation becomes visible to other threads, or whether the CPU/compiler is allowed to reorder it past neighboring reads and writes. `Ordering` is the knob that controls that second, separate concern. In the example below, `Ordering::Relaxed` is the "don't worry about it" setting — appropriate here specifically because the count is the *only* thing being coordinated.

```rust
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::thread;

fn main() {
    let counter = Arc::new(AtomicUsize::new(0));
    let mut handles = vec![];

    for _ in 0..10 {
        let counter = Arc::clone(&counter);
        handles.push(thread::spawn(move || {
            for _ in 0..1000 {
                counter.fetch_add(1, Ordering::Relaxed);
            }
        }));
    }

    for h in handles {
        h.join().unwrap();
    }

    println!("total = {}", counter.load(Ordering::Relaxed));
}
```

- `fetch_add(1, Ordering::Relaxed)` atomically reads the current value, adds 1, and stores the result, returning the *previous* value — no two threads can ever interleave and lose an increment, unlike the naive `Cell<usize>` version discussed in the Send/Sync chapter.
- `Ordering::Relaxed` is sufficient here because the only invariant we care about is the total count being correct; we're not using this counter to guard access to any *other* memory.
- No `Mutex`, no blocking, no `.lock()` — just direct hardware-backed atomicity, which is why atomics are dramatically cheaper than a mutex for simple counters/flags under contention.

### What are similar stuff to this?

- **`Mutex<T>`**: alike in providing safe concurrent mutation, differs by blocking threads and supporting arbitrary types/invariants rather than single machine-word operations; prefer `Mutex` once you need to update more than one related value atomically as a unit.
- **`Cell<T>`**: structurally similar (interior mutability, no locking), but `Cell` has zero synchronization and is `!Sync`; atomics are essentially "`Cell` with hardware-guaranteed thread safety" at the cost of requiring specific primitive-sized types.
- **`AtomicPtr<T>`**: same atomicity guarantees as the numeric atomics but for raw pointers, forming the backbone of lock-free data structures (lock-free stacks, hazard pointers, epoch-based reclamation); prefer it only when building genuinely lock-free structures — it's easy to introduce UB by dereferencing a swapped-out pointer without a reclamation scheme.

## Memory Ordering: `Relaxed`, `Acquire`, `Release`, `AcqRel`, `SeqCst`

### What is it?

Memory ordering controls how an atomic operation constrains the compiler's and CPU's freedom to reorder memory accesses around it. Modern CPUs and compilers aggressively reorder loads and stores for performance as long as *single-threaded* observable behavior is unchanged — but that reordering can break multi-threaded algorithms that depend on operations becoming visible to other threads in a particular order. `Ordering` is how you tell the atomic operation exactly how much reordering protection you need — from none (`Relaxed`) to total (`SeqCst`).

### How it works?

Rust exposes five orderings from `std::sync::atomic::Ordering`, each giving progressively stronger guarantees. Fair warning: `Acquire`/`Release` are genuinely one of the harder ideas in this book to fully internalize on a first pass — the definitions below will make more precise sense once you've also read the "Happens-Before Relationship" section right after this one, so consider circling back and re-reading this section again afterward if it doesn't fully click yet.

1. **`Relaxed`**: only guarantees the operation itself is atomic (no partial reads/writes, no lost updates). No ordering guarantee relative to *other* memory operations on the same or different threads. Use for counters/statistics where you only care about the final atomic value, not about synchronizing access to other data.
2. **`Release`**: used on a *store*. Guarantees that all memory writes that happened before this store (in program order, on this thread) become visible to any thread that later does an `Acquire` load of the same atomic and sees this store's value. This is how you "publish" data to other threads.
3. **`Acquire`**: used on a *load*. Guarantees that all memory writes made by the thread that did the matching `Release` store (and became visible by that point) are now visible to *this* thread after the load. This is how you "receive" published data.
4. **`AcqRel`**: for operations that both read and write (like `fetch_add`, `compare_exchange`) — combines `Acquire` semantics for the read part and `Release` semantics for the write part.
5. **`SeqCst`** (sequentially consistent): the strongest ordering — all `SeqCst` operations across all threads appear to happen in one single global total order that every thread agrees on, in addition to the `Acquire`/`Release` guarantees. It's the easiest to reason about and the most expensive.

```rust
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::Arc;
use std::thread;

fn main() {
    let data = Arc::new(AtomicUsize::new(0));
    let ready = Arc::new(AtomicBool::new(false));

    let (data2, ready2) = (Arc::clone(&data), Arc::clone(&ready));
    let producer = thread::spawn(move || {
        data2.store(42, Ordering::Relaxed);   // write the payload
        ready2.store(true, Ordering::Release); // then publish it
    });

    let (data3, ready3) = (Arc::clone(&data), Arc::clone(&ready));
    let consumer = thread::spawn(move || {
        while !ready3.load(Ordering::Acquire) {
            // spin until the producer publishes
        }
        // Because ready3.load used Acquire and paired with ready2's
        // Release store, this load of `data3` is guaranteed to see 42.
        println!("data = {}", data3.load(Ordering::Relaxed));
    });

    producer.join().unwrap();
    consumer.join().unwrap();
}
```

- The `data2.store(42, Relaxed)` by itself gives *no* cross-thread visibility guarantee — it's the `Release` store on `ready2` immediately after it that creates a "everything before me is now visible" boundary.
- The consumer's `Acquire` load on `ready3` is what completes the pairing: `Release` + `Acquire` on the *same atomic variable*, with the load observing the value written by the store, creates a **happens-before** edge between the two threads.
- If both sides used `Relaxed` instead, the compiler and CPU would be free to reorder the `data` store after the `ready` store (or the consumer's `data` load before its `ready` load), and the consumer could observe `ready == true` but `data == 0` — a genuine, legal outcome under `Relaxed`, and a classic concurrency bug.

### What are similar stuff to this?

- **C++11 `std::memory_order`**: Rust's `Ordering` enum is deliberately modeled on it (`Relaxed`, `Acquire`, `Release`, `AcqRel`, `SeqCst` map almost 1:1, minus `consume` which C++ itself discourages); if you know one, you know the other.
- **Volatile (in C, or `read_volatile`/`write_volatile` in Rust)**: often confused with atomics, but solves a *different* problem — preventing the compiler from eliding a memory access (useful for memory-mapped I/O), not providing atomicity or cross-thread ordering; volatile accesses can still race and are not a substitute for atomics.
- **Mutex-based synchronization**: a `Mutex` internally uses atomics (typically with `Acquire` on lock, `Release` on unlock) to establish the same happens-before edges, but bundles them with blocking and data ownership so you don't have to reason about orderings directly; prefer a `Mutex` unless you have a specific, measured reason to hand-roll atomic ordering.

## The Happens-Before Relationship

### What is it?

Happens-before is the formal relation Rust's memory model (inherited from C++11's) uses to define what "correct" concurrent behavior even means. It deliberately does **not** talk about wall-clock/real time — "thread A's store happened at 3:00:00.001pm and thread B's load happened a millisecond later" is not a guarantee of anything. What matters is whether a *happens-before edge* connects the two operations; only then is visibility and ordering between them guaranteed at all.

### How it works?

The whole model is built from two rules, and their transitive closure:

1. **Sequenced-before**: within a single thread, operations occur in program order (with the caveat that the compiler may still reorder plain, non-atomic operations, as long as no single-threaded observer could tell the difference).
2. **Synchronizes-with**: a `Release` store on atomic `X` synchronizes-with an `Acquire` load on that *same* `X` that observes the stored value (or a later value in its release sequence). This cross-thread rule is the *only* source of happens-before edges between different threads — nothing else creates one.
3. **Happens-before** is the transitive closure of "sequenced-before" and "synchronizes-with" chained together across threads. If A happens-before B, every side effect A made (atomic *or plain*) is guaranteed visible to B.
4. The critical, sharp-edged consequence: if there is **no** happens-before edge between two threads' accesses to the *same* memory location, and at least one of those accesses is a write, that is a **data race** — full undefined behavior in Rust's model, not merely "you might read a stale or unexpected value."

```rust
// UB SKETCH — do not write this. Two threads racing on a plain `bool`
// (not `AtomicBool`) with no synchronization is undefined behavior,
// even though it might "seem to work" on some platforms/optimization levels.
//
// static mut READY: bool = false; // plain, non-atomic
// thread 1: unsafe { READY = true; }
// thread 2: unsafe { while !READY {} } // UB: data race, not just a stale read
```

- There is no happens-before edge here at all: no atomic operation, no `Release`/`Acquire` pairing, nothing linking thread 1's write to thread 2's read — so the two accesses race, and the *program* is undefined behavior, independent of what any specific compiler build happens to produce today.
- The compiler is legally entitled to assume a thread's loop condition never changes if it cannot see a synchronizing write establishing a happens-before edge, and may hoist `!READY` out of the loop entirely, turning it into an infinite loop even though "obviously" another thread sets it — this is a real, documented class of miscompilation that has bitten real code, not a hypothetical.
- This is exactly why atomics with proper `Acquire`/`Release` pairing exist: they give the compiler an explicit, checkable signal about which operations must remain ordered and visible, replacing "hope the compiler doesn't optimize this" with an actual guarantee.

### What are similar stuff to this?

- **Data races vs. race conditions**: a subtle but important distinction — a *data race* (unsynchronized concurrent access to the same memory, at least one write) is specifically what happens-before is designed to rule out and is always UB in Rust; a *race condition* (a logic bug where outcome depends on timing, e.g. two safely-`Mutex`-guarded operations happening in an unexpected order) can still occur in perfectly safe, race-free-at-the-memory-level Rust code — safety doesn't imply correctness.
- **Java's/C++'s memory models**: both languages define extremely similar happens-before-based models (Rust's is essentially adopted from C++11's), so intuition transfers directly; the practical difference is that Rust additionally uses its ownership/borrowing system to make far more code data-race-free *by construction*, without needing an atomic or a happens-before argument at all.
- **Lamport timestamps / vector clocks (distributed systems)**: a conceptually related idea one level up the stack — distributed systems use logical clocks to establish a partial "happened-before" order between events on different machines when there's no shared memory or wall clock to rely on; the name and the underlying intuition (causality, not real time) are directly borrowed from the same lineage of ideas.

## Compare-and-Swap: `compare_exchange` and `compare_exchange_weak`

### What is it?

Compare-and-swap (CAS) is an atomic instruction that says: "if the current value equals what I expect, replace it with a new value — atomically, as one step — and tell me whether it worked." It's the fundamental building block for lock-free algorithms, because it lets a thread make a conditional update without a lock: read a value, compute a new one based on it, then try to commit the change only if nobody else changed it in the meantime.

### How it works?

1. `atomic.compare_exchange(current, new, success_ordering, failure_ordering)` atomically compares the atomic's value to `current`; if equal, stores `new` and returns `Ok(current)`; if not equal, leaves the value unchanged and returns `Err(actual_value)`.
2. The typical usage pattern is a retry loop: read the current value, compute what you want the new value to be, attempt the CAS, and if it fails (because another thread beat you to it), reread and try again.
3. `compare_exchange_weak` is the same idea but is allowed to spuriously fail (return `Err` even when the value *did* match) on some platforms (notably ARM's LL/SC — "load-linked/store-conditional," a pair of instructions that can lose their linkage and fail for reasons unrelated to the actual value, unlike x86's single-instruction `CMPXCHG`) — it can be faster in a retry loop where a spurious failure just means one extra iteration, but must never be used where you require it to succeed on a genuine match.
4. Two `Ordering` parameters are required because success and failure are semantically different events — succeeding needs a strong ordering to establish happens-before with whoever's value you're replacing; failing might need a weaker one since no state changed.

```rust
use std::sync::atomic::{AtomicUsize, Ordering};

fn atomic_max(atomic: &AtomicUsize, candidate: usize) {
    let mut current = atomic.load(Ordering::Relaxed);
    loop {
        if candidate <= current {
            return; // nothing to do, current is already at least as big
        }
        match atomic.compare_exchange(
            current,
            candidate,
            Ordering::Relaxed,
            Ordering::Relaxed,
        ) {
            Ok(_) => return, // we successfully updated it
            Err(actual) => current = actual, // someone else won; retry with fresh value
        }
    }
}
```

- This "atomic max" isn't provided directly by the standard library (unlike `fetch_add`), so CAS retry loops are how you build custom atomic operations the library doesn't expose.
- On `Err`, the returned `actual` value is exactly what's currently in the atomic — you don't need a separate reload, just loop with that value.
- This loop can in theory retry indefinitely under extremely high contention (a livelock, not a deadlock), though in practice contention this severe on a single atomic is rare and usually indicates a design problem, not something to defend against structurally.

### What are similar stuff to this?

- **`fetch_update`**: a standard-library convenience that wraps exactly this "load, compute, CAS-retry" loop into a single closure-taking method; alike in purpose, differs by hiding the loop boilerplate; prefer it over hand-rolled CAS loops unless you need `compare_exchange_weak`'s spurious-failure behavior specifically.
- **`fetch_add`/`fetch_or`/`fetch_and`/etc.**: simpler atomic read-modify-write operations that don't need a compare step because the operation is unconditional; prefer them whenever the update doesn't depend on a condition over the current value (unlike "max," which does).
- **Optimistic locking in databases**: the same core idea (read a version, compute a change, commit only if the version hasn't changed, else retry) applied at a much coarser granularity with rows/documents instead of machine words; CAS is optimistic locking's hardware-level ancestor.

## Fences (`std::sync::atomic::fence`)

### What is it?

This is an advanced, rarely-needed corner of the ordering model — it's fine to skip this section on a first read and come back if you ever find yourself needing it. A fence (also called a memory barrier) applies an `Ordering` constraint to the surrounding code *without* being attached to any specific atomic variable. It exists for the relatively rare case where you need to establish a happens-before relationship, but the natural "operation" carrying that ordering isn't a load or store on one particular atomic — often because you're synchronizing based on some other condition (a separate non-atomic check, a batch of several atomics at once) and need the ordering guarantee decoupled from any single variable's access.

### How it works?

```rust
use std::sync::atomic::{fence, AtomicBool, Ordering};
use std::sync::Arc;
use std::thread;

fn main() {
    let ready = Arc::new(AtomicBool::new(false));
    let payload = Arc::new(std::cell::UnsafeCell::new(0u64));

    let (ready2, payload2) = (Arc::clone(&ready), Arc::clone(&payload));
    let producer = thread::spawn(move || {
        unsafe { *payload2.get() = 123; } // plain write, not atomic
        fence(Ordering::Release); // everything above this line becomes
                                    // visible to any thread that syncs via
                                    // an Acquire fence paired with this one
        ready2.store(true, Ordering::Relaxed);
    });

    let (ready3, payload3) = (Arc::clone(&ready), Arc::clone(&payload));
    let consumer = thread::spawn(move || {
        while !ready3.load(Ordering::Relaxed) {}
        fence(Ordering::Acquire); // pairs with the producer's Release fence
        let value = unsafe { *payload3.get() };
        println!("payload = {value}");
    });

    producer.join().unwrap();
    consumer.join().unwrap();
}
```

- This example deliberately uses `Relaxed` on the `AtomicBool` itself and moves the actual `Release`/`Acquire` synchronization onto standalone fences — it's functionally equivalent to simply using `Release`/`Acquire` directly on the `store`/`load` (the more idiomatic, simpler choice for this exact case), included here specifically to show what a fence *does* on its own: it establishes the same kind of happens-before edge, just not tied to reading or writing any particular atomic value.
- The realistic use case for a standalone fence is when a single "everything's ready" condition depends on *multiple* prior atomic (or even non-atomic, carefully) operations, and you want to apply one ordering constraint once rather than upgrading every individual operation's own ordering — this shows up in some lock-free data structure implementations where a fence guards a whole batch of preceding writes at once.
- Fences are a genuinely advanced, easy-to-misuse tool — for the overwhelming majority of real code, attaching `Release`/`Acquire` directly to the atomic operations you're already performing (as in the very first ordering example in this chapter) is simpler, harder to get wrong, and just as correct; reach for a standalone `fence` only when you have a specific structural reason the ordering can't naturally live on a single atomic operation.

### What are similar stuff to this?

- **`Release`/`Acquire` on a specific atomic operation**: the far more common, idiomatic tool covered earlier in this chapter — a fence generalizes the same underlying ordering concept to be independent of any one variable; prefer attaching ordering to the operation itself whenever that's structurally possible.
- **C++'s `std::atomic_thread_fence`**: the direct model Rust's `fence` is based on, with the same semantics and the same "advanced, rarely needed" reputation in that ecosystem too.
- **Compiler barriers (`compiler_fence`)**: a related but weaker sibling that constrains only compile-time instruction reordering, not the CPU's own runtime reordering — used in the narrower set of cases (e.g., signal handlers, certain low-level interactions) where you specifically need to stop the *compiler* from reordering without paying for a full hardware barrier.

## A Spinlock Sketch

### What is it?
A spinlock is the simplest possible mutual-exclusion primitive: instead of blocking (yielding the OS thread and waiting to be woken, like `std::sync::Mutex` does), a thread that fails to acquire a spinlock just loops — "spins" — repeatedly retrying until it succeeds. It's a useful vehicle for seeing `compare_exchange` and ordering choices applied to build a real (if simplified, and not to be used as a real lock in production) synchronization primitive from atomics directly, and it clarifies exactly what a `Mutex` is doing "underneath," conceptually.

### How it works?

```rust
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::thread;

struct SpinLock {
    locked: AtomicBool,
}

impl SpinLock {
    fn new() -> Self {
        SpinLock { locked: AtomicBool::new(false) }
    }

    fn lock(&self) {
        while self
            .locked
            .compare_exchange(false, true, Ordering::Acquire, Ordering::Relaxed)
            .is_err()
        {
            std::hint::spin_loop(); // hints the CPU this is a busy-wait, not real work
        }
    }

    fn unlock(&self) {
        self.locked.store(false, Ordering::Release);
    }
}

fn main() {
    let lock = Arc::new(SpinLock::new());
    let counter = Arc::new(std::cell::UnsafeCell::new(0i32));

    let mut handles = vec![];
    for _ in 0..4 {
        let lock = Arc::clone(&lock);
        let counter = Arc::clone(&counter);
        handles.push(thread::spawn(move || {
            for _ in 0..1000 {
                lock.lock();
                unsafe { *counter.get() += 1; } // safe ONLY because the spinlock excludes others
                lock.unlock();
            }
        }));
    }
    for h in handles {
        h.join().unwrap();
    }
    println!("total = {}", unsafe { *counter.get() });
}
```

- `compare_exchange(false, true, Acquire, Relaxed)` is the entire lock acquisition: "if it's currently unlocked, atomically claim it and use `Acquire` ordering on success so everything the previous lock-holder wrote before `unlock()` becomes visible to us." Failing the compare-exchange (someone else holds it) uses `Relaxed` for the failure ordering, since no state changed and there's nothing to synchronize with on a failed attempt.
- `unlock()`'s `Release` store is what pairs with the *next* successful `Acquire` compare-exchange — this producer/consumer-style `Release`/`Acquire` pairing across lock hand-offs is exactly the same happens-before mechanism from earlier in this chapter, just wrapped in lock/unlock naming instead of raw store/load naming.
- `std::hint::spin_loop()` is not required for correctness — it's a hardware hint (on x86, it emits a `PAUSE` instruction) that reduces power consumption and memory-system contention during the busy-wait, and can even modestly improve the performance of the thread that's about to acquire the lock, without changing the lock's actual behavior.
- **This is a teaching sketch, not a production lock**: real spinlocks need considerably more care (backoff strategies to avoid hammering the cache line under contention, fairness guarantees to prevent one thread from starving others, and usually only make sense for very short critical sections on systems where blocking's overhead — a context switch — genuinely dwarfs the cost of spinning); for virtually all application code, `std::sync::Mutex` (which itself may use a brief spin phase internally before falling back to blocking) is both simpler and better-tuned than a hand-rolled spinlock.

### What are similar stuff to this?

- **`std::sync::Mutex`**: the production-grade version of the same idea — internally, many mutex implementations *do* spin briefly before falling back to an OS-level blocking wait, combining a spinlock's low-latency uncontended case with a blocking mutex's not-wasting-CPU-under-heavy-contention behavior; prefer `Mutex` for basically all application code, reserving a hand-rolled spinlock for kernel/embedded contexts without an OS scheduler to block on.
- **`RwLock`**: a related but more complex primitive allowing multiple concurrent readers or one exclusive writer — could in principle be built with a similar compare-exchange-loop technique (tracking a reader count plus a writer flag atomically) but with considerably more state and edge cases than the single-bit spinlock shown here.
- **Ticket locks / MCS locks**: more sophisticated spinlock variants used in real high-performance systems specifically to add fairness (first-come-first-served ordering) and reduce cache-line contention among many spinning threads — worth knowing these exist as the "production-quality spinlock" answer to this sketch's simplifications, without needing to implement one yourself.

## The ABA Problem

### What is it?
The ABA problem is a specific correctness hazard in lock-free, CAS-based algorithms: a thread reads a value `A` from a location, gets preempted, and while it's paused, other threads change the location from `A` to `B` and then *back* to `A` again. When the original thread resumes and performs its compare-exchange, the value still equals `A`, so the CAS succeeds — but the world underneath it has changed in ways the thread has no way to detect, because "the value is `A`" no longer means "nothing happened," and this can corrupt a lock-free data structure even though every individual atomic operation was, in isolation, perfectly correct.

### How it works?

Quick primer on the setup before the hazard itself: a **lock-free stack** represents its contents as a linked list of heap-allocated nodes, with a single `AtomicPtr<Node>` called `head` pointing at the top node. "Push" and "pop" are implemented purely with CAS loops on `head` (no `Mutex` at all) — `pop` reads the current `head`, reads that node's `next` pointer, and tries to CAS `head` from the old value to `next`; if another thread changed `head` first, the CAS fails and it retries. The classic illustration of where this goes wrong is exactly that `pop`, implemented as a linked list with a `head` pointer:

```rust
// Illustrative sketch of the hazard — not a complete, safe implementation.
// Assume `Node` has a `next` field and nodes are heap-allocated.
//
// fn pop(head: &AtomicPtr<Node>) -> Option<*mut Node> {
//     loop {
//         let old_head = head.load(Ordering::Acquire);
//         if old_head.is_null() { return None; }
//         let next = unsafe { (*old_head).next };
//         // <-- if this thread pauses HERE, and another thread pops old_head,
//         //     frees it, allocates a NEW node that happens to land at the
//         //     SAME address, and pushes it back on — `old_head` below still
//         //     "looks like" the same node to compare_exchange, but its
//         //     `next` field may now be completely different data than what
//         //     was read into `next` above.
//         match head.compare_exchange(old_head, next, Ordering::AcqRel, Ordering::Relaxed) {
//             Ok(_) => return Some(old_head),
//             Err(_) => continue,
//         }
//     }
// }
```

- The compare-exchange only checks that `head`'s *pointer value* still equals `old_head` — it has no way to know that the memory `old_head` points to was freed and reallocated in the meantime; if the new allocation happens to reuse the same address (a common outcome with real allocators reusing recently-freed memory), the CAS succeeds while `next` (read *before* the pause) is now stale garbage relative to the list's actual current structure, corrupting the stack.
- This is fundamentally different from an ordinary CAS retry-loop failure (covered in the `compare_exchange`/`fetch_update` section above) — an ordinary failure is *detected* (the CAS returns `Err` and you retry with fresh data); the ABA problem is insidious precisely because the CAS *succeeds* when it shouldn't have, giving no signal that anything is wrong.
- Three standard mitigations exist, each with real trade-offs: **tagged pointers** (pack a monotonically-incrementing generation counter alongside the pointer, so `(ptr, generation)` pairs never repeat even if `ptr` does — requires the CAS to cover both fields atomically, often via a wider atomic or by stealing spare pointer bits); **hazard pointers** (a thread publishes "I am currently reading through this pointer" before dereferencing it, and reclamation is deferred until no thread has it hazard-marked); and **epoch-based reclamation** (as used by the `crossbeam` crate, conceptually — memory is only actually freed once every thread has passed through a later "epoch," guaranteeing no thread could still be holding a stale reference to it).

### What are similar stuff to this?

- **Use-after-free in ordinary unsafe code**: ABA is a particularly subtle, timing-dependent *flavor* of the same underlying UB category — the memory genuinely was freed and reused while a stale reference to it (implicitly, via the old pointer value) was still being reasoned about, just disguised by the CAS's success rather than manifesting as an obvious crash.
- **Optimistic concurrency control version numbers (databases, covered above)**: the tagged-pointer mitigation is precisely a database "version number" applied to a pointer instead of a row — both attach a monotonic counter specifically so that "the value looks the same" can be distinguished from "nothing happened in between."
- **Garbage collection with safe points**: epoch-based reclamation is conceptually a lightweight, manual analog of how tracing garbage collectors decide it's safe to reclaim memory — both defer freeing until they can prove no live reference (a GC root, or an active epoch guard) could possibly still observe the freed object.
