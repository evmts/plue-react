/** @jsxImportSource react */
import { Children, type ComponentProps, type FocusEvent, type KeyboardEvent, type ReactNode, type RefObject, useEffect, useLayoutEffect, useRef, useState } from "react";
import { Button } from "../button";
import { cn } from "@smthrs/ui-css";
import { useInjectUiCss } from "../styles";
import { isNoticeHotkey, isTypingTarget, NOTICE_GLYPHS, NOTICE_KEYS, NOTICE_WORDS, noticeKeyAction, type NoticeState } from "./notices";
import { focusAfterRemoval, moveFocus } from "./roving";
import { useToastClearance } from "./useToastClearance";

/** What takes focus in each toast: its open button, else its action, else Hide. */
const TOAST_FOCUS = '[data-slot="toast"] [data-toast-focus]';
const TOAST = '[data-slot="toast"]';

/**
 * Keeps the keyboard's place when the control holding it leaves the page: its toast was hidden, expired, folded behind
 * `+N` or replaced by its next version. Focus goes where `focusAfterRemoval` says, else to `+N`, else to `before`, and
 * `moved` is set. Only focus the browser dropped moves, and only the keyboard's: a pointer's click shows no focus, so a
 * letter typed after it must not reach a toast.
 */
function useKeptFocus(section: RefObject<HTMLElement | null>, before: RefObject<HTMLElement | null>, moved: RefObject<boolean>) {
  const held = useRef<{ readonly control: Element; readonly toast: Element | null } | null>(null);
  const shown = useRef<ReadonlyArray<Element>>([]);
  useLayoutEffect(() => {
    const was = shown.current;
    shown.current = [...section.current?.querySelectorAll(TOAST) ?? []];
    const left = held.current;
    if (left === null || left.control.isConnected) return;
    held.current = null;
    if (document.activeElement !== null && document.activeElement !== document.body) return;
    const next = focusAfterRemoval(left.control, left.toast, was, shown.current, TOAST_FOCUS)
      ?? section.current?.querySelector<HTMLElement>(".sui-toast-more")
      ?? before.current;
    if (next === null || !next.isConnected) return;
    moved.current = true;
    next.focus();
  });
  const hold = (control: Element) => {
    held.current = { control, toast: control.closest(TOAST) };
  };
  return {
    hold,
    onFocus: (event: FocusEvent<HTMLElement>) => {
      if (event.target.matches(":focus-visible")) hold(event.target);
      else held.current = null;
    },
    // A window going to the background blurs its element too, which stays the document's active one.
    onBlur: (event: FocusEvent<HTMLElement>) => {
      if (document.activeElement !== event.target) held.current = null;
    },
  };
}

export type ToastStackProps = Omit<ComponentProps<"section">, "children"> & {
  /** The toasts, most urgent first. */
  children?: ReactNode;
  /** The person's other entries, such as settled ones. They show only while the stack is expanded, after the toasts. */
  more?: ReactNode;
  /**
   * Opens the person's entries elsewhere, such as a notifications panel, in place of expanding the stack: `+N` counts
   * the toasts past `max` plus `moreCount`, and calls this. `more` is then not shown.
   */
  onMore?: () => void;
  /** With `onMore`: how many entries the person has besides the toasts. Default 0. */
  moreCount?: number;
  /** How many toasts show before `+N`. Default 3. */
  max?: number;
  /** The region's accessible name. Default `Notifications`. */
  label?: string;
  /**
   * `fixed` (the default) floats at the window's bottom-left. `anchored` hangs just under its positioned parent, such
   * as a page's header, at the parent's end edge, over whatever follows: it takes no layout space, so a toast arriving
   * or leaving never moves the page (apps/mvp decision 0137).
   */
  placement?: "fixed" | "anchored";
  /**
   * A CSS selector for page headers and primary actions an anchored stack must clear.
   * Tracks actual bounds across wrapping, mounting and scroll. A crowded viewport
   * scrolls the overlay in its largest free gap; the page never reserves space.
   */
  avoid?: string;
};

/**
 * The toast stack (apps/mvp decision 0009 §4): bottom-left, or anchored under
 * a header, at most `max` toasts, and `+N`: with `onMore` it opens the
 * person's entries elsewhere; else it expands the rest in place, the toasts
 * past `max` then the `more` entries, and reads `Less` to collapse them again.
 * Either placement overlays the page: a toast's arrival and departure never
 * take layout space, and each toast fades and slides in (opacity and transform
 * only). A polite live region, so a new toast is announced without taking
 * focus. Alt+T focuses its first toast outside editable fields, arrows (and J and K,
 * Home and End) move between its toasts, and Escape gives focus back. Renders
 * nothing while it has no toasts and nothing more.
 * A focused toast that leaves passes the keyboard to its replacement (the toast
 * with its `data-subject`), else the nearest toast, else `+N`, else back.
 */
