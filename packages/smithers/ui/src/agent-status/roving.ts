/**
 * Moving focus among a list's items by key (`NoticeKeyAction`'s moves): the
 * toast stack's toasts and the notifications panel's entries. DOM only.
 */
import type { NoticeKeyAction } from "./notices";

/**
 * Focuses the next, previous, first or last of `selector`'s matches inside
 * `container`, counting from the one that is or holds `from`, including siblings inside
 * its optional `itemContainer`. Returns whether
 * `action` was a move and an item took focus; any other action, or a list with
 * no items, moves nothing.
 */
export const moveFocus = (container: Element, selector: string, action: NoticeKeyAction, from: Element | null, itemContainer?: string): boolean => {
  if (action !== "next" && action !== "previous" && action !== "first" && action !== "last") return false;
  const items = [...container.querySelectorAll<HTMLElement>(selector)];
  if (items.length === 0) return false;
  const at = items.findIndex((item) => from !== null && (item === from || item.contains(from) || (itemContainer !== undefined && item.closest(itemContainer)?.contains(from))));
  const index = action === "first"
    ? 0
    : action === "last"
    ? items.length - 1
    : action === "next"
    ? Math.min(at + 1, items.length - 1)
    : Math.max(at - 1, 0);
  items[index]!.focus();
  return true;
};

/** What a control is called, to find the same one in a replacement. */
const nameOf = (control: Element): string => control.getAttribute("aria-label") ?? control.textContent;

/**
 * What takes focus after `control` left the page with, or from inside, its `item` (`null`: it was outside every item).
 * `was` and `now` are the items before and after; one with no match for `selector` is passed over. First the same item,
 * or its replacement by `data-subject`, on the control of the same name; then the nearest item kept, after it and then
 * before it; then the one now in its place. `undefined` with none.
 */
export const focusAfterRemoval = (
  control: Element,
  item: Element | null,
  was: ReadonlyArray<Element>,
  now: ReadonlyArray<Element>,
  selector: string,
): HTMLElement | undefined => {
  const items = now.filter((other) => other.querySelector(selector) !== null);
  const subject = item?.getAttribute("data-subject") ?? null;
  const same = items.find((other) => other === item || (subject !== null && other.getAttribute("data-subject") === subject));
  const twin = same && [...same.querySelectorAll<HTMLElement>("button")].find((button) => nameOf(button) === nameOf(control));
  if (twin !== undefined) return twin;
  const at = item === null ? was.length : Math.max(was.indexOf(item), 0);
  const kept = (other: Element) => items.includes(other);
  const next = same ?? was.slice(at + 1).find(kept) ?? was.slice(0, at).reverse().find(kept) ?? items[Math.min(at, items.length - 1)];
  return next?.querySelector<HTMLElement>(selector) ?? undefined;
};
