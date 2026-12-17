# pi-sandbox

Pi launcher for this Linux machine. It uses Bubblewrap and a built-in proxy to run Pi with limited access to the file system and network.

## Installation and usage

To build, you need Bun and the development dependencies:

```sh
bun install --frozen-lockfile
bun run test
bun run install:local
```

The last command builds and installs `~/.local/bin/pi-sandbox`. At runtime, `pi`, `bwrap`, `socat`, `setpriv`, and `env` must be in `PATH`. Bubblewrap must be able to create an unprivileged network namespace on this machine.

From a project, run:

```sh
pi-sandbox [Pi arguments]
```

Arguments are passed to Pi. For example, `pi-sandbox --version` shows the Pi version inside the sandbox.

When a terminal supplies an OSC 7577 resume token, the launcher loads an internal Pi extension. It reports a `pi-sandbox` command for the active session, so resuming creates a new sandbox and system prompt. The terminal must be able to find `pi-sandbox` in its `PATH`. Pi determines which options to retain; for example, Pi 1.10.0 does not retain `--offline`. Current project policies apply on resume.

The extension uses Pi's internal terminal implementation and may need updating for future Pi versions. The launcher gives Pi a temporary token, so a missing or failing extension cannot register Pi's original, unsandboxed resume command with the terminal. The real token is passed to the extension during startup; as with Pi extensions in general, load only trusted extensions. Outside the sandbox, this extension does nothing.

## Files and policy

- `.sandbox` contains additional writable paths, one per line. It accepts absolute paths, paths relative to the project, and paths starting with `~/`. Empty lines and lines starting with `#` are ignored. Paths must exist.
- `.connect` contains the project's network policy. The built-in proxy combines it with `${XDG_CONFIG_HOME:-~/.config}/pi-sandbox/connect` and the destinations in `~/.pi/agent/mcp.json`.
- Network policies and MCP configuration are copied at startup. Later changes require restarting the sandbox. Existing `.sandbox` and `.connect` files are mounted read-only.
- The project, `~/.pi`, `~/.cache`, `~/.npm`, `~/.local/share/kvstore`, and `~/.local/share/session-rag` are mounted read-write. The rest of `/` is initially mounted read-only, and `/tmp` is temporary. Paths in `.sandbox` can change these restrictions.
- Each session's logs are stored in `${XDG_STATE_HOME:-~/.local/state}/pi-sandbox/session.*/`, in the files `proxy.log` and `socat.log`.

Inside the sandbox, `PI_SANDBOX_PROJECT_DIR`, `PI_SANDBOX_ADDITIONAL_WRITABLE_PATHS`, `PI_SANDBOX_NETWORK_RULES_FILE`, `PI_SANDBOX_GLOBAL_NETWORK_RULES_FILE`, and `PI_SANDBOX_MCP_CONFIG_FILE` are exposed. The last variable points to a copy that may contain secrets.

Network rules use `host:port` for public addresses or `private host:port` to also allow private addresses. The `private` rules accept IP literals, with IPv6 addresses in brackets. MCP HTTP(S) destinations also allow private addresses. Each rule authorizes the entire host and port, not just a URL path. A DNS change can alter which service a private hostname reaches.

For Playwright CLI and `pi-browser-actions`, the sandbox sets `PLAYWRIGHT_MCP_PROXY_SERVER` to its local proxy and `PLAYWRIGHT_MCP_SANDBOX=false`. Chromium runs without its own sandbox and shares the Bubblewrap sandbox with Pi, including its writable mounts. The sandbox also sets `CHROME_CONFIG_HOME` to a private directory under its temporary `/tmp`; this affects Chromium processes launched inside the sandbox and does not change `XDG_CONFIG_HOME`. Existing browser sessions and explicit browser proxy or bypass settings can use different network routes.

The proxy resolves names on the host and connects to the selected address. It supports HTTP and CONNECT tunnels; it does not verify the name inside encrypted traffic or restrict the protocol carried through the tunnel. Its socket is a capability accessible to other processes owned by the same user. The runtime directory must be private and owned by the user. If the process is killed by `SIGKILL` or fails unexpectedly, a stale socket directory may remain in `${XDG_RUNTIME_DIR:-/run/user/<uid>}`.

**Trust only projects whose configuration you have reviewed.** A path in `.sandbox` grants write access without confirmation and can include files outside the project. Network isolation is not absolute: IPC sockets and host services accessible through the mounts can provide other access paths.

## Development and testing

`bun run check` checks types. `bun run test` checks types, builds the executable, and runs unit and integration tests. The integration tests use real Bubblewrap, the built-in proxy, `socat`, `curl`, Python 3, and a virtual terminal; they do not require Pi credentials. They cover mounts, network rules, snapshots, exit codes, signals, and proxy cleanup. The resume integration test also uses Pi when it is available in `PATH`.