export function ToastStack({
  children,
  more,
  onMore,
  moreCount = 0,
  max = 3,
  label = "Notifications",
  placement = "fixed",
  avoid,
  className,
  onKeyDown,
  onFocus,
  onBlur,
  ...props
}: ToastStackProps) {
  useInjectUiCss();
  const [expanded, setExpanded] = useState(false);
  const section = useRef<HTMLElement>(null);
  // Where focus was before Alt+T brought it here, for Escape to give it back.
  const before = useRef<HTMLElement | null>(null);
  // Set when a toast that left passed focus on, until another key goes down.
  const moved = useRef(false);
  const kept = useKeptFocus(section, before, moved);
  useEffect(() => {
    const onHotkey = (event: globalThis.KeyboardEvent) => {
      // The key that hid a toast may still be down: its repeats must not act on what took focus.
      if (moved.current && event.repeat) {
        event.preventDefault();
        event.stopPropagation();
        return;
      }
      moved.current = false;
      if (isTypingTarget(event.target) || !isNoticeHotkey(event, "toasts")) return;
      const first = section.current?.querySelector<HTMLElement>(TOAST_FOCUS);
      if (first === null || first === undefined || section.current?.style.getPropertyValue("--sui-toast-room") === "0px") return;
      event.preventDefault();
      const active = document.activeElement;
      if (!section.current!.contains(active)) before.current = active instanceof HTMLElement ? active : null;
      first.focus();
    };
    document.addEventListener("keydown", onHotkey, true);
    return () => document.removeEventListener("keydown", onHotkey, true);
  }, []);
  const toasts = Children.toArray(children);
  const entries = onMore === undefined ? Children.toArray(more) : [];
  const extra = onMore === undefined ? entries.length : moreCount;
  useToastClearance(section, placement === "anchored" ? avoid : undefined, toasts.length + extra > 0);
  const folded = Math.max(0, toasts.length - max) + extra;
  useEffect(() => {
    if (folded === 0) setExpanded(false);
  }, [folded]);
  if (toasts.length === 0 && extra === 0) return null;
  const open = onMore === undefined && expanded && folded > 0;

  const keys = (event: KeyboardEvent<HTMLElement>) => {
    kept.hold(event.target as Element);
    onKeyDown?.(event);
    if (event.defaultPrevented || isTypingTarget(event.target)) return;
    const action = noticeKeyAction(event);
    if (action === "close") {
      event.preventDefault();
      const back = before.current;
      before.current = null;
      if (back !== null && back.isConnected) back.focus();
      else (event.target as HTMLElement).blur();
      return;
    }
    if (action !== undefined && moveFocus(event.currentTarget, TOAST_FOCUS, action, event.target as Element, '[data-slot="toast"]')) {
      event.preventDefault();
    }
  };

  return (
    <section
      ref={section}
      data-slot="toast-stack"
      data-placement={placement}
      data-clearance={placement === "anchored" && avoid !== undefined ? "" : undefined}
      aria-label={label}
      aria-live="polite"
      aria-keyshortcuts={NOTICE_KEYS.toasts}
      className={cn("sui-toast-stack", className)}
      onKeyDown={keys}
      onFocus={(event) => {
        kept.onFocus(event);
        onFocus?.(event);
      }}
      onBlur={(event) => {
        kept.onBlur(event);
        onBlur?.(event);
      }}
      {...props}
    >
      {open ? toasts : toasts.slice(0, max)}
      {open ? entries : null}
      {folded === 0 ? null : onMore === undefined ? (
        <Button
          variant="ghost"
          size="sm"
          className="sui-toast-more"
          aria-expanded={expanded}
          onClick={() => setExpanded(!expanded)}
        >
          {expanded ? "Less" : `+${folded}`}
        </Button>
      ) : (
        <Button
          variant="ghost"
          size="sm"
          className="sui-toast-more"
          aria-haspopup="dialog"
          aria-keyshortcuts={NOTICE_KEYS.notifications}
          data-notifications-trigger=""
          onClick={onMore}
        >
          {`+${folded}`}
        </Button>
      )}
    </section>
  );
}

