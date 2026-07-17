# PhantomData and Variance

`PhantomData<T>` is a zero-sized marker type that tells the compiler "pretend this struct owns/uses a `T`" without actually storing one. It exists to make unsafe generic code (raw-pointer-based containers, FFI wrappers, typestate patterns) participate correctly in variance, drop-check, and `Send`/`Sync` auto-trait analysis — all of which are normally derived from a type's actual fields. This chapter builds on the variance basics from the lifetimes chapter and goes deeper into why `PhantomData` is needed at all.

## Why `PhantomData` exists

### What is it?

`PhantomData<T>` is a `std::marker` type with size zero — it occupies no space in memory — but the compiler treats a struct containing `PhantomData<T>` as if it logically "uses" `T` for the purposes of variance, auto-trait derivation (`Send`, `Sync`), and drop-check lifetime analysis. It's needed whenever a type's real fields (often raw pointers) don't naturally convey the ownership or borrowing relationship the type actually has with some generic parameter.

### How it works?

The canonical motivating case: a type wrapping a raw pointer to `T`, where the raw pointer alone tells the compiler nothing about ownership. Note this goes noticeably deeper into `unsafe` territory than the `MyBox<T>` in the Book's smart pointers chapter — that version just wraps a `T` directly (`struct MyBox<T>(T);`) to demonstrate `Deref`, with no raw pointers or manual memory management at all. The version below is a from-scratch reimplementation of what `Box` actually does under the hood, raw allocation included, which is why it needs `PhantomData` and manual `Drop` in the first place.

```rust
use std::marker::PhantomData;

struct MyBox<T> {
    ptr: *mut T,
    _marker: PhantomData<T>,
}

impl<T> MyBox<T> {
    fn new(value: T) -> Self {
        let boxed = Box::new(value);
        MyBox { ptr: Box::into_raw(boxed), _marker: PhantomData }
    }
}

impl<T> Drop for MyBox<T> {
    fn drop(&mut self) {
        unsafe { drop(Box::from_raw(self.ptr)); }
    }
}
```

- `*mut T` alone doesn't tell the compiler "this type owns a `T` and is responsible for dropping it" — raw pointers are inert to the compiler's variance and auto-trait machinery; without `PhantomData<T>`, `MyBox<T>` would be treated as *not using* `T` at all in ways that matter for soundness checks.
- `PhantomData<T>` is a zero-sized field — it adds nothing to `MyBox`'s runtime layout (still just one pointer's worth of space) but changes how the compiler reasons about `MyBox<T>` at the type level: variance over `T`, whether `MyBox<T>: Send`/`Sync` depends on `T: Send`/`Sync`, and — critically — the "drop check" rule that a `T` used in this position must strictly outlive `MyBox<T>` if `MyBox` has a `Drop` impl that might access it during destruction.
- Without the marker field, `MyBox<T>` would compile, but its interaction with lifetime and variance analysis would be silently wrong for any `T` containing borrowed data — exactly the kind of thing that produces "sound in my testing, unsound in some edge case" unsafe code.

`PhantomData` also comes in a variant-controlling form: `PhantomData<T>` vs `PhantomData<fn(T) -> T>` vs `PhantomData<*const T>` produce different variance for the enclosing type, because variance is derived structurally from how `T` appears.

```rust
use std::marker::PhantomData;

struct Covariant<T> {
    _marker: PhantomData<T>, // makes the struct covariant in T, like Vec<T>
}

struct Invariant<T> {
    _marker: PhantomData<std::cell::Cell<T>>, // makes the struct invariant in T
}

struct ContravariantFn<T> {
    _marker: PhantomData<fn(T)>, // makes the struct contravariant in T (rare)
}
```

- `PhantomData<T>` by itself makes the enclosing struct covariant in `T`, matching how `Vec<T>` or `Box<T>` behave — safe to substitute a longer-lived `T` where a shorter one is expected, in the same way `&'long T` coerces to `&'short T`.
- `PhantomData<Cell<T>>` makes the struct invariant in `T` — because `Cell<T>` is invariant (it allows interior mutation, so substituting subtypes would be unsound, per the same reasoning covered in the lifetimes/variance discussion), and marker types inherit the variance of whatever they wrap.
- Contravariance (`PhantomData<fn(T)>`) is rare in application code — it shows up in `fn(T)` itself (function pointers are contravariant in their arguments) and occasionally in advanced typestate or callback-registration designs; most day-to-day generic types are covariant or invariant, not contravariant. If the direction-flipping intuition doesn't click yet, don't worry about it here — the Variance Cheat Sheet section later in this chapter walks through it with a dedicated example; feel free to jump there first and come back.

