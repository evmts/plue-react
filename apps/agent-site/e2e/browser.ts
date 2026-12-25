/** Chromium switches that leave it this machine's loopback address and nothing else: no proxy, and no other name resolves. */
export const NO_NETWORK = ["--no-proxy-server", "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1"]
