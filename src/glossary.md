# Glossary

Quick definitions for terms that often confuse readers coming straight from The Rust Book. Prefer the full chapter when you need depth.

| Term | Plain meaning | Where to read |
|------|---------------|---------------|
| **Aliasing XOR mutability** | Either many shared (`&`) borrows *or* one mutable (`&mut`) borrow — never both overlapping | [Borrowing](./borrowing.md) |
| **Associated type** | A type placeholder named inside a trait (`type Item = ...`) that each implementer fills in | [Associated Types & GATs](./associated-types-gats.md) |
| **Auto trait** | A trait the compiler implements for you from your fields (`Send`, `Sync`, `Unpin`, …) — you rarely write `impl` yourself | [Send and Sync](./send-sync.md) |
| **Discriminant** | The hidden tag Rust uses to know which enum variant is active | [Ownership](./ownership.md), [Repr](./repr-layout.md) |
| **Drop glue** | Compiler-generated code that recursively drops a value’s fields after (or instead of) a custom `Drop` | [Drop / RAII](./drop-raii.md) |
| **dropck** | Drop check — extra borrow-checker rules so destructors cannot use dangling references | [Drop / RAII](./drop-raii.md) |
| **DST / unsized type** | Dynamically sized type (`str`, `[T]`, `dyn Trait`) — size unknown at compile time; only usable behind a pointer | [Trait Objects](./trait-objects.md), [Repr](./repr-layout.md) |
| **Fat pointer** | A pointer that carries extra metadata (e.g. data ptr + length for `&[T]`, or data ptr + vtable for `&dyn Trait`) | [Trait Objects](./trait-objects.md) |
| **GAT** | Generic associated type — an associated type that itself takes lifetime/type parameters | [Associated Types & GATs](./associated-types-gats.md) |
| **HRTB / `for<'a>`** | Higher-ranked trait bound — “for *every* lifetime `'a`, this bound holds” | [Lifetimes](./lifetimes.md), [Closures](./closures.md) |
| **Monomorphization** | Compiling a generic function once per concrete type used, producing specialized machine code | [Generics](./generics.md) |
| **Niche** | An unused bit pattern in a type (e.g. null for references) that Rust can reuse for enum tags | [Ownership](./ownership.md), [Repr](./repr-layout.md) |
| **NLL** | Non-lexical lifetimes — borrows end at last *use*, not necessarily at end of scope | [Borrowing](./borrowing.md) |
| **Object safety / dyn-compatibility** | Rules a trait must satisfy to be usable as `dyn Trait` | [Trait Objects](./trait-objects.md) |
| **Orphan rule** | You may `impl Trait for Type` only if the trait *or* the type is local to your crate | [Traits](./traits.md), [API Design](./api-design.md) |
| **PhantomData\<T\>** | Zero-sized marker that makes the compiler treat your type *as if* it contained a `T` (for variance / dropck / auto traits) | [PhantomData](./phantomdata-variance.md) |
| **Pin** | A guarantee that a value will not be moved in memory until dropped (needed for self-referential futures) | [Pin and Unpin](./pin-unpin.md) |
| **Place** | Compiler jargon for an addressable location: a local, a field, an array slot, etc. | [Ownership](./ownership.md) |
| **Provenance** | The “permission story” attached to a pointer (what allocation it may access) — rules for optimizers / Miri | [Raw Pointers](./raw-pointers.md) |
| **RAII** | Resource Acquisition Is Initialization — acquire a resource when a value is created; release it in `Drop` | [Drop / RAII](./drop-raii.md) |
| **Send / Sync** | Auto traits: `Send` = safe to move to another thread; `Sync` = safe to share (`&T`) across threads | [Send and Sync](./send-sync.md) |
| **Soundness** | Safe code (and safe wrappers around `unsafe`) must never allow undefined behavior | [Unsafe](./unsafe.md) |
| **Thin pointer** | A single machine word pointing at data (no extra length/vtable metadata) | [Smart Pointers](./smart-pointers.md) |
| **UB** | Undefined behavior — the program has broken the language’s rules; anything may happen | [Unsafe](./unsafe.md) |
| **Variance** | How subtyping of a lifetime/type flows through wrappers (`&'a T` is covariant in `'a` and `T`; `&mut T` is invariant in `T`) | [Lifetimes](./lifetimes.md), [PhantomData](./phantomdata-variance.md) |
| **Vtable** | Virtual method table — a table of function pointers used for `dyn Trait` dynamic dispatch | [Trait Objects](./trait-objects.md) |
| **Waker** | A handle an executor gives a future so it can say “poll me again when ready” | [Futures and Poll](./futures-poll.md) |
| **Zero-cost abstraction** | High-level code that (after optimization) costs no more than equivalent hand-written low-level code | [Generics](./generics.md), [API Design](./api-design.md) |
