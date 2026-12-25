/** One plausible bug each, and the test that has to notice it. `register.mjs` plants them in memory. */
export const faults = {
  "keeps-half-a-line-after-a-cut": {
    file: "/src/resumable.ts",
    find: "          records.cut()\n",
    replace: "",
    caughtBy: "a caller cut over and over"
  },
  "resumes-from-bytes-received": {
    file: "/src/resumable.ts",
    find: "          const out: Array<Uint8Array> = []\n",
    replace: "          const out: Array<Uint8Array> = []\n          offset += chunk.length - lineEnd(chunk)\n",
    caughtBy: "a caller cut over and over"
  },
  "rejoins-one-frame-late": {
    file: "/src/taped.ts",
    find: "String(place.sequence)",
    replace: "String(place.sequence + 1)",
    caughtBy: "a provider connection cut at every byte"
  },
  "splices-two-answers": {
    file: "/src/CallHost.ts",
    find: "if (next.equals(line) ||",
    replace: "if (next.length > 0 ||",
    caughtBy: "a host that died anywhere"
  },
  "never-tells-the-host-to-stop": {
    file: "/src/resumable.ts",
    find: "bare(\"DELETE\")",
    replace: "Effect.void",
    caughtBy: "stopping the stream stops the provider"
  },
  "forgets-who-is-asking": {
    file: "/src/CallHost.ts",
    find: "sha256(options.principal(request), \"\\n\", requestId)",
    replace: "sha256(requestId)",
    caughtBy: "a caller reaches only its own calls"
  },
  "mistakes-a-quiet-link-for-a-live-model": {
    file: "/src/resumable.ts",
    find: "silenceMs: options.silenceMs ?? 5_000",
    replace: "silenceMs: undefined",
    caughtBy: "a dead link is noticed in seconds"
  }
}
