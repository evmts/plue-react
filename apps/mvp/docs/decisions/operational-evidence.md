# Keep operational questions separate from authority

The existing release workspace owns a portable read-only evidence reader.
Each host supplies its own sources, thresholds, clock, storage and permission
checks. Select the sources before constructing the reader. Share the same
reader only across callers with identical access and evidence policies.

The [library catalog](../../../../docs/libraries.md) provides an MCP client
in `@smthrs/mcp` and telemetry exporters in `@smthrs/observability`.
The standalone CLI demonstrates the server side over local standard input.
It needs no account, new workspace package or private deployment. An existing
server can register the same descriptor and handler without the CLI.

Recorded evidence retains its producer time. Source failures and conflicting
identities prevent verification. Approved release, new subscription and other
mutating operations remain outside the tool.
