---
title: "API reference"
description: "Every public export of @smthrs/errors: the SmithersError class and its options, the two refinements, and the error code table with its derived type, list, and lookups."
sidebar:
  order: 2
---

`@smthrs/errors` exports two modules. You can import their members from the
root entry point or from each module's subpath.

```ts
import { SmithersError, smithersErrorDefinitions } from "@smthrs/errors"
// or
import { smithersErrorDefinitions } from "@smthrs/errors/ErrorCode"
import { SmithersError } from "@smthrs/errors/SmithersError"
```

`@smthrs/errors/package.json` is exported. `@smthrs/errors/internal/*` and
`@smthrs/errors/*/index` are not.

## Example

```ts
import { isSmithersError, SmithersError } from "@smthrs/errors"

try {
  throw new SmithersError("INVALID_INPUT", "maxLength must be between 1 and 4096.", { maxLength: 0 })
} catch (error) {
  if (!isSmithersError(error)) throw error
  console.log(error.code, error.summary, error.details)
}
```

## SmithersError

The error class the integration adapters raise, and the only class in the
package.

### class SmithersError

```vibe
class SmithersError extends TaggedError("SmithersError" as string)<{
  readonly _tag: string
  readonly message: string
  readonly code: SmithersErrorCode
  readonly summary: string
  readonly docsUrl: string
  readonly details?: Readonly<Record<string, unknown>>
}> {
  constructor(
    code: SmithersErrorCode,
    summary: string,
    details?: Record<string, unknown>,
    options?: SmithersErrorOptions
  )

  override toJSON(): Record<string, unknown>
}
```

The class extends Effect's `Data.TaggedError`, through the VibeLang prelude's
`TaggedError`, and every field is readonly. It is a class rather than an
`error` declaration because a declaration takes no constructor, no `_tag`
field and no subclass (VibeLang VIP-13).

Constructor parameters:

| Parameter | Type                      | Meaning                                                                                              |
| --------- | ------------------------- | ---------------------------------------------------------------------------------------------------- |
| `code`    | `SmithersErrorCode`       | The machine-readable classification. Required, and closed by its type over the two documented codes. |
| `summary` | `string`                  | The message a person reads, without the documentation URL. Required.                                 |
| `details` | `Record<string, unknown>` | Caller-supplied context. Optional. Omitting it leaves the instance with no own `details` property.   |
| `options` | `SmithersErrorOptions`    | The cause and the documentation-URL switch. Optional.                                                |

Fields:

| Field     | Type                                               | Meaning                                                                                                                                                          |
| --------- | -------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `code`    | `SmithersErrorCode`                                | The code the constructor received, unchanged.                                                                                                                    |
| `summary` | `string`                                           | The summary with every trailing `" See <docsUrl>"` removed, including copies separated by whitespace.                                                            |
| `docsUrl` | `string`                                           | Always `ERROR_REFERENCE_URL`.                                                                                                                                    |
| `details` | `Readonly<Record<string, unknown>>` or `undefined` | A frozen shallow copy of the record passed in, or absent as an own property when none was passed. Nested values are shared by reference and are not deep-frozen. |
| `_tag`    | `string`                                           | The Effect tag: the class's own name, `"SmithersError"` or a subclass's. An enumerable own property, as `Data.TaggedError` sets it.                              |
| `name`    | `string`                                           | The tag, from the class's prototype, as `Data.TaggedError` sets it.                                                                                              |
| `message` | `string`                                           | Inherited from `Error`: `summary` plus `" See <docsUrl>"`, unless `includeDocsUrl` is `false` or `summary` is blank.                                             |
| `cause`   | `unknown`                                          | Inherited from `Error`, and an own property only when `options.cause` is not `undefined`. Stored verbatim.                                                       |

Enumerable own properties are `code`, `summary`, `docsUrl`, `details` when
supplied, and `_tag`, in that order, then a subclass's own fields. `Object.keys` and `JSON.stringify` therefore show
those and nothing else. `util.inspect`, and so `console.log`, formats the
instance as an `Error`: the stack headed by `name` and `message`, the
enumerable fields, and a `[cause]` entry when a cause is supplied. Redact a
cause before attaching it.

`SmithersError` is an Effect tagged error: yielding an instance inside
`Effect.gen` fails the effect with it, and `Effect.catchTag` routes by `_tag`.
In TypeScript, a subclass must set its own `_tag` after `super(...)` and set
its prototype's `name`:

```ts
class AdapterError extends SmithersError {
  declare readonly _tag: "AdapterError"

  constructor(...args: ConstructorParameters<typeof SmithersError>) {
    super(...args)
    this._tag = "AdapterError"
  }
}
AdapterError.prototype.name = "AdapterError"
```

