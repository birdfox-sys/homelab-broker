# homelab-broker

One MCP server for a small lab, so an agent stops thinking in three different
ways depending on which box it is poking.

A lab is a handful of mismatched machines: a Linux laptop, a Windows desktop,
a phone running a chroot, a Pi that is always on. Each has its own shell, its
own quoting rules, and its own idea of where things live. An agent working
across them has to remember all of that, and gets it wrong in a different way
each time.

This is the thing that remembers. It runs on one machine — the door, the one
that holds the keys — speaks MCP over stdio, and everything else reaches it
over SSH. Linux hosts get a login shell, Windows hosts get PowerShell, and the
caller just says which machine.

```
$ homelab call homelab_status '{}'
{ "hosts": { "pi": { "ok": true, "output": "pi" },
             "desk": { "ok": true, "output": "DESK" }, ... } }
```

## tools

| tool | what it does |
|---|---|
| `homelab_hosts` | the machines this broker can reach, with their notes |
| `homelab_status` | one cheap command per host, in parallel, and what answered |
| `homelab_exec` | run a command on a machine. Full access, by design |
| `homelab_message` | start a fresh isolated agent session, or continue one, and return its reply |
| `homelab_sessions` | recent sessions on a machine, broker-created ones hidden by default |
| `homelab_session` | read one session's latest replies |
| `homelab_swarm` | read a machine's swarm board: a compact roster, not transcripts |
| `homelab_swarm_send` | deliver a peer message into a session, as the swarm plugin would |
| `homelab_pair` | mint a one-time pairing link for the door's OpenCode server |

`homelab_message` defaults to a **fresh, archived** session rather than typing
into a long-lived one. An agent answering a question should not leave a
scar on somebody's conversation, and context should not grow forever in a chat
that is really a queue.

## install

```sh
npm install                       # @modelcontextprotocol/sdk and zod
mkdir -p ~/.config/homelab-broker
cp examples/broker.json ~/.config/homelab-broker/broker.json   # then edit
node cli.mjs tools                # sanity check
```

If you want `homelab` on your PATH, symlink it rather than copying it, so Node
still finds `node_modules` next to the server:

```sh
ln -s "$PWD/cli.mjs" ~/.local/bin/homelab
```

Then point the client at it. OpenCode, on a machine that is not the door, over
SSH stdio:

```json
{
  "mcp": {
    "servers": {
      "homelab": {
        "type": "local",
        "command": [
          "ssh", "-o", "BatchMode=yes", "-i", "~/.ssh/lab-broker",
          "you@door", "/home/you/homelab-broker/index.mjs"
        ]
      }
    }
  }
}
```

On the door itself, `command` is just `["node", "/path/to/index.mjs"]`.

## config

One JSON file: `$HOMELAB_CONFIG`, or `~/.config/homelab-broker/broker.json`.
`examples/broker.json` is a complete one.

```json
{
  "defaults": { "machine": "pi", "swarm_machine": "desk", "from_machine": "pi" },
  "agent": "build",
  "model": "provider/model-id",
  "hosts": {
    "pi":   { "kind": "local", "note": "the door" },
    "desk": { "kind": "windows", "note": "main desktop" },
    "box":  { "kind": "linux", "ssh": "box.lan", "note": "arch laptop" }
  },
  "opencode": {
    "pi":   { "kind": "local" },
    "desk": { "kind": "windows", "host": "desk" }
  }
}
```

- `hosts` is what `homelab_exec` knows. `kind` is `local`, `linux` or
  `windows`; `local` is the machine the broker runs on and is the only one
  that skips SSH. `ssh` is what ssh is actually given, and defaults to the key,
  so an alias from `~/.ssh/config` works and no address has to live in here.
- `opencode` is what the session tools know. A target may point at a different
  host entry with `host`, which is how a machine whose ssh alias differs from
  its role name gets addressed.
- `defaults` is where the default machines come from, so no name is baked into
  the code.
- `agent` and `model` are defaults for a new session. Leave `model` out to let
  the target decide.
- Environment overrides: `HOMELAB_CONFIG`, `HOMELAB_STATE_DIR`,
  `HOMELAB_AGENT`, `HOMELAB_REMOTE_AGENT`, `HOMELAB_MODEL`, `OPENCODE_BIN`.

## the security model

This server runs commands. It is not a sandbox and it does not pretend to be
one.

- **stdio only.** It never binds a port. There is no HTTP surface to leave open.
- **SSH is the authentication.** Whoever can run the command can use the
  broker, with the keys of the account it runs as.
- **One door.** Keys to the lab live on one machine, so "what can touch what"
  is answerable by looking at one place.
- **Everything is audited.** Each write appends one JSON line to
  `$HOMELAB_STATE_DIR/audit.log` (0600, rotates at 256 KiB): tool, host,
  command, exit code, duration. Never output. The log records what was asked,
  not what came back.
- **Sessions are hidden by default.** Sessions the broker creates are prefixed
  and left out of `homelab_sessions` unless you ask for them.

## what it does not do

No scheduling, no retries, no policy, no approval flow. It is a pipe with a
memory of what went through it. If you want a guard rail, put it in the tool
that calls the broker, where you can see it.

## tests

```sh
npm test
```

Starts the real server over stdio against a throwaway config: one local host
and one that cannot resolve, so nothing touches a real machine. Covers the tool
list, config-driven hosts, a host that is down, local exec without SSH, a
non-zero exit, an unknown host, and that the audit log carries the command but
not its output.

## notes from building it

- **PowerShell will eat your quotes.** PowerShell 5.1 does not escape embedded
  quotes when it hands arguments to a native program, so JSON passed via
  `--data` arrives mangled. The body is written from base64 into Python on the
  remote side, and Python quotes the argument. That is not paranoia; it is the
  only path that survived testing.
- **A login shell is not the same shell.** Local commands run through the
  user's shell; remote ones do not. `-l` is deliberate here so `opencode` is on
  PATH.
- **Session ids are opaque.** Every path segment containing one is
  percent-encoded before it goes near a shell.

Licence: MIT.
