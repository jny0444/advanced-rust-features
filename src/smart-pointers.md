# Smart Pointers

Smart pointers are types that behave like pointers (via `Deref`) but carry additional behavior — ownership semantics, reference counting, or cleanup logic. This chapter covers `Box<T>`, `Rc<T>`, `Arc<T>`, `Weak<T>`, the `Deref`/`DerefMut` traits that make them ergonomic, and how `Drop` interacts with all of them.

## `Box<T>`

### What is it?

`Box<T>` is the simplest smart pointer: a single owned heap allocation of exactly one `T`, with no reference counting or shared ownership. It solves two problems — putting data on the heap when you need to (large values, recursive types) and giving a concrete, sized type to something that's otherwise unsized or unknown-sized at compile time (like `dyn Trait`).

### How it works?

`Box::new(value)` allocates on the heap and moves `value` into it; the `Box<T>` itself is a thin, `Copy`-free pointer wrapper that owns that allocation exclusively.

```rust
fn main() {
    let boxed: Box<i32> = Box::new(42);
    println!("{}", *boxed + 1); // deref to get the i32, then add

    // Recursive types need Box because the compiler must know a type's
    // size at compile time, and a type containing itself directly would
    // be infinitely large.
    #[derive(Debug)]
    enum List {
        Cons(i32, Box<List>),
        Nil,
    }

    let list = List::Cons(1, Box::new(List::Cons(2, Box::new(List::Nil))));
    println!("{list:?}");
}
```

- `List::Cons(i32, Box<List>)` has a fixed size regardless of how deep the list goes, because `Box<List>` is just a pointer (one machine word) — the recursive part lives on the heap, not inline in the enum's layout.
- Without `Box`, `Cons(i32, List)` would require `List` to contain a `List`, which the compiler can't size — this is the textbook motivating example for `Box`.
- `*boxed` dereferences through `Deref` to access the `i32` inside; most of the time you don't even need the explicit `*` because of auto-deref (e.g., calling methods on `boxed` directly works if `i32` had methods).

`Box<dyn Trait>` is the other major use case — giving an unsized trait object a concrete, ownable, sized wrapper:

```rust
trait Shape {
    fn area(&self) -> f64;
}

struct Circle { radius: f64 }
impl Shape for Circle {
    fn area(&self) -> f64 { std::f64::consts::PI * self.radius * self.radius }
}

fn make_shape(radius: f64) -> Box<dyn Shape> {
    Box::new(Circle { radius })
}

fn main() {
    let shape = make_shape(2.0);
    println!("{:.2}", shape.area());
}
```

- `dyn Shape` alone has no compile-time-known size (different implementors have different sizes), so it can't be returned by value directly — `Box<dyn Shape>` gives it a fixed-size (one pointer + vtable pointer), heap-indirected representation that *can* be returned.
- This is the standard way to return "some type implementing this trait, chosen at runtime" when `impl Trait` (which requires a single concrete type) doesn't fit — e.g., different branches constructing different concrete types.
- A quick vocabulary note: `Box<Circle>` is a **thin pointer** — one machine word, just the address of the heap allocation. `Box<dyn Shape>` is a **fat pointer** — two machine words: the address of the data, plus the address of a **vtable**, which is nothing more exotic than a small, fixed table of function pointers (one per trait method) for that concrete type. Calling `shape.area()` on a `Box<dyn Shape>` looks up `area`'s function pointer in that vtable and calls through it — that indirection is the actual cost of dynamic dispatch, and the reason `dyn Trait` values need the second word a thin pointer doesn't.

### What are similar stuff to this?

