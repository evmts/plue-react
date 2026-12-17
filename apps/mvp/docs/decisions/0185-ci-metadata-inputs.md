# Let a step opt out of reuse when it depends on file metadata

A blog can sort posts by file modification time. A fresh checkout may reorder
them even though the Markdown is identical. A file permission or hard-link
count can also change with the contents intact.

Follow Git for file metadata. Compare whether a regular file is executable. Even a program that just copies
bytes can request all the file attributes. Treating every such call as a
dependency on timestamps and inode numbers would invalidate many results in
fresh checkouts.

Document the limitation during CI setup. Let the project mark an individual
step to run fresh whenever the result depends on metadata that Smithers
does not compare. Preserve reuse for independent checks.