### Drop-check and the `#[may_dangle]` escape hatch

The full mechanics of "drop check" (`dropck`) — why it exists, and a worked example of the ordering rule it enforces — are covered in the Drop/RAII chapter; the short recap: because a type's custom `Drop` impl might access borrowed data during its destructor, the compiler conservatively requires any generic lifetime parameter used by a droppable type to strictly outlive that type. What's new here is how `PhantomData` connects to that rule and where its escape hatch lives.

- dropck's conservatism sometimes rejects sound programs — cases where the `Drop` impl provably *doesn't* touch the borrowed data — which is where `PhantomData`'s cousin, the unstable `#[may_dangle]` attribute (used inside std/core, not available on stable), lets a type's authors assert "my destructor doesn't access this generic parameter, relax the dropck requirement." `Vec<T>`'s own `Drop` impl uses this internally.
- For ordinary application code without unsafe generic containers, you never write `#[may_dangle]` — it's mentioned here because it's the deeper mechanism `PhantomData`-driven variance/dropck reasoning connects to, and it explains why some std types have looser lifetime requirements around drop than a naive reading of dropck would suggest.

### Zero-sized types and the `_marker` naming convention

`PhantomData<T>` fields are conventionally named `_marker` or `_phantom` with a leading underscore, since they're never read — the underscore suppresses the "unused field" style of confusion (though it doesn't suppress an actual "field never read" warning the same way unused *variables* get suppressed, since the field is meaningfully used by the type system even if not by runtime code).

```rust
use std::marker::PhantomData;

struct TypedId<T> {
    id: u64,
    _marker: PhantomData<T>,
}

impl<T> TypedId<T> {
    fn new(id: u64) -> Self {
        TypedId { id, _marker: PhantomData }
    }
}

fn process_user(id: TypedId<User>) { /* ... */ }
struct User;
struct Product;

fn main() {
    let user_id: TypedId<User> = TypedId::new(1);
    let product_id: TypedId<Product> = TypedId::new(2);
    process_user(user_id);
    // process_user(product_id); // compile error: TypedId<Product> != TypedId<User>
}
```

- This is the "typestate" or "phantom type" pattern used purely at the type level with zero runtime representation: `TypedId<User>` and `TypedId<Product>` are both just a `u64` at runtime, but the compiler treats them as distinct, incompatible types, preventing you from accidentally passing a product ID where a user ID is expected.
- `PhantomData<T>` here isn't about unsafe raw pointers at all — it's the general mechanism for "attach a compile-time-only type tag to an otherwise identical runtime representation," useful for unit systems, state machines, and ID-type safety without any unsafe code.
- Because `PhantomData<T>` requires `T` to actually be *used* somewhere in the struct for the generic parameter to be considered "constrained" (Rust requires every generic parameter to appear in the type's fields, or it's a compile error: "parameter `T` is never used") — `PhantomData` is frequently the *only* reason the `T` parameter is allowed to exist on the struct at all.

### What are similar stuff to this?