- **`Rc<T>`/`Arc<T>`**: alike in also being heap-allocating smart pointers; differs because `Box<T>` implies sole ownership (one owner, moves transfer it, no cloning the *allocation* — only `Clone`-ing the inner value if it supports that), while `Rc`/`Arc` allow multiple owners via reference counting; prefer `Box` whenever ownership is single and clear, `Rc`/`Arc` when the data must be shared.
- **Raw pointers (`*mut T`/`*const T`)**: alike in both ultimately being addresses into memory; differs because `Box` owns its allocation and frees it automatically via `Drop`, while raw pointers carry no ownership or lifetime information and require `unsafe` to dereference; `Box::into_raw`/`Box::from_raw` are the explicit bridge between the two when interacting with FFI or custom allocators.
- **Stack-allocated values (plain `T`)**: alike in eventually holding the same data; differs in *where* the data lives and how it's moved — moving a large stack value copies all its bytes, while moving a `Box<T>` only copies the pointer; prefer `Box` for large or recursively-sized data, plain values for small, `Copy`-friendly data where heap indirection is pure overhead.

## `Rc<T>`

### What is it?

`Rc<T>` ("reference counted") is a smart pointer for **shared, single-threaded ownership** of heap data — multiple `Rc` handles can point to the same allocation, and the data is freed only when the last handle is dropped. It solves the problem of needing more than one "owner" of a value where a plain `Box`'s single-ownership model doesn't fit (e.g., graph-like or tree-like structures with shared children).

### How it works?

`Rc::clone()` doesn't copy the underlying data — it increments a reference count stored alongside the data and returns a new handle pointing at the same allocation.

```rust
use std::rc::Rc;

fn main() {
    let a = Rc::new(String::from("shared"));
    println!("count after creating a: {}", Rc::strong_count(&a)); // 1

    let b = Rc::clone(&a); // same as a.clone(), but more explicit about intent
    println!("count after cloning into b: {}", Rc::strong_count(&a)); // 2

    {
        let c = Rc::clone(&a);
        println!("count with c in scope: {}", Rc::strong_count(&a)); // 3
    } // c dropped here, count decrements

    println!("count after c goes out of scope: {}", Rc::strong_count(&a)); // 2
    println!("a and b both point at: {a}, {b}");
}
```

- `Rc::clone(&a)` and `a.clone()` compile down to the exact same method call — `Rc::clone` is just the associated-function spelling of `Clone::clone`, so this is a pure style convention, not a behavioral difference. It's preferred in idiomatic Rust specifically to make it visually obvious at the call site that this is a cheap pointer-and-counter bump, not a deep clone of the `String`.
- The count increments on every `clone()` and decrements automatically whenever an `Rc` handle is dropped (via its `Drop` impl) — the underlying `String` allocation is freed only when the count reaches zero.
- `Rc<T>` gives you `&T`, not `&mut T` — by design, since multiple owners sharing mutable access would violate Rust's aliasing rules; to mutate shared data you combine `Rc` with `RefCell` (covered in the interior mutability chapter): `Rc<RefCell<T>>`.

`Rc<T>` is explicitly **not** thread-safe — it doesn't implement `Send` or `Sync` because the reference count itself uses ordinary (non-atomic) increments/decrements, which would race under concurrent access.

```rust
use std::rc::Rc;
// use std::thread;
fn main() {
    let data = Rc::new(5);
    // thread::spawn(move || println!("{data}")); // COMPILE ERROR: Rc<i32> is not Send
    println!("{data}");
}
```

- The compiler rejects sending an `Rc` across a thread boundary at compile time — this is `Send`/`Sync` doing their job, not a runtime check.
- Use `Arc<T>` (below) instead whenever the same sharing pattern needs to cross threads.

### What are similar stuff to this?

