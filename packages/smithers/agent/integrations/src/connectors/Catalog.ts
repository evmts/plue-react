/**
 * The connector catalog pairs each provider operation with a deterministic example.
 *
 * @since 1.0.0
 */

import * as Collaboration from "./Collaboration.ts"
import * as CommerceAndDesign from "./CommerceAndDesign.ts"
import type { Example, Operation } from "./Contract.ts"
import * as CustomerOperations from "./CustomerOperations.ts"
import * as DocumentsAndReview from "./DocumentsAndReview.ts"
import * as EventsAndContacts from "./EventsAndContacts.ts"
import * as Infrastructure from "./Infrastructure.ts"
import * as Projects from "./Projects.ts"
import * as Publishing from "./Publishing.ts"
import * as RecordsAndSupport from "./RecordsAndSupport.ts"
import * as SchedulingAndMessaging from "./SchedulingAndMessaging.ts"

/**
 * Provider operations in specification order.
 *
 * @since 1.0.0
 * @category operations
 */
export const operations: ReadonlyArray<Operation> = [
  ...DocumentsAndReview.operations,
  ...SchedulingAndMessaging.operations,
  ...Collaboration.operations,
  ...CustomerOperations.operations,
  ...RecordsAndSupport.operations,
  ...CommerceAndDesign.operations,
  ...Projects.operations,
  ...Infrastructure.operations,
  ...EventsAndContacts.operations,
  ...Publishing.operations
]
/**
 * Reusable synthetic fixtures in the same order as the operations.
 *
 * @since 1.0.0
 * @category examples
 */
export const examples: ReadonlyArray<Example> = [
  ...DocumentsAndReview.examples,
  ...SchedulingAndMessaging.examples,
  ...Collaboration.examples,
  ...CustomerOperations.examples,
  ...RecordsAndSupport.examples,
  ...CommerceAndDesign.examples,
  ...Projects.examples,
  ...Infrastructure.examples,
  ...EventsAndContacts.examples,
  ...Publishing.examples
]
