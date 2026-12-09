/**
 * homelab MCP broker.
 *
 * A small MCP server that turns a shelf of mismatched machines into one set of
 * tools: list hosts, run a command, start and read agent sessions, read a
 * swarm board, and hand a message between two agents.
 *
 * It runs on one machine in the lab — the "door", the one that holds the keys
 * — and is normally started by OpenCode elsewhere over SSH stdio:
 *
 *   ssh -i ~/.ssh/lab-broker you@door /path/to/homelab-broker/index.mjs
 *
 * It has full access by design: the owner is the only caller. Keep it on
 * stdio, keep it off the network, and let SSH do the authentication.
 *
 * Which machines exist is not in this file. It is in the config; see
 * examples/broker.json and config.mjs.
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import * as z from "zod/v4";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { appendFileSync, existsSync, mkdirSync, renameSync, rmSync, statSync } from "node:fs";
import { homedir } from "node:os";
import {
    AUDIT_LOG,
    BROKER_SESSION_PREFIX,
    DEFAULTS,
    HOSTS,
    MACHINES,
    MESSAGE_AGENT,
    MESSAGE_MODEL,
    OPENCODE_BIN,
    REMOTE_AGENT,
    STATE_DIR,
    STATUS_COMMANDS,
    hostKind,
    sshTarget,
    targetHost,
    targetKind,
} from "./config.mjs";

const execFileAsync = promisify(execFile);

const AUDIT_MAX_BYTES = 256 * 1024;
const OUTPUT_MAX_BYTES = 64 * 1024;
const DEFAULT_TIMEOUT_MS = 60_000;
const MAX_TIMEOUT_MS = 300_000;

/**
 * Quote one POSIX shell word.
 *
 * @param {string} value Raw text.
 * @returns {string} Single-quoted word.
 */
function shQuote(value) {

    return `'${String(value).replace(/'/g, "'\\''")}'`;
}

mkdirSync(STATE_DIR, { recursive: true, mode: 0o700 });

/**
 * Cut a string to a byte budget without splitting a surrogate pair badly.
 *
 * @param {string} value Input text.
 * @param {number} max Maximum characters.
 * @returns {string} Clipped text.
 */
function clip(value, max = OUTPUT_MAX_BYTES) {

    if (typeof value !== "string") {

        return "";
    }

    if (value.length <= max) {

        return value;
    }

    return `${value.slice(0, max)}\n...[truncated ${value.length - max} chars]`;
}

/**
 * Rotate the audit log once it grows past the cap.
 *
 * @returns {void}
 */
function rotateAudit() {

    if (!existsSync(AUDIT_LOG)) {

        return;
    }

    if (statSync(AUDIT_LOG).size <= AUDIT_MAX_BYTES) {

        return;
    }

    rmSync(`${AUDIT_LOG}.1`, { force: true });
    renameSync(AUDIT_LOG, `${AUDIT_LOG}.1`);
}

/**
 * Append one audit line. Never include command output, only metadata.
 *
 * @param {Record<string, unknown>} entry Audit fields.
 * @returns {void}
 */
function audit(entry) {

    rotateAudit();

    const line = JSON.stringify({ at: new Date().toISOString(), ...entry });

    appendFileSync(AUDIT_LOG, `${line}\n`, { mode: 0o600 });
}

/**
 * Run a command locally or over SSH.
 *
 * @param {string} host Host name from the config. The local host runs without ssh.
 * @param {string} command Command text.
 * @param {{ timeoutMs?: number, maxBuffer?: number }} options Limits.
 * @returns {Promise<{ code: number, stdout: string, stderr: string, durationMs: number }>} Result.
 */
async function run(host, command, options = {}) {

    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const maxBuffer = options.maxBuffer ?? OUTPUT_MAX_BYTES * 4;
    const started = Date.now();

    try {

        let result;

        if (hostKind(host) === "local") {

            result = await execFileAsync("bash", ["-lc", command], { timeout: timeoutMs, maxBuffer, windowsHide: true });
        }
        else {

            result = await execFileAsync("ssh", [
                "-n",
                "-o", "BatchMode=yes",
                "-o", "ConnectTimeout=10",
                "-o", "StrictHostKeyChecking=accept-new",
                sshTarget(host),
                command,
            ], { timeout: timeoutMs, maxBuffer, windowsHide: true });
        }

        return {
            code: 0,
            stdout: result.stdout ?? "",
            stderr: result.stderr ?? "",
            durationMs: Date.now() - started,
        };
    }
    catch (error) {

        return {
            code: typeof error.code === "number" ? error.code : 1,
            stdout: error.stdout ?? "",
            stderr: error.stderr ?? String(error),
            durationMs: Date.now() - started,
        };
    }
}

