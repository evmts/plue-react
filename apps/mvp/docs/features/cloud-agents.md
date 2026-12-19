# Personal cloud sessions

The standalone Agents page signs in through the same GitHub session as the
terminal. Each saved profile belongs to one account in the current browser.
Profiles contain a display name, instructions and response style. Nothing
in the profile selects credentials, tools, a repository or a shared seat.

The library catalog's agent loop runs as a durable `personal/Session` flow.
Only a person in a cookie session can start it. The Worker resolves the
personal model, derives the run identifier from the session owner and an
opaque request id, and registers one `AgentAction` with three frames, a
90-second timeout and no host tools. The server seat uses the existing
personal usage ledger. Loss of the execution owner is a refusal even if
hosted inference is on. A read checks the session again and releases only the
bounded, redacted final answer. Inputs and outputs are durable records.
Treat them as data sent to the provider. Never paste credentials.

From Describe a flow, choose a saved agent. A separate same-account window
lets you review the request and choose or configure a profile. No task starts
until you press Plan workflow. Only Send draft to Flows returns an answer.
The editor validates the plan as blocks before replacing the canvas, with
undo. The editor's connected MCP session can read or edit that canvas.
Headless MCP clients cannot initiate paid sessions.

Roll out the execution host, ChatApi and ShApi before publishing the two
frontends. Verify that an anonymous request is refused, an account without
a compatible active connection sees the setup guide, and a funded test
account can explicitly request a task before announcing availability.