A plain `class AdapterError extends SmithersError {}` inherits the base tag
and name. See [Raise a SmithersError from an adapter](./guides/raise-an-error.md#subclass-when-you-have-typed-fields)
for the `IntegrationError` constructor with typed fields.

Since a `SmithersError` may be any subclass, its `_tag` is typed `string`:
`catchTag("SmithersError")` handles
base instances and leaves `SmithersError` in the failure type, and a match by
class, `when SmithersError:`, handles the whole family.

### SmithersErrorOptions

```ts
interface SmithersErrorOptions {
  readonly cause?: unknown
  readonly includeDocsUrl?: boolean
}
```

| Field            | Default | Meaning                                                                                                                           |
| ---------------- | ------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `cause`          | none    | Stored verbatim and not redacted. `undefined` is treated as no cause, so a subclass may always spell the key.                     |
| `includeDocsUrl` | `true`  | Set `false` to leave the documentation URL out of `message`. The suffix is still stripped from a summary that already carried it. |

### isSmithersError

```ts
const isSmithersError: (value: unknown) => value is SmithersError
```

Checks `instanceof` against the local `SmithersError` constructor. It accepts
subclasses and returns `false` if a proxy throws during prototype lookup.
Use `hasSmithersErrorShape` for errors from another copy of this package.

### SmithersErrorShape

```ts
interface SmithersErrorShape extends Error {
  readonly code: SmithersErrorCode
  readonly summary: string
  readonly docsUrl: string
  readonly details?: object | undefined
}
```

A foreign error can match this shape without `_tag` or `toJSON()`. Use
`isSmithersError` when you need those members. The structural check accepts
objects such as `Date` and `Map` in `details`, so check for individual keys
before reading them.

### hasSmithersErrorShape

```ts
const hasSmithersErrorShape: (value: unknown) => value is SmithersErrorShape
```

Whether `value` has the structural fields of a `SmithersError`. Answers `true`
when all four hold:

1. `value instanceof Error`.
2. `isSmithersErrorCode(value.code)`, so the code is one of the two documented
   codes.
3. `value.summary` and `value.docsUrl` are both strings.
4. `value.details` is absent, `undefined`, or a non-null, non-array object.

Every inspection runs inside a `try`. A throwing property getter on any of the
four fields, or a proxy whose prototype lookup throws, answers `false` rather
than escaping the refinement, so classifying a hostile value cannot replace the
failure being handled.

Narrows `value.code` to `SmithersErrorCode`, so an exhaustive `switch` type
checks after the call. Use it for a value that crossed a module-instance
boundary. It cannot distinguish a correct instance from a deliberate forgery
that sets the same four fields.

## ErrorCode

The code table, the type derived from it, and the lookups over it.

### ERROR_REFERENCE_URL

```ts
const ERROR_REFERENCE_URL:
  "https://github.com/smithersai/smithers/blob/main/packages/errors/docs/reference/error-codes.md"
```

The documentation page every code points at, and the value of every instance's
`docsUrl`. The constructor appends `" See ${ERROR_REFERENCE_URL}"` to the
message.

### SmithersErrorCode

```ts
type SmithersErrorCode = keyof typeof smithersErrorDefinitions
```

A code carried by a `SmithersError`. Derived from the keys of
`smithersErrorDefinitions`, so the set is closed:
`"INVALID_INPUT" | "INTEGRATION_ERROR"`.

### SmithersErrorDefinition

```ts
interface SmithersErrorDefinition {
  readonly when: string
  readonly details?: string
}
```

What a code means and when it is raised. `when` is the raising condition.
`details` describes the shape of the `details` record the raise sites attach,
and is absent for a code that attaches none. Both are prose for a human;
nothing validates a constructed error against them.

### smithersErrorDefinitions

```ts
const smithersErrorDefinitions: {
  readonly INVALID_INPUT: { readonly when: string; readonly details: string }
  readonly INTEGRATION_ERROR: { readonly when: string; readonly details: string }
}
```

Every known code with the condition that raises it. This table is the runtime
source of truth: `SmithersErrorCode` and `smithersErrorCodes` are both derived
from its keys. The table and each definition inside it are frozen at module
load. The expanded form, with raise sites, is the
[Error code reference](./reference/error-codes.md).

### smithersErrorCodes

```ts
const smithersErrorCodes: ReadonlyArray<SmithersErrorCode>
```

Every documented code, in declaration order: `INVALID_INPUT`,
`INTEGRATION_ERROR`. Frozen at module load.

### isSmithersErrorCode

```ts
const isSmithersErrorCode: (code: unknown) => code is SmithersErrorCode
```

Whether `code` is one this package documents. Answers from `Object.hasOwn`
against `smithersErrorDefinitions`, so it rejects a non-string, an empty
string, and every inherited property name, including `toString`,
`hasOwnProperty`, `constructor`, and `__proto__`.

### getSmithersErrorDefinition

```ts
const getSmithersErrorDefinition: (code: unknown) => SmithersErrorDefinition | undefined
```

The definition for `code`, or `undefined` when it is not a documented code.
Returns the frozen table entry itself, not a copy.

## Related

- [Error code reference](./reference/error-codes.md): every code with its current construction
  sites and the caller's move.
- [The shape of a SmithersError](./concepts/error-shape.md): the guarantee
  behind each field.
- [`@smthrs/integrations`](/api/integrations): the only consumer, and the source
  of the `IntegrationError` subclass.