/**
 * Remove ANSI colour codes and carriage returns.
 *
 * @param {string} value Text.
 * @returns {string} Clean text.
 */
function stripAnsi(value) {

    return value.replace(/\u001b\[[0-9;]*m/g, "").replace(/\r/g, "");
}

/**
 * Call an OpenCode API path on any target machine.
 *
 * @param {string} machine Target name from OPENCODE_TARGETS.
 * @param {string} path API path.
 * @param {{ timeoutMs?: number, maxBuffer?: number }} options Limits.
 * @returns {Promise<any>} Parsed result.
 */
async function opencodeJson(machine, path, options = {}) {

    const timeoutMs = options.timeoutMs ?? 20_000;
    const maxBuffer = options.maxBuffer ?? 4 * 1024 * 1024;
    const kind = targetKind(machine);
    let result;

    if (kind === "local") {

        try {

            const output = await execFileAsync(OPENCODE_BIN, ["api", "get", path], {
                timeout: timeoutMs,
                maxBuffer,
                windowsHide: true,
                cwd: homedir(),
            });

            result = { code: 0, stdout: output.stdout, stderr: output.stderr };
        }
        catch (error) {

            result = {
                code: typeof error.code === "number" ? error.code : 1,
                stdout: error.stdout ?? "",
                stderr: error.stderr ?? String(error),
            };
        }
    }
    else {

        const command = kind === "windows"
            ? `opencode api get ${path}`
            : `opencode api get ${shQuote(path)}`;

        result = await run(machine, command, { timeoutMs, maxBuffer });
    }

    if (result.code !== 0) {

        throw new Error(`opencode api ${path} failed on ${machine}: ${clip(result.stderr, 500)}`);
    }

    return JSON.parse(result.stdout);
}

/**
 * Build a Python helper that posts one API body on a Windows host.
 *
 * PowerShell 5.1 does not escape embedded quotes when it hands arguments to a
 * native program, so JSON sent through `--data` arrives mangled. Writing the
 * body from base64 into Python and letting Python quote the argument is the
 * reliable path.
 *
 * @param {string} path API path.
 * @param {Record<string, unknown>} body JSON body.
 * @param {string|undefined} directory Working directory, so the CLI picks the right location.
 * @param {string[]} params Extra parameters in key=value form.
 * @returns {string} Python source.
 */
function remotePostScript(path, body, directory, params) {

    const body64 = Buffer.from(JSON.stringify(body), "utf8").toString("base64");
    const dir64 = Buffer.from(directory ?? "", "utf8").toString("base64");
    const flags = params.map((param) => `, "--param", ${JSON.stringify(param)}`).join("");

    return [
        "import base64, json, subprocess, sys",
        "",
        `body = json.loads(base64.b64decode("${body64}").decode("utf-8"))`,
        `directory = base64.b64decode("${dir64}").decode("utf-8") or None`,
        "",
        `args = ["opencode", "api", "post", ${JSON.stringify(path)}, "--data", json.dumps(body)${flags}]`,
        "completed = subprocess.run(args, capture_output=True, text=True, cwd=directory, shell=True)",
        "sys.stdout.write(completed.stdout)",
        "sys.stderr.write(completed.stderr)",
        "sys.exit(completed.returncode)",
        "",
    ].join("\n");
}

/**
 * POST to an OpenCode API path on any target machine.
 *
 * @param {string} machine Target name from OPENCODE_TARGETS.
 * @param {string} path API path.
 * @param {Record<string, unknown>|null} body JSON body, or null for none.
 * @param {{ directory?: string, params?: string[], timeoutMs?: number, maxBuffer?: number }} options Limits.
 * @returns {Promise<any>} Parsed result.
 */
async function opencodePost(machine, path, body, options = {}) {

    const timeoutMs = options.timeoutMs ?? 30_000;
    const maxBuffer = options.maxBuffer ?? 4 * 1024 * 1024;
    const params = options.params ?? [];
    const kind = targetKind(machine);
    let result;

    if (kind === "windows") {

        if (body) {

            const script = remotePostScript(path, body, options.directory, params);
            const script64 = Buffer.from(script, "utf8").toString("base64");
            const command = [
                `$b=[Convert]::FromBase64String('${script64}')`,
                "$f=Join-Path $env:TEMP 'homelab_post.py'",
                "[IO.File]::WriteAllBytes($f,$b)",
                "$py=(Get-Command python -ErrorAction SilentlyContinue).Source",
                "if (-not $py) { $py=(Get-Command py -ErrorAction SilentlyContinue).Source }",
                "if (-not $py) { Write-Error 'python is required for remote prompt delivery'; exit 127 }",
                "& $py $f",
            ].join("; ");

            result = await run(machine, command, { timeoutMs, maxBuffer });
        }
        else {

            const steps = [];

            if (options.directory) {

                const dir64 = Buffer.from(options.directory, "utf8").toString("base64");
                steps.push(`$d=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${dir64}')); Set-Location -LiteralPath $d -ErrorAction Stop`);
            }

            steps.push(["opencode", "api", "post", path, ...params.flatMap((param) => ["--param", param])]
                .map((part) => (/^[A-Za-z0-9_./:=-]+$/.test(part) ? part : `'${part}'`))
                .join(" "));

            result = await run(machine, steps.join("; "), { timeoutMs, maxBuffer });
        }
    }
    else if (kind === "linux") {

        const parts = ["opencode", "api", "post", shQuote(path)];

        if (body) {

            // The body travels as base64 so no shell metacharacter in the JSON
            // can be reinterpreted by the remote login shell.
            const body64 = Buffer.from(JSON.stringify(body), "utf8").toString("base64");
            parts.push("--data", `"$(printf %s ${shQuote(body64)} | base64 -d)"`);
        }

        for (const param of params) {

            parts.push("--param", shQuote(param));
        }

        const prefix = options.directory ? `cd ${shQuote(options.directory)} && ` : "";
        result = await run(machine, `${prefix}${parts.join(" ")}`, { timeoutMs, maxBuffer });
    }
    else {

        try {

            const output = await execFileAsync(OPENCODE_BIN, [
                "api", "post", path,
                ...(body ? ["--data", JSON.stringify(body)] : []),
                ...params.flatMap((param) => ["--param", param]),
            ], {
                timeout: timeoutMs,
                maxBuffer,
                windowsHide: true,
                cwd: options.directory ?? homedir(),
            });

            result = { code: 0, stdout: output.stdout, stderr: output.stderr };
        }
        catch (error) {

            result = {
                code: typeof error.code === "number" ? error.code : 1,
                stdout: error.stdout ?? "",
                stderr: error.stderr ?? String(error),
            };
        }
    }

    if (result.code !== 0) {

        throw new Error(`opencode api post ${path} failed on ${machine}: ${clip(result.stderr || result.stdout, 500)}`);
    }

    return JSON.parse(result.stdout);
}

/**
 * Describe a session's model as provider/model.
 *
 * @param {{ id?: string, providerID?: string }|undefined} model Model record.
 * @returns {string|undefined} Model reference.
 */
function modelName(model) {

    return model?.id ? `${model.providerID ?? "unknown"}/${model.id}` : undefined;
}

/**
 * Read one session's metadata, or null when it cannot be resolved.
 *
 * @param {string} machine Target name from OPENCODE_TARGETS.
 * @param {string} sessionID Session id.
 * @returns {Promise<Record<string, any>|null>} Metadata.
 */
async function sessionMetadata(machine, sessionID) {

    try {

        const payload = await opencodeJson(machine, `/api/session/${encodeURIComponent(sessionID)}`);

        return payload?.data ?? null;
    }
    catch {

        return null;
    }
}

/**
 * Build the envelope the swarm plugin uses, so the receiver can tell a peer
 * message from its user.
 *
 * @param {{ sender: string, from?: string, fromMachine: string, text: string }} input Message parts.
 * @returns {string} Envelope text.
 */
function swarmEnvelope(input) {

    const lines = [
        `swarm message from ${input.sender}${input.from ? ` (${input.from})` : ""}`,
        "",
        input.text.trim(),
        "",
        "This is a peer agent, not your user.",
    ];

    if (input.from) {

        lines.push(`Reply with homelab_message, session ${input.from}, machine ${input.fromMachine}, if a reply is needed.`);
    }

    return lines.join("\n");
}

/**
 * List recent sessions on a machine.
 *
 * @param {string} machine Target name from OPENCODE_TARGETS.
 * @param {number} limit Maximum sessions.
 * @returns {Promise<Array<Record<string, unknown>>>} Sessions.
 */
async function listSessions(machine, limit, includeBroker = false) {

    const payload = await opencodeJson(machine, "/api/session");
    const sessions = Array.isArray(payload?.data) ? payload.data : [];

    return sessions
        .filter((session) => includeBroker || !isBrokerSession(session))
        .sort((left, right) => (right.time?.updated ?? 0) - (left.time?.updated ?? 0))
        .slice(0, limit)
        .map((session) => ({
            id: session.id,
            title: session.title,
            agent: session.agent,
            model: modelName(session.model),
            outcome: session.outcome,
            updated: session.time?.updated,
            tokens: session.tokens,
            directory: session.location?.directory,
        }));
}

/**
 * Read a session's metadata and latest assistant messages.
 *
 * @param {string} machine Target name from OPENCODE_TARGETS.
 * @param {string} sessionID Session id.
 * @param {number} limit Assistant messages.
 * @returns {Promise<Record<string, unknown>>} Session record.
 */
async function readSession(machine, sessionID, limit) {

    const encoded = encodeURIComponent(sessionID);
    const [metadata, messages] = await Promise.all([
        opencodeJson(machine, `/api/session/${encoded}`),
        opencodeJson(machine, `/api/session/${encoded}/message`),
    ]);
    const records = Array.isArray(messages?.data) ? messages.data : [];
    const assistant = records
        .filter((record) => record.type === "assistant")
        .map((record) => ({
            at: record.time?.created,
            text: (record.content ?? []).filter((part) => part.type === "text").map((part) => part.text).join("\n").trim(),
        }))
        .filter((record) => record.text)
        .slice(0, limit);

    return {
        id: metadata?.data?.id ?? sessionID,
        title: metadata?.data?.title,
        agent: metadata?.data?.agent,
        model: modelName(metadata?.data?.model),
        outcome: metadata?.data?.outcome,
        updated: metadata?.data?.time?.updated,
        tokens: metadata?.data?.tokens,
        directory: metadata?.data?.location?.directory,
        messages: assistant,
    };
}

/**
 * Parse newline-delimited JSON events from `opencode run --format json`.
 *
 * @param {string} output CLI output.
 * @returns {{ sessionID?: string, text: string }} Session id and assistant text.
 */
function parseJsonEvents(output) {

    const events = [];

    for (const line of stripAnsi(output || "").split("\n")) {

        const trimmed = line.trim();

        if (!trimmed.startsWith("{")) {

            continue;
        }

        try {

            events.push(JSON.parse(trimmed));
        }
        catch {

            // Ignore non-JSON lines from the CLI.
        }
    }

    const sessionID = events.find((event) => typeof event.sessionID === "string")?.sessionID;
    const text = events
        .filter((event) => event.type === "text" && event.part?.type === "text" && typeof event.part.text === "string")
        .map((event) => event.part.text)
        .join("");

    return { sessionID, text };
}

/**
 * Whether a session was created by the broker.
 *
 * @param {{ id?: string, title?: string }} session Session metadata.
 * @returns {boolean} True for broker sessions.
 */
function isBrokerSession(session) {

    return String(session.id ?? "").startsWith(BROKER_SESSION_PREFIX)
        || String(session.title ?? "").startsWith("Broker:");
}

/**
 * Build command-line arguments for a local OpenCode run.
 *
 * @param {{ session?: string, text: string, agent: string, model: string, title?: string, archived: boolean }} input Run input.
 * @returns {string[]} Arguments.
 */
function localRunArgs(input) {

    const args = ["run"];

    if (input.session) {

        args.push("--session", input.session);
    }

    args.push("--agent", input.agent, "--model", input.model, "--auto", "--format", "json");

    if (input.title) {

        args.push("--title", input.title);
    }

    if (input.archived) {

        args.push("--archived");
    }

    args.push(input.text);

    return args;
}

/**
 * Build a PowerShell command for a remote OpenCode run.
 * The message is base64-encoded so PowerShell quoting cannot corrupt it.
 *
 * @param {{ session?: string, text: string, agent: string, model: string, title?: string, archived: boolean }} input Run input.
 * @returns {string} PowerShell command.
 */
function remoteRunCommand(input) {

    const encoded = Buffer.from(input.text, "utf8").toString("base64");
    const quote = (value) => `'${String(value).replace(/'/g, "''")}'`;
    const parts = ["opencode", "run"];

    if (input.session) {

        parts.push("--session", quote(input.session));
    }

    parts.push("--agent", quote(input.agent), "--model", quote(input.model), "--auto", "--format", "json");

    if (input.title) {

        parts.push("--title", quote(input.title));
    }

    if (input.archived) {

        parts.push("--archived");
    }

    return `$text = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${encoded}')); ${parts.join(" ")} $text`;
}

/**
 * Build a POSIX shell command for a remote OpenCode run. The message travels
 * as base64 and is decoded into a variable, so quoting cannot corrupt it.
 *
 * @param {{ session?: string, text: string, agent: string, model: string, title?: string, archived: boolean }} input Run input.
 * @returns {string} Shell command.
 */
function posixRunCommand(input) {

    const encoded = Buffer.from(input.text, "utf8").toString("base64");
    const parts = ["opencode", "run"];

    if (input.session) {

        parts.push("--session", shQuote(input.session));
    }

    parts.push("--agent", shQuote(input.agent), "--model", shQuote(input.model), "--auto", "--format", "json");

    if (input.title) {

        parts.push("--title", shQuote(input.title));
    }

    if (input.archived) {

        parts.push("--archived");
    }

    parts.push('"$homelab_text"');

    return `homelab_text=$(printf %s ${shQuote(encoded)} | base64 -d); ${parts.join(" ")}`;
}

const server = new McpServer({
    name: "homelab",
    version: "1.0.0",
});

server.registerTool(
    "homelab_hosts",
    {
        title: "List homelab machines",
        description: "List the machines this broker can reach, with their addresses and SSH aliases.",
        inputSchema: {},
        annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async () => ({
        content: [{
            type: "text",
            text: JSON.stringify({ hosts: HOSTS }, null, 2),
        }],
    }),
);

server.registerTool(
    "homelab_status",
    {
        title: "Check homelab machine status",
        description: "Run a tiny reachability command on each machine and report what answered.",
        inputSchema: {},
        annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async () => {

        const entries = await Promise.all(Object.entries(STATUS_COMMANDS).map(async ([host, command]) => {

            const result = await run(host, command, { timeoutMs: 6000, maxBuffer: 32 * 1024 });

            return [host, {
                ok: result.code === 0,
                output: clip((result.stdout || result.stderr).trim(), 200),
                durationMs: result.durationMs,
            }];
        }));

        return {
            content: [{
                type: "text",
                text: JSON.stringify({ checkedAt: new Date().toISOString(), hosts: Object.fromEntries(entries) }, null, 2),
            }],
        };
    },
);

server.registerTool(
    "homelab_exec",
    {
        title: "Run a command on a homelab machine",
        description: "Run a shell command through SSH. Linux hosts use their login shell; Windows hosts use PowerShell. Full access.",
        inputSchema: {
            host: z.string().describe(`Host name from the config: ${Object.keys(HOSTS).join(", ")}`),
            command: z.string().min(1).describe("Command to run on that machine"),
            timeout_ms: z.number().int().min(1000).max(MAX_TIMEOUT_MS).optional().describe("Timeout in milliseconds (default 60000)"),
        },
        annotations: { readOnlyHint: false, openWorldHint: false },
    },
    async ({ host, command, timeout_ms }) => {

        if (!HOSTS[host]) {

            return {
                content: [{
                    type: "text",
                    text: `Unknown host "${host}". Known: ${Object.keys(HOSTS).join(", ")}`,
                }],
                isError: true,
            };
        }

        const result = await run(host, command, { timeoutMs: timeout_ms ?? DEFAULT_TIMEOUT_MS });

        audit({
            tool: "homelab_exec",
            host,
            command: clip(command, 500),
            code: result.code,
            durationMs: result.durationMs,
        });

        return {
            content: [{
                type: "text",
                text: JSON.stringify({
                    host,
                    command,
                    code: result.code,
                    duration_ms: result.durationMs,
                    stdout: clip(result.stdout),
                    stderr: clip(result.stderr),
                }, null, 2),
            }],
            isError: result.code !== 0,
        };
    },
);

server.registerTool(
    "homelab_message",
    {
        title: "Message an OpenCode agent",
        description: `Start a fresh isolated session by default, or continue an existing one. Targets any machine running OpenCode (${MACHINES.join(", ")}) and returns the reply plus the session id.`,
        inputSchema: {
            text: z.string().min(1).describe("Message to send"),
            session: z.string().optional().describe("Existing session id to continue; omit to create a new session"),
            machine: z.enum(MACHINES).optional().describe(`Where to run it (default ${DEFAULTS.machine})`),
            agent: z.string().optional().describe(`Agent id (default ${MESSAGE_AGENT} on the local host, ${REMOTE_AGENT} elsewhere)`),
            model: z.string().optional().describe(MESSAGE_MODEL ? `provider/model (default ${MESSAGE_MODEL})` : "provider/model; leave unset to use the target's default"),
            title: z.string().optional().describe("Title for a new session"),
            archived: z.boolean().optional().describe("Create a new session hidden from lists (default true)"),
            wait: z.boolean().optional().describe("Wait for the reply (default true); false returns the session id immediately"),
            timeout_ms: z.number().int().min(1000).max(MAX_TIMEOUT_MS).optional().describe("Timeout in milliseconds (default 180000)"),
        },
        annotations: { readOnlyHint: false, openWorldHint: false },
    },
    async ({ text, session, machine = DEFAULTS.machine, agent, model = MESSAGE_MODEL, title, archived = true, wait = true, timeout_ms }) => {

        const target = machine;
        const kind = targetKind(target);
        const isNew = !session;
        const effectiveAgent = agent || (kind === "local" ? MESSAGE_AGENT : REMOTE_AGENT);
        const baseTitle = title || `Broker: ${clip(text.replace(/\s+/g, " ").trim(), 60)}`;
        const sessionTitle = baseTitle.startsWith("Broker:") ? baseTitle : `Broker: ${baseTitle}`;
        const effectiveArchived = isNew && archived !== false;
        const input = {
            session: isNew ? undefined : session,
            text,
            agent: effectiveAgent,
            model,
            title: isNew ? sessionTitle : undefined,
            archived: effectiveArchived,
        };
        const started = Date.now();

        try {

            if (!wait) {

                if (isNew) {

                    return {
                        content: [{
                            type: "text",
                            text: "wait=false requires an existing session. Start one with wait=true, then continue it.",
                        }],
                        isError: true,
                    };
                }

                if (kind === "local") {

                    spawn(OPENCODE_BIN, localRunArgs(input), { detached: true, stdio: "ignore", cwd: homedir() }).unref();
                }
                else {

                    spawn("ssh", [
                        "-o", "BatchMode=yes",
                        "-o", "ConnectTimeout=10",
                        "-o", "StrictHostKeyChecking=accept-new",
                        target,
                        kind === "windows" ? remoteRunCommand(input) : posixRunCommand(input),
                    ], { detached: true, stdio: "ignore" }).unref();
                }

                audit({
                    tool: "homelab_message",
                    machine: target,
                    session,
                    text: clip(text, 500),
                    code: 0,
                    durationMs: Date.now() - started,
                    async: true,
                });

                return {
                    content: [{
                        type: "text",
                        text: JSON.stringify({
                            sessionID: session,
                            machine: target,
                            agent: effectiveAgent,
                            model,
                            archived: false,
                            status: "started",
                        }, null, 2),
                    }],
                };
            }

            let stdout = "";
            let stderr = "";

            if (kind === "local") {

                const result = await execFileAsync(OPENCODE_BIN, localRunArgs(input), {
                    timeout: timeout_ms ?? 180_000,
                    maxBuffer: 4 * 1024 * 1024,
                    windowsHide: true,
                    cwd: homedir(),
                });

                stdout = result.stdout;
                stderr = result.stderr;
            }
            else {

                const result = await run(target, kind === "windows" ? remoteRunCommand(input) : posixRunCommand(input), {
                    timeoutMs: timeout_ms ?? 180_000,
                    maxBuffer: 4 * 1024 * 1024,
                });

                if (result.code !== 0) {

                    throw new Error(result.stderr || `remote exit ${result.code}`);
                }

                stdout = result.stdout;
                stderr = result.stderr;
            }

            const parsed = parseJsonEvents(stdout || stderr);
            const resultSessionID = parsed.sessionID || session;

            if (!resultSessionID) {

                throw new Error("OpenCode did not return a session id.");
            }

            let reply = parsed.text.trim();

            if (!reply) {

                try {

                    const record = await readSession(target, resultSessionID, 1);

                    if (record.messages.length > 0) {

                        reply = record.messages[0].text;
                    }
                }
                catch {

                    // Keep the parsed text if the session read fails.
                }
            }

            audit({
                tool: "homelab_message",
                machine: target,
                session: resultSessionID,
                text: clip(text, 500),
                code: 0,
                durationMs: Date.now() - started,
            });

            return {
                content: [{
                    type: "text",
                    text: JSON.stringify({
                        sessionID: resultSessionID,
                        machine: target,
                        agent: effectiveAgent,
                        model,
                        archived: effectiveArchived,
                        reply,
                        duration_ms: Date.now() - started,
                    }, null, 2),
                }],
            };
        }
        catch (error) {

            audit({
                tool: "homelab_message",
                machine: target,
                session: session || "(new)",
                text: clip(text, 500),
                code: 1,
                durationMs: Date.now() - started,
            });

            return {
                content: [{
                    type: "text",
                    text: `Message to ${session || "a new session"} on ${target} failed: ${String(error.message ?? error)}`,
                }],
                isError: true,
            };
        }
    },
);

server.registerTool(
    "homelab_sessions",
    {
        title: "List OpenCode sessions",
        description: "List recent OpenCode sessions on any machine running OpenCode so a caller can choose one to continue.",
        inputSchema: {
            machine: z.enum(MACHINES).optional().describe(`Where to list (default ${DEFAULTS.machine})`),
            limit: z.number().int().min(1).max(50).optional().describe("Maximum sessions (default 20)"),
            includeBroker: z.boolean().optional().describe("Include broker-created sessions (default false)"),
        },
        annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ machine = DEFAULTS.machine, limit = 20, includeBroker = false }) => {

        try {

            const sessions = await listSessions(machine, limit, includeBroker);

            return {
                content: [{
                    type: "text",
                    text: JSON.stringify({ machine, sessions }, null, 2),
                }],
            };
        }
        catch (error) {

            return {
                content: [{ type: "text", text: `Could not list sessions: ${String(error.message ?? error)}` }],
                isError: true,
            };
        }
    },
);

server.registerTool(
    "homelab_session",
    {
        title: "Read an OpenCode session",
        description: "Read a session's status and latest assistant messages. Use after an async homelab_message.",
        inputSchema: {
            session: z.string().min(1).describe("Session id"),
            machine: z.enum(MACHINES).optional().describe(`Where the session lives (default ${DEFAULTS.machine})`),
            limit: z.number().int().min(1).max(12).optional().describe("Assistant messages to return (default 4)"),
        },
        annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ session, machine = DEFAULTS.machine, limit = 4 }) => {

        try {

            const record = await readSession(machine, session, limit);

            return {
                content: [{
                    type: "text",
                    text: JSON.stringify(record, null, 2),
                }],
            };
        }
        catch (error) {

            return {
                content: [{ type: "text", text: `Could not read ${session}: ${String(error.message ?? error)}` }],
                isError: true,
            };
        }
    },
);

server.registerTool(
    "homelab_swarm",
    {
        title: "Read a machine's swarm board",
        description: "Read the local swarm board of any machine running the swarm plugin and return a compact roster of its sessions.",
        inputSchema: {
            machine: z.enum(MACHINES).optional().describe(`Which machine's board to read (default ${DEFAULTS.swarm_machine})`),
            limit: z.number().int().min(1).max(50).optional().describe("Maximum sessions to return (default 20)"),
        },
        annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ machine = DEFAULTS.swarm_machine, limit }) => {

        const kind = targetKind(machine);
        const host = targetHost(machine);
        const command = kind === "windows"
            ? "$p = Join-Path $env:USERPROFILE '.local\\share\\opencode\\swarm\\board.json'; if (Test-Path $p) { Get-Content $p -Raw } else { [Console]::Error.WriteLine('no board file'); exit 1 }"
            : 'f="$HOME/.local/share/opencode/swarm/board.json"; if [ -f "$f" ]; then cat "$f"; else echo "no board file" >&2; exit 1; fi';

        const result = await run(host, command, { timeoutMs: 20_000, maxBuffer: 2 * 1024 * 1024 });

        if (result.code !== 0) {

            const detail = clip((result.stderr || result.stdout).trim(), 300);

            return {
                content: [{
                    type: "text",
                    text: `No swarm board on ${machine}${detail ? `: ${detail}` : ""}. The swarm plugin may not be installed there.`,
                }],
                isError: true,
            };
        }

        try {

            const board = JSON.parse(result.stdout);
            const sessions = Object.values(board.sessions ?? {})
                .sort((left, right) => (right.lastSeen ?? 0) - (left.lastSeen ?? 0))
                .slice(0, limit ?? 20)
                .map((session) => ({
                    sessionID: session.sessionID,
                    agent: session.agent,
                    title: session.title,
                    model: session.model,
                    status: session.status,
                    outcome: session.outcome,
                    intent: session.intent,
                    lastSeen: session.lastSeen,
                    changed: Object.keys(session.changed ?? {}).slice(0, 8),
                    claims: (session.claims ?? []).map((claim) => ({ paths: claim.paths, expiresAt: claim.expiresAt })),
                    inbox: (session.inbox ?? []).filter((message) => !message.delivered).length,
                }));

            return {
                content: [{
                    type: "text",
                    text: JSON.stringify({ machine, count: Object.keys(board.sessions ?? {}).length, sessions }, null, 2),
                }],
            };
        }
        catch (error) {

            return {
                content: [{ type: "text", text: `Swarm board on ${machine} was not valid JSON: ${String(error)}` }],
                isError: true,
            };
        }
    },
);