- **Raw fields that happen to encode ownership (e.g. a bare `*mut T` with no marker)**: alike in being about the same underlying data; differs because without `PhantomData`, the compiler derives variance, auto-traits, and dropck behavior purely from the fields that exist — a bare raw pointer conveys none of the "owns a `T`" semantics, silently producing incorrect (usually overly permissive) variance; always pair unsafe raw-pointer-based generic containers with an explicit `PhantomData<T>` (or the appropriate variant like `PhantomData<*const T>` if you want invariance-free covariance while still denoting non-ownership).
- **Newtype wrappers (`struct Meters(f64)`)**: alike in both being zero-runtime-cost, compile-time-only type distinctions; differs because a newtype wraps a *value* you actually store, while `PhantomData` tags a type parameter you *don't* store; the `TypedId<T>` pattern above actually combines both ideas — a real `u64` payload plus a phantom type tag.
- **Marker traits (`Send`, `Sync`, `Copy`)**: alike in being compiler-recognized, zero-runtime-footprint type-level facts; differs because marker traits are *auto-derived or opted into* based on a type's structure and are about *capabilities* (can this cross a thread boundary, can this be bitwise duplicated), while `PhantomData` is a *field* you place to influence how those capabilities get derived for types the compiler otherwise can't see through (like raw pointers).
- **Java/C# generic type erasure "witness" patterns**: alike in trying to preserve type information that would otherwise be erased; differs because those languages sometimes need runtime tricks (reified generics, `Class<T>` tokens) to recover type information at runtime, while Rust's generics are never erased at compile time in the first place (see the generics chapter on monomorphization) — `PhantomData` is purely about steering *static* analysis, not about runtime type recovery.

## `PhantomData` and auto-trait derivation (`Send`/`Sync`)

### What is it?

