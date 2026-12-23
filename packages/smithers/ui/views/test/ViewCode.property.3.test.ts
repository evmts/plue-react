// A separate file lets Vitest run this batch in its own worker alongside ViewCode.property.test.ts.
import { realmProperties } from "./fixtures/realmProperties.ts"

realmProperties(3)