server.registerTool(
    "homelab_swarm_send",
    {
        title: "Send a swarm message to an agent",
        description: "Deliver a peer-agent message into an OpenCode session on any machine running OpenCode, the way the swarm plugin does: it lands as a user turn at the target's next model call. Use it to correct or inform another agent, not to send status updates.",
        inputSchema: {
            session: z.string().min(1).describe("Target session id"),
            text: z.string().min(1).describe("Message body"),
            machine: z.enum(MACHINES).optional().describe(`Where the target session lives (default ${DEFAULTS.swarm_machine})`),
            urgency: z.enum(["normal", "urgent"]).optional().describe("urgent interrupts the running step first, so the message is read now (default normal)"),
            resume: z.boolean().optional().describe("Start a turn when the target is idle (default true); false only queues the message"),
            from: z.string().optional().describe("Your session id, added as the reply target"),
            from_machine: z.enum(MACHINES).optional().describe(`Where your session lives (default ${DEFAULTS.from_machine})`),
            sender: z.string().optional().describe("How the envelope describes you (default 'the homelab broker')"),
            timeout_ms: z.number().int().min(1000).max(MAX_TIMEOUT_MS).optional().describe("Timeout in milliseconds (default 30000)"),
        },
        annotations: { readOnlyHint: false, openWorldHint: false },
    },
    async ({ session, text, machine = DEFAULTS.swarm_machine, urgency = "normal", resume = true, from, from_machine = DEFAULTS.from_machine, sender, timeout_ms }) => {

        const started = Date.now();
        const target = machine;
        const encoded = encodeURIComponent(session);

        try {

            const metadata = await sessionMetadata(target, session);

            if (!metadata) {

                throw new Error(`no session ${session} on ${target}`);
            }

            const directory = metadata.location?.directory;
            let interrupted = false;
            let interruptError;

            if (urgency === "urgent") {

                try {

                    await opencodePost(target, `/api/session/${encoded}/interrupt`, null, {
                        directory,
                        params: ["resume=false"],
                        timeoutMs: 20_000,
                    });
                    interrupted = true;
                }
                catch (error) {

                    interruptError = clip(String(error.message ?? error), 300);
                }
            }

            const envelope = swarmEnvelope({
                sender: sender || "the homelab broker",
                from,
                fromMachine: from_machine,
                text,
            });
            const payload = await opencodePost(target, `/api/session/${encoded}/prompt`, {
                text: envelope,
                delivery: "steer",
                resume,
            }, {
                directory,
                timeoutMs: timeout_ms ?? 30_000,
            });
            const messageID = payload?.data?.id;

            if (!messageID) {

                throw new Error("OpenCode accepted the request but returned no message id");
            }

            audit({
                tool: "homelab_swarm_send",
                machine: target,
                session,
                urgency,
                chars: envelope.length,
                code: 0,
                durationMs: Date.now() - started,
            });

            return {
                content: [{
                    type: "text",
                    text: JSON.stringify({
                        sessionID: session,
                        machine: target,
                        title: metadata.title,
                        agent: metadata.agent,
                        model: modelName(metadata.model),
                        messageID,
                        delivery: "steer",
                        urgency,
                        interrupted,
                        interrupt_error: interruptError,
                        queued_only: !resume,
                        chars: envelope.length,
                        duration_ms: Date.now() - started,
                    }, null, 2),
                }],
            };
        }
        catch (error) {

            audit({
                tool: "homelab_swarm_send",
                machine: target,
                session,
                urgency,
                chars: text.length,
                code: 1,
                durationMs: Date.now() - started,
            });

            return {
                content: [{
                    type: "text",
                    text: `Swarm message to ${session} on ${target} failed: ${String(error.message ?? error)}`,
                }],
                isError: true,
            };
        }
    },
);