`Send` and `Sync` are auto traits: the compiler derives them automatically for a struct by checking whether *every field* is `Send`/`Sync`, with no way to opt in manually for a stable, safe type (you can only opt a type *out* via an explicit negative impl, or provide the guarantee yourself inside `unsafe impl` when the fields alone don't convey it). Because `PhantomData<T>` counts as "containing a `T`" for this analysis even though it stores nothing, it directly affects whether your generic type is thread-safe according to the compiler — another reason the *choice* of what to put inside `PhantomData` matters, not just whether you include it.

### How it works?

```rust
use std::marker::PhantomData;
use std::rc::Rc;

struct RawWrapper<T> {
    ptr: *mut T,
    _marker: PhantomData<T>, // struct is Send/Sync iff T is Send/Sync
}

struct NotThreadSafe<T> {
    ptr: *mut T,
    _marker: PhantomData<Rc<T>>, // Rc is never Sync/Send, so this struct never is either
}
```

- `RawWrapper<T>`'s auto-derived `Send`/`Sync` status follows `T`'s — if `T: Send`, the compiler considers `RawWrapper<T>: Send` too, *even though* the actual field is a raw pointer (`*mut T` is itself neither `Send` nor `Sync` on its own) — because the `PhantomData<T>` field, not the raw pointer, is what the auto-trait analysis keys off in terms of expressing intended ownership semantics. In practice, authors of raw-pointer-based containers usually need an explicit `unsafe impl<T: Send> Send for RawWrapper<T> {}` because the raw pointer field itself blocks the auto-derivation from firing automatically — `PhantomData` documents intent and drives variance/dropck, but you often still must assert `Send`/`Sync` by hand for types with raw pointer fields.
- `PhantomData<Rc<T>>` poisons the auto-derivation deliberately: since `Rc<T>` is never `Sync` (and only `Send` if `T: Send`, though in practice `Rc` is documented as never `Send` either, precisely to prevent two threads from racing on its non-atomic reference count), embedding `PhantomData<Rc<T>>` forces the enclosing type to inherit that same non-thread-safety, useful when you want to mark a type as "logically like an `Rc`" (e.g., it's cheaply cloneable in a way that isn't thread-safe) even if it doesn't literally store one.
- This is a deliberate, common technique for hand-rolled smart pointers: choose the `PhantomData` payload not just for variance, but specifically to inherit the right `Send`/`Sync` posture from a std type with the semantics you want to mirror.

### What are similar stuff to this?

- **Explicit `unsafe impl Send`/`unsafe impl Sync`**: alike in both being ways to grant or shape auto-trait status; differs because explicit unsafe impls are a direct, unconditional assertion you're responsible for proving sound, while `PhantomData`-driven derivation is conditional on a generic parameter and checked structurally by the compiler; the two are frequently used together — `PhantomData` for the type-level bookkeeping, an explicit `unsafe impl` for the parts (like raw pointers) auto-derivation can't see through.
- **Negative impls (`impl !Send for T {}`)**: alike in controlling auto-trait status; differs because negative impls are an unstable feature for explicitly opting a type *out* of an auto trait regardless of its fields, whereas `PhantomData` works within the stable, structural derivation rules by changing what the compiler thinks the type "contains."

## Variance Cheat Sheet: Covariant, Invariant, Contravariant

### What is it?
Variance answers one precise question for a generic type `F<T>`: if `Sub` is a "subtype" of `Super` (in Rust, this basically only ever means "a longer lifetime is a subtype of a shorter one," since Rust has no nominal type hierarchy), is `F<Sub>` a subtype of `F<Super>`? The answer — covariant (yes, same direction), invariant (no, must match exactly), or contravariant (yes, but reversed) — is derived mechanically by the compiler from each type's structure, and it's worth having the common cases memorized rather than re-derived every time.

### How it works?

Everything so far in this chapter has been building toward this table: each `PhantomData` choice above mapped to a specific variance outcome, and the table below is simply that same reasoning applied to every common std type, in one place, so you have a single reference instead of re-deriving each case from first principles. The reference cheat sheet, all real, checkable in the standard library:

| Type shape | Variance in `T` | Why |
|---|---|---|
| `&'a T` | covariant in `'a` and `T` | reading through a shared reference can't observe a "wrong" subtype |
| `&'a mut T` | covariant in `'a`, **invariant** in `T` | writing through it could store a wrong-subtype value |
| `Box<T>`, `Vec<T>`, `Rc<T>`, `Arc<T>` | covariant in `T` | they own `T` but expose no way to write a "wrong" value back through a shared alias |
| `Cell<T>`, `RefCell<T>`, `UnsafeCell<T>` | **invariant** in `T` | interior mutability through a shared reference — same hazard as `&mut T` |
| `fn(T) -> ()` (`T` in argument position) | **contravariant** in `T` | a function accepting `Super` can be used where one accepting `Sub` is expected, but not the reverse |
| `fn() -> T` (`T` in return position) | covariant in `T` | same reasoning as `&T` — you only ever read the output |
| `PhantomData<T>` | covariant in `T` | matches `T` appearing in a "read-only" structural position |
| `*const T` | covariant in `T` | modeled the same as a shared reference |
| `*mut T` | **invariant** in `T` | modeled the same as `&mut T`, conservatively |

```rust
fn variance_examples<'short, 'long: 'short>(long: &'long str) {
    // Covariant: a &'long str can be used wherever &'short str is expected.
    let _short_ref: &'short str = long;

    // Invariant example: this does NOT compile if uncommented, because
    // &mut T is invariant in T — you can't treat &mut &'long str as
    // &mut &'short str even though 'long: 'short.
    //
    // fn assign_through<'short, 'long: 'short>(
    //     slot: &mut &'short str,
    //     value: &'long str,
    // ) {
    //     *slot = value; // this line alone is fine (covariant in the outer &mut's target isn't the issue)
    // }
    // The real invariance bite is when you try to pass a &mut &'long str
    // as a &mut &'short str argument — the compiler rejects that coercion.
}
```

- The single unifying principle behind every "invariant" row: **any position that allows writing a value back through a shared/aliasable path must be invariant**, because if it weren't, you could stash a short-lived value through a "widened" alias and later read it back out as if it were long-lived — a direct path to use-after-free.
- `fn(T) -> ()` being contravariant is the one genuinely unintuitive row — the mental trick: a context expecting "a function that can handle a `Sub`" can always be given "a function that can handle *any* `Super`, including all `Sub`s" instead, so the subtyping direction flips relative to `T` itself. This is why contravariance is often introduced via function argument positions specifically, and rarely encountered anywhere else in ordinary Rust code.
- `*const T` and `*mut T` mirror `&T`/`&mut T`'s variance exactly, even though raw pointers carry none of the borrow checker's actual aliasing enforcement — the compiler still tracks variance for them structurally, which matters when a raw-pointer-based container's `PhantomData` choice is meant to match the pointer's real semantics (see below).

### What are similar stuff to this?

- **Kotlin's `out`/`in` generic modifiers**: the same three variance categories, but explicit and chosen by the type's *author* at the declaration site (`class Box<out T>`), rather than derived structurally by the compiler from usage the way Rust does it — Rust trades explicit control for "you basically never have to think about it unless you're writing unsafe generic containers."
- **Java's use-site wildcards (`? extends T`, `? super T`)**: covariance/contravariance chosen per *use site* rather than per type definition — closer to Rust's HRTB-adjacent flexibility in spirit, but solving the variance problem at a different point in the type's lifecycle (call site vs. definition site).
- **C#'s `out`/`in` on generic interfaces**: essentially identical to Kotlin's model and the same declaration-site opt-in approach; useful to know if arriving in Rust from a C#/.NET background, since the *concepts* (covariant producer, contravariant consumer) transfer directly even though the syntax and enforcement mechanism differ.

## Choosing the Right `PhantomData` Payload for Raw-Pointer Containers

### What is it?
When wrapping a raw pointer in a custom smart pointer or unsafe container, the *type you put inside* `PhantomData<...>` is a real design decision, not a formality — it should mirror the actual ownership and aliasing semantics your type has with `T`, because that choice directly drives the variance, `Send`/`Sync`, and dropck conclusions the compiler will draw. Getting it wrong doesn't cause a compile error; it produces a type that compiles fine but is silently unsound for some caller's use case.

### How it works?

A practical decision guide for what to put inside `PhantomData<...>` when your real field is a raw pointer:

1. **Your type owns a `T` outright** (like a hand-rolled `Box<T>`, dropping and freeing it): use `PhantomData<T>`. This gives covariance (matching `Box`/`Vec`) and ties `Send`/`Sync` derivation and dropck to `T` directly, matching genuine ownership.
2. **Your type holds a shared, read-only view into a `T` you don't own** (like a hand-rolled borrowing iterator over external data): use `PhantomData<&'a T>` (or `PhantomData<*const T>` if you deliberately don't want to also carry a real lifetime parameter) for the same covariance a real `&'a T` would have.
3. **Your type allows mutation through a shared handle to `T`** (like a hand-rolled `Cell<T>`-alike): use `PhantomData<*mut T>` or `PhantomData<Cell<T>>` to force invariance, matching the real aliasing hazard.
4. **Your type is logically like an `Rc<T>`** (cheap-clone, shared, explicitly not thread-safe): use `PhantomData<Rc<T>>` to inherit `!Send`/`!Sync` for free, as shown in the auto-trait section above, even if you don't literally store an `Rc`.

```rust
use std::marker::PhantomData;

// Case 1: owns T outright, like Box<T>.
struct OwningBox<T> {
    ptr: *mut T,
    _owns: PhantomData<T>,
}

// Case 2: borrows T immutably from elsewhere, like a custom iterator.
struct BorrowingView<'a, T> {
    ptr: *const T,
    _borrow: PhantomData<&'a T>,
}

// Case 3: allows shared mutation, like a custom Cell.
struct SharedMutable<T> {
    ptr: *mut T,
    _cell_like: PhantomData<std::cell::Cell<T>>,
}
```

- `OwningBox<T>`'s choice of `PhantomData<T>` (not `PhantomData<*mut T>`) matters for dropck: it tells the compiler this type's destructor may genuinely drop a `T`, which is the conservative-but-correct assumption for something that owns its pointee — using `PhantomData<*mut T>` instead would understate the relationship and could let unsound code compile.
- `BorrowingView`'s `PhantomData<&'a T>` correctly threads the `'a` lifetime parameter through variance analysis exactly as a real `&'a T` field would, even though the actual field is a raw pointer with no lifetime of its own — without this, a caller couldn't rely on `BorrowingView<'long, T>` being usable where `BorrowingView<'short, T>` is expected, breaking an otherwise-reasonable subtyping expectation.
- `SharedMutable`'s `PhantomData<Cell<T>>` is what correctly forces invariance in `T` — if this type instead used plain `PhantomData<T>` (covariant), callers could exploit the mismatch between the compiler's believed variance and the type's real shared-mutation behavior to construct an unsound substitution, similar to the `&mut Super`/`&mut Sub` hazard discussed earlier in this book.
- None of these three raw-pointer fields, by themselves, grant `Send`/`Sync` — regardless of the `PhantomData` choice, raw pointer fields still typically require an explicit `unsafe impl Send`/`unsafe impl Sync` written by the author, since auto-derivation doesn't look through raw pointers at all (only through the `PhantomData` marker's payload type).

### What are similar stuff to this?

- **The `PhantomData<T>` vs. `PhantomData<Cell<T>>` distinction from the "Why PhantomData Exists" section**: this section is the practical, decision-oriented follow-through on that same table — the earlier section shows *that* the choice changes variance, this one gives a repeatable rule for *which* choice matches a given container's real semantics.
- **`std::marker::PhantomData<fn() -> T>`**: a less common but sometimes-seen alternative to plain `PhantomData<T>` specifically when authors want covariance in `T` while deliberately avoiding any implication of *owning* a `T` for auto-trait purposes (since `fn() -> T`'s own auto-trait properties don't depend on `T` needing to be `Send`/`Sync` at all, function pointers being `Send + Sync` unconditionally) — a niche refinement worth recognizing in library source rather than reaching for by default.
- **Real standard-library containers' internal `PhantomData` usage**: `Vec<T>`'s internals (via `RawVec`), `LinkedList<T>`, and similar own-and-manage-raw-memory types all follow exactly this "match the marker to the real semantics" discipline internally; reading their source (or the Nomicon's treatment of them) is the natural next step after internalizing the decision guide above.

## Typestate: Encoding State Transitions with `PhantomData`

### What is it?
The typestate pattern uses distinct, zero-cost marker types (often empty structs) plus `PhantomData<State>` to make illegal state transitions a compile error instead of a runtime check — e.g., forbidding a call to `.send()` on a connection type before `.connect()` has been called, entirely at the type level, with the state markers vanishing completely at runtime.

### How it works?

```rust
use std::marker::PhantomData;

struct Locked;
struct Unlocked;

struct Door<State> {
    _state: PhantomData<State>,
}

impl Door<Locked> {
    fn new() -> Self {
        Door { _state: PhantomData }
    }

    fn unlock(self) -> Door<Unlocked> {
        println!("unlocking");
        Door { _state: PhantomData }
    }
}

impl Door<Unlocked> {
    fn open(&self) {
        println!("opening");
    }

    fn lock(self) -> Door<Locked> {
        println!("locking");
        Door { _state: PhantomData }
    }
}

fn main() {
    let door = Door::<Locked>::new();
    // door.open(); // compile error: no `open` method on Door<Locked>
    let door = door.unlock();
    door.open(); // fine — Door<Unlocked> has `open`
    let _door = door.lock();
}
```

- Each transition method (`unlock`, `lock`) consumes `self` by value and returns a `Door<OtherState>` — this forces callers to shadow or rebind the variable, and makes it structurally impossible to call `.open()` on a `Door<Locked>`, since that `impl` block simply doesn't exist for that type parameter.
- `PhantomData<State>` is, once again, the only reason `State` is allowed to appear as a generic parameter on `Door<State>` at all — without it, the compiler would reject the struct definition with "parameter `State` is never used," since no real field mentions it.
- At runtime, `Door<Locked>` and `Door<Unlocked>` have completely identical layout (zero-sized state, nothing else) — every bit of this safety is enforced purely by the type checker at compile time and costs nothing when the program actually runs; this is the general promise of zero-cost abstractions applied specifically to state machines.
- This scales to richer state graphs (a builder pattern with required-fields-set tracking, a network protocol handshake's stages, a transaction's begin/commit/rollback lifecycle) — anywhere "you must call things in a specific order" is a real invariant worth enforcing at compile time rather than with a runtime `assert!` or a panic.

### What are similar stuff to this?

- **The `TypedId<T>` example from earlier in this chapter**: the same underlying mechanism (a phantom type parameter distinguishing otherwise-identical runtime representations), applied to preventing category mix-ups (user IDs vs. product IDs) rather than sequencing operations — typestate is really "typed IDs, but the tag represents a *stage* instead of a *category*."
- **Builder pattern with runtime `Option` checks**: the more common, less type-safe alternative — a builder that stores `Option<Field>` and panics or returns `Err` at `.build()` time if a required field is missing; typestate can express the same requirement at compile time instead, at the cost of a more complex type signature and less flexibility for optional/conditional construction paths.
- **Session types (a formalism from concurrency theory)**: the academic ancestor of typestate applied specifically to communication protocols — encoding a protocol's valid message sequences directly into the types of channel endpoints, so that sending an out-of-order message is a type error; Rust's typestate pattern is the practical, ad hoc version of the same idea, without a dedicated language feature for it.