export type ToastProps = Omit<ComponentProps<"div">, "children" | "title"> & {
  /** The state the toast is about: its glyph, word and tone. */
  tone: NoticeState;
  /** Shown in bold in place of the state's word, such as a branch name. */
  word?: ReactNode;
  /** What it is about, in a few words, after the word. */
  detail?: ReactNode;
  /** Its one action. */
  action?: { readonly label: string; readonly onAction: () => void } | undefined;
  /** Hide: the toast goes, and what it is about stays where it lives. H. */
  onHide?: () => void;
  /** The × button's accessible name. Default `Hide`. */
  hideLabel?: string;
  /** Not yet read: a dot before the glyph, and `Unread` for screen readers. */
  unread?: boolean;
  /**
   * Fades in only after 300 ms (0009's rule), so a toast gone within that never flashes. The wait holds under reduced
   * motion too (`--motion-hold`).
   */
  delayed?: boolean;
  /** Opens what the toast is about: its words become a button. Clicking it, Enter or O. */
  onOpen?: () => void;
  /** E: shows more of it, such as the notifications panel at its entry. */
  onExpand?: () => void;
  /** A: answers its question. */
  onAnswer?: () => void;
  /** R: marks it read. */
  onRead?: () => void;
};

/**
 * One toast: the state's glyph and word, a detail on one line, at most one
 * action, and optional Hide. Tone follows the state: gold for needs you, ember for
 * failed, brand for working, muted for an update. With `onOpen` its words are
 * a button that opens what it is about. A focused toast takes `NOTICE_KEYS`:
 * O opens, E expands, A answers, H hides and R marks it read.
 */
export function Toast({
  tone,
  word,
  detail,
  action,
  onHide,
  hideLabel = "Hide",
  unread = false,
  delayed = false,
  onOpen,
  onExpand,
  onAnswer,
  onRead,
  className,
  onKeyDown,
  ...props
}: ToastProps) {
  useInjectUiCss();
  const keys = (event: KeyboardEvent<HTMLDivElement>) => {
    onKeyDown?.(event);
    if (event.defaultPrevented || isTypingTarget(event.target)) return;
    const act = noticeKeyAction(event);
    const run = act === "open"
      ? onOpen
      : act === "expand"
      ? onExpand
      : act === "answer"
      ? onAnswer
      : act === "hide"
      ? onHide
      : act === "read"
      ? onRead
      : undefined;
    if (run === undefined) return;
    event.preventDefault();
    run();
  };
  const shortcuts = [
    onOpen === undefined ? null : NOTICE_KEYS.open,
    onExpand === undefined ? null : NOTICE_KEYS.expand,
    onAnswer === undefined ? null : NOTICE_KEYS.answer,
    onHide === undefined ? null : NOTICE_KEYS.hide,
    onRead === undefined ? null : NOTICE_KEYS.read,
  ].filter((key) => key !== null).join(" ");
  const face = (
    <>
      {unread ? (
        <span className="sui-toast-unread">
          <span className="sui-sr-only">Unread</span>
        </span>
      ) : null}
      <span aria-hidden className="sui-toast-glyph">
        {NOTICE_GLYPHS[tone]}
      </span>
      <span className="sui-toast-text">
        <b>{word === undefined ? NOTICE_WORDS[tone] : word}</b>
        {detail === undefined ? null : <> · {detail}</>}
      </span>
    </>
  );
  const focusOn = onOpen !== undefined ? "open" : action !== undefined ? "action" : "hide";
  return (
    <div
      data-slot="toast"
      data-tone={tone}
      data-unread={unread ? "" : undefined}
      data-delayed={delayed ? "" : undefined}
      className={cn("sui-toast", className)}
      onKeyDown={keys}
      {...props}
    >
      {onOpen === undefined ? face : (
        <button
          type="button"
          data-slot="toast-open"
          data-toast-focus=""
          className="sui-toast-open"
          aria-keyshortcuts={shortcuts}
          onClick={onOpen}
        >
          {face}
        </button>
      )}
      {action === undefined ? null : (
        <Button
          size="sm"
          data-toast-focus={focusOn === "action" ? "" : undefined}
          aria-keyshortcuts={onAnswer === undefined ? undefined : NOTICE_KEYS.answer}
          onClick={action.onAction}
        >
          {action.label}
        </Button>
      )}
      {onHide === undefined ? null : <Button
        variant="ghost"
        size="icon"
        className="sui-toast-hide"
        aria-label={hideLabel}
        aria-keyshortcuts={NOTICE_KEYS.hide}
        data-toast-focus={focusOn === "hide" ? "" : undefined}
        onClick={onHide}
      >
        ×
      </Button>}
    </div>
  );
}
