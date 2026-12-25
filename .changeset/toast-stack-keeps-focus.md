---
"@smthrs/ui": patch
---

`ToastStack` keeps the keyboard's place: when the focused toast is hidden, expires, folds behind `+N` or is replaced, focus goes to the toast with the same `data-subject`, else the nearest, else `+N`, else back where Alt+T came from.