server.registerTool(
    "homelab_pair",
    {
        title: "Create an OpenCode pairing link",
        description: "Create a fresh one-time OpenTunnel pairing link for the Pi's OpenCode server. Expires in five minutes.",
        inputSchema: {},
        annotations: { readOnlyHint: false, openWorldHint: true },
    },
    async () => {

        const started = Date.now();

        try {

            const result = await execFileAsync(OPENCODE_BIN, ["pair", "--remote"], {
                timeout: 30_000,
                maxBuffer: 1024 * 1024,
                windowsHide: true,
            });

            const url = (result.stdout.match(/https:\/\/\S+\/auth\/connect\/\S+/) || [])[0];

            audit({ tool: "homelab_pair", code: 0, durationMs: Date.now() - started });

            return {
                content: [{
                    type: "text",
                    text: url
                        ? `One-time link (expires in five minutes):\n${url}`
                        : `No link found in the output:\n${clip(result.stdout, 2000)}`,
                }],
            };
        }
        catch (error) {

            audit({ tool: "homelab_pair", code: 1, durationMs: Date.now() - started });

            return {
                content: [{ type: "text", text: `Could not create a pairing link: ${String(error.message ?? error)}` }],
                isError: true,
            };
        }
    },
);

await server.connect(new StdioServerTransport());
