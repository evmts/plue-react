# Stream an original file

Use `client.streamFile(repo, { path, ref, namespace? })` for downloads. It returns
`{ stream, blobSha }`, using the same repository-scoped `git:read` token as
`readFile`. Both require HTTP 200 without a `Content-Range` header. A partial
response fails with `invalid_response` before the stream opens.
The Effect stream consumes chunks on demand, counts consumed bytes,
and reports body failures as `CodeStorageError` with code `transport`.

The consumer owns the download budget. Stopping the stream cancels the response body.
Use `readFile` for a bounded, buffered preview.

Consume the stream once. The request counter records acquisition. The
`CodeStorage.fileTransfers` counter records `ok` on completion, `transport` on body
failure, `invalid_response` on an uncompressed length mismatch at EOF or
`cancelled` on early stop. Transferred bytes and outcomes go to
the registry that opened the stream.