- **`Arc<T>`**: alike in the exact same reference-counted-shared-ownership model; differs only in that `Arc` uses atomic operations for its count, making it safe to share across threads at the cost of slightly more overhead per clone/drop; prefer `Rc` in single-threaded code for the performance win, `Arc` the moment threads are involved.
- **`Box<T>`**: alike in both being heap-allocating owning pointers; differs because `Box` has exactly one owner and no runtime counting overhead, while `Rc` supports many owners at the cost of a count check on every clone/drop; prefer `Box` unless you specifically need shared ownership.
- **`Weak<T>`**: alike in being part of the same reference-counting family; differs because `Weak` does not keep the data alive (it's a non-owning observer) and must be `.upgrade()`d to get temporary access, whereas `Rc` handles are strong owners; use `Weak` specifically to break reference cycles or express "I want to observe this if it still exists."
- **Garbage-collected references in GC'd languages (Java/Python/JS objects)**: alike in enabling shared ownership without manual lifetime tracking; differs because GC languages use a runtime collector (tracing or otherwise) that can even handle cycles, while `Rc` uses deterministic, cycle-**unsafe** reference counting — an `Rc` cycle leaks memory forever unless broken with `Weak`.

## `Arc<T>`

### What is it?

`Arc<T>` ("atomically reference counted") is `Rc`'s thread-safe sibling — the same shared-ownership model, but the reference count is updated using atomic operations so multiple threads can clone and drop handles concurrently without data races. It solves the exact `Rc` sharing problem, but across thread boundaries.

### How it works?

The API mirrors `Rc` almost exactly, but `Arc<T>` implements `Send`/`Sync` when `T: Send + Sync`, so it can cross `thread::spawn` boundaries.

```rust
use std::sync::Arc;
use std::thread;

fn main() {
    let data = Arc::new(vec![1, 2, 3, 4, 5]);
    let mut handles = vec![];

    for i in 0..3 {
        let data = Arc::clone(&data); // each thread gets its own handle to the same Vec
        handles.push(thread::spawn(move || {
            let sum: i32 = data.iter().sum();
            println!("thread {i} sees sum = {sum}");
        }));
    }

    for handle in handles {
        handle.join().unwrap();
    }
}
```

- `Arc::clone(&data)` inside the loop bumps the atomic count and gives each spawned thread its own owning handle — all handles point at the *same* `Vec` allocation, no copying of its contents.
- `move` on each closure transfers ownership of that thread's cloned `Arc` handle into the thread; each thread independently drops its handle when done, decrementing the shared count atomically.
- `Arc<T>` alone only gives shared *read* access (`&T`), same as `Rc` — for shared mutable state across threads you pair it with `Mutex<T>` or `RwLock<T>`: `Arc<Mutex<T>>` is the standard pattern for shared mutable state across threads, covered in the interior mutability and concurrency chapters.

The atomic overhead is the key trade-off versus `Rc`:

```rust
use std::rc::Rc;
use std::sync::Arc;

fn main() {
    let rc = Rc::new(0);
    let arc = Arc::new(0);
    let _rc2 = Rc::clone(&rc);   // plain increment, no memory fence
    let _arc2 = Arc::clone(&arc); // atomic increment (e.g., fetch_add), has synchronization cost
}
```

- Every `Arc` clone/drop pays for an atomic read-modify-write, which is measurably slower than `Rc`'s plain integer increment/decrement — in hot, single-threaded paths this difference is real and is why `Rc` still exists rather than `Arc` covering both cases.
- Choose based on whether the value genuinely needs to cross a thread boundary, not defensively — reach for `Rc` by default in single-threaded code.

### What are similar stuff to this?

- **`Rc<T>`**: alike in identical shared-ownership semantics; differs solely in atomicity of the count (and therefore thread-safety); see the `Rc` section above for the full comparison.
- **`Mutex<T>`/`RwLock<T>`**: alike in being concurrency-safe wrappers commonly paired with `Arc`; differs because they solve a different problem — safe *mutation* of shared data — while `Arc` solves safe *shared ownership/lifetime* of data; the combination `Arc<Mutex<T>>` addresses both problems together (shared ownership + safe mutation), neither alone is sufficient for shared mutable state.
- **Channels (`std::sync::mpsc`, `crossbeam::channel`)**: alike in enabling data to flow between threads; differs fundamentally in model — channels *move* ownership of messages between threads (no shared access at all, avoiding the need for locking), while `Arc` enables genuinely *shared* concurrent access to the same data; prefer channels when ownership transfer captures your concurrency pattern (producer/consumer), `Arc` when multiple threads need simultaneous read (or synchronized write) access to the same long-lived data.

## `Weak<T>`

### What is it?

`Weak<T>` is a non-owning reference alongside `Rc<T>`/`Arc<T>` that does not keep the underlying data alive and does not count toward the "strong" reference count that determines when data is dropped. It solves the reference-cycle problem: two `Rc`s pointing at each other (directly or indirectly) never reach a strong count of zero, leaking the allocation forever — `Weak` breaks that cycle by holding a reference that doesn't count.

### How it works?

`Rc::downgrade(&rc)` produces a `Weak<T>` from an existing `Rc<T>`. Because the data might have been dropped by the time you actually want to use a `Weak`, accessing it requires `.upgrade()`, which returns `Option<Rc<T>>` — `Some` if the data is still alive, `None` if it's already been freed.

Quick recap before the tree example: every `Rc`-managed allocation actually tracks *two* counts — a **strong count** (incremented by `Rc::clone`, checked to decide when to run the inner value's destructor) and a **weak count** (incremented by `Rc::downgrade`, tracked separately so `Weak` handles don't keep the data alive). The allocation itself is only freed once *both* counts reach zero; the value's destructor runs as soon as the strong count alone reaches zero, but the space for it isn't fully deallocated until the last `Weak` also goes away.

```rust
use std::cell::RefCell;
use std::rc::{Rc, Weak};

struct Node {
    value: i32,
    parent: RefCell<Weak<Node>>,
    children: RefCell<Vec<Rc<Node>>>,
}

fn main() {
    let leaf = Rc::new(Node {
        value: 3,
        parent: RefCell::new(Weak::new()),
        children: RefCell::new(vec![]),
    });

    let branch = Rc::new(Node {
        value: 5,
        parent: RefCell::new(Weak::new()),
        children: RefCell::new(vec![Rc::clone(&leaf)]),
    });

    *leaf.parent.borrow_mut() = Rc::downgrade(&branch);

    // leaf -> strong ref to nothing extra; branch -> strong ref to leaf (child)
    // leaf -> weak ref to branch (parent) -- this is what avoids the cycle
    if let Some(parent) = leaf.parent.borrow().upgrade() {
        println!("leaf's parent has value {}", parent.value);
    }

    println!("branch strong count: {}", Rc::strong_count(&branch)); // 1 (only `branch` variable itself)
    println!("leaf strong count: {}", Rc::strong_count(&leaf));     // 2 (`leaf` variable + branch's children Vec)
}
```

- `children: RefCell<Vec<Rc<Node>>>` uses **strong** references from parent to child (parent keeps children alive), while `parent: RefCell<Weak<Node>>` uses a **weak** reference from child to parent — this asymmetry is exactly what prevents the cycle: dropping `branch` doesn't get blocked by `leaf` still weakly pointing at it.
- `.upgrade()` returns `Option<Rc<Node>>` because at the point of calling it, the parent might have already been dropped elsewhere — you must handle the `None` case, which is the API's way of forcing you to acknowledge "this might not exist anymore."
- If both directions used `Rc` (strong references both ways), `branch`'s count would never hit zero because `leaf` holds a strong ref to it and vice versa — neither ever drops, and the memory leaks for the life of the program.

### What are similar stuff to this?

- **`Rc<T>`/`Arc<T>`**: alike in belonging to the same reference-counted family, sharing the same underlying allocation; differs because `Weak` doesn't keep data alive and requires `.upgrade()` before use, while `Rc`/`Arc` guarantee the data is alive for as long as you hold them; use `Weak` specifically for back-references, caches, or observer patterns where you must not extend the object's lifetime.
- **Raw pointers as a manual "weak reference"**: alike in both being non-owning; differs because a raw pointer gives zero safety guarantees about whether the pointee is still valid — using it after the data is freed is instant undefined behavior — while `Weak::upgrade()` safely checks liveness via the count and returns `None` rather than dangling; always prefer `Weak` over raw pointers for this pattern in safe Rust.
- **Explicit "parent index" (e.g., `Vec` + integer indices instead of pointers)**: alike in avoiding ownership cycles altogether by not storing pointers back up a hierarchy; differs because it sidesteps `Rc`/`Weak` entirely in favor of an arena/index-based design, trading pointer ergonomics for explicit bounds-checked lookups; often preferred in performance-sensitive tree/graph code (e.g., game engines) over `Rc<RefCell<Weak<...>>>` webs.

## `Deref` and `DerefMut`

### What is it?

`Deref` and `DerefMut` are traits that overload the `*` operator (and enable **deref coercion**), letting a smart pointer type behave like a reference to its inner value for the purposes of method calls, field access, and explicit dereferencing. They solve the ergonomics problem of smart pointers otherwise requiring manual unwrapping (`(*my_box).method()`) at every use site.

### How it works?

`Deref::deref(&self) -> &Self::Target` defines what `*pointer` produces; `DerefMut::deref_mut(&mut self) -> &mut Self::Target` does the same for mutable contexts. The compiler inserts these calls automatically for method calls and field access — this is **auto-deref**.

```rust
use std::ops::{Deref, DerefMut};

struct MyBox<T>(T);

impl<T> MyBox<T> {
    fn new(value: T) -> Self {
        MyBox(value)
    }
}

impl<T> Deref for MyBox<T> {
    type Target = T;
    fn deref(&self) -> &T {
        &self.0
    }
}

impl<T> DerefMut for MyBox<T> {
    fn deref_mut(&mut self) -> &mut T {
        &mut self.0
    }
}

fn main() {
    let mut b = MyBox::new(String::from("hello"));

    // Auto-deref lets you call String methods directly on MyBox<String>:
    println!("{}", b.len());       // sugar for (*b).len()
    b.push_str(" world");           // sugar for (*b).push_str(...), needs DerefMut
    println!("{}", *b);             // explicit deref to get &String -> prints as str
}
```

- `b.len()` works even though `MyBox` has no `len` method — the compiler repeatedly dereferences (`MyBox<String>` -> `String` -> possibly further) until it finds a type with a matching method, calling `Deref::deref`/`DerefMut::deref_mut` as needed automatically. This chain can go through multiple layers (e.g., `Box<Rc<String>>` auto-derefs through both).
- `b.push_str(...)` needs a `&mut String`, so the compiler uses `DerefMut` here instead of `Deref` — both traits exist because immutable and mutable access need different underlying calls (and not every deref-able type supports mutable access, e.g., `Rc<T>` implements `Deref` but not `DerefMut`, since mutation through a shared owner is unsafe in general).
- **Deref coercion** also applies at function-call boundaries: a `&MyBox<String>` argument coerces to `&String`, and further to `&str`, if the function expects those types — this is exactly why `&String` "just works" wherever `&str` is expected in the standard library.

`Box<T>`, `Rc<T>`, `Arc<T>`, and `String`/`Vec<T>` (deref-ing to `str`/`[T]`) all implement `Deref` for this reason — it's the mechanism that makes every smart pointer feel transparent in ordinary code.

### What are similar stuff to this?

- **`AsRef<T>`/`Borrow<T>`**: alike in providing a way to view a type as a reference to something else; differs because `AsRef`/`Borrow` are explicit conversion traits you call via `.as_ref()`, used mainly in generic function signatures to accept multiple related types, while `Deref` is implicit and drives the `*` operator plus auto-deref/coercion — they can overlap for the same type but serve different call patterns.
- **`Index`/`IndexMut`**: alike in also being operator-overloading traits that grant reference-like access; differs because `Index`/`IndexMut` overload `container[key]` for arbitrary keyed access, while `Deref`/`DerefMut` overload unary `*pointer` for "the one thing this pointer points to" with no key; both return references, but model different access patterns.
- **Newtype wrappers without `Deref`**: alike in wrapping an inner type; differs because a newtype that deliberately does *not* implement `Deref` forces explicit `.0` field access or accessor methods for every use, which is sometimes desired specifically to *prevent* accidental exposure of the inner type's full API (the common advice is "don't implement `Deref` just to avoid typing `.0`" — reserve it for genuine pointer-like types).

## `Drop` interaction

### What is it?

`Drop` is the trait providing a destructor (`fn drop(&mut self)`) run automatically when a value goes out of scope. For smart pointers specifically, `Drop` is the mechanism that actually performs the pointer's "smart" cleanup — freeing heap memory, decrementing reference counts, releasing locks — and understanding how it composes across `Box`, `Rc`/`Arc`, and your own types is essential to reasoning about when cleanup actually happens.

### How it works?

Each smart pointer's own `Drop` implementation does the appropriate cleanup for its kind, and Rust guarantees drop order: **fields drop in declaration order, local variables drop in reverse declaration order**, and drops happen depth-first through nested structures.

```rust
struct Loud(&'static str);

impl Drop for Loud {
    fn drop(&mut self) {
        println!("dropping {}", self.0);
    }
}

fn main() {
    let _a = Loud("a");
    let _b = Loud("b");
    let boxed = Box::new(Loud("boxed"));
    println!("end of main, about to drop everything");
} // prints: dropping boxed, dropping b, dropping a
```

- Local variables drop in **reverse** order of declaration — `boxed` (declared last) drops first, then `_b`, then `_a` — this mirrors how a stack unwinds.
- `Box<Loud>`'s own `Drop` impl (provided by `std`, not shown) first runs `Loud::drop` on the contained value, *then* deallocates the heap memory — the inner value's destructor always runs before the outer pointer's memory is freed.
- This ordering guarantee is what makes RAII patterns (locks, file handles, connections) composable and predictable — you can reason about cleanup order just from variable declaration order, without runtime inspection.

For `Rc`/`Arc`, `Drop` only runs the *inner* value's destructor when the strong count reaches zero — intermediate drops just decrement the counter:

```rust
use std::rc::Rc;

struct Noisy;
impl Drop for Noisy {
    fn drop(&mut self) {
        println!("Noisy actually dropped!");
    }
}

fn main() {
    let a = Rc::new(Noisy);
    let b = Rc::clone(&a);
    println!("dropping b (count will go from 2 to 1)");
    drop(b); // just decrements the count; "Noisy actually dropped!" does NOT print yet
    println!("dropping a (count will go from 1 to 0)");
    drop(a); // count hits 0 here; NOW "Noisy actually dropped!" prints
}
```

- `drop(b)` triggers `Rc<Noisy>`'s `Drop` impl, which decrements the strong count from 2 to 1 and, seeing it's not zero, does *not* touch the inner `Noisy` value at all.
- Only `drop(a)`, bringing the count to 0, actually invokes `Noisy::drop` — this is precisely why `Rc`/`Arc` cycles leak: if the count structurally can never reach zero, the inner value's `Drop` never runs, even though individual `Rc` handles are being dropped along the way.
- You cannot call `.drop()` directly (it's not even callable that way — `Drop::drop` takes `&mut self` but the trait is designed so you can't call it manually); use the free function `std::mem::drop(value)`, which just moves the value in and lets it go out of scope immediately, triggering the normal mechanism.

### What are similar stuff to this?

- **Manual `close()`/`free()` methods (as in languages without destructors)**: alike in performing cleanup; differs because they require the caller to remember to call them, whereas `Drop` runs automatically and deterministically at scope end, even across early returns, panics (during unwinding), and `?`-based error propagation; this is the core RAII guarantee that manual cleanup methods can't provide without extra tooling (`try`/`finally`, linters, etc.).
- **`ManuallyDrop<T>`**: alike in being related to the same `Drop` machinery; differs because it explicitly *suppresses* automatic dropping of the contained value, requiring you to opt back in with `ManuallyDrop::drop` or `ManuallyDrop::into_inner` manually — used in unsafe/low-level code (custom allocators, FFI, union-like structures) where automatic drop timing would be wrong; ordinary code should essentially never need it. What breaks if you get it wrong: forgetting the manual `drop` call leaks whatever resource the destructor would have released (heap memory, a file handle, a lock) — silently, with no warning.
- **`std::mem::forget`**: alike in also being about suppressing cleanup; differs because `forget` leaks the value's resources permanently with no way to run its destructor later (unlike `ManuallyDrop`, which lets you drop it explicitly whenever you choose) — `forget` is safe to call but almost always the wrong tool outside of very specific FFI ownership-transfer patterns, since it guarantees the destructor never runs. What breaks: exactly the same as above — a guaranteed, permanent resource leak, just with no way back.
