/**
 * Smoke test for the broker.
 *
 * Starts the real server over stdio with a throwaway config: one local host
 * and one that cannot resolve, so nothing here touches a real machine.
 *
 *   npm test        (node --test test/)
 */

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const SERVER = join(HERE, "..", "index.mjs");

/**
 * Write a config into a temp dir and return its path.
 *
 * @returns {string} Config path.
 */
function tempConfig() {

    const dir = mkdtempSync(join(tmpdir(), "homelab-broker-"));
    const path = join(dir, "broker.json");

    writeFileSync(path, JSON.stringify({
        defaults: { machine: "self", swarm_machine: "self", from_machine: "self" },
        hosts: {
            self: { kind: "local", note: "the machine running the test" },
            ghost: { kind: "linux", ssh: "no-such-host.invalid", note: "cannot resolve" },
        },
        opencode: {
            self: { kind: "local" },
            ghost: { kind: "linux", host: "ghost" },
        },
        state_dir: join(dir, "state"),
    }));

    return path;
}

/**
 * Start a broker with the throwaway config.
 *
 * @returns {Promise<{ client: Client, stateDir: string, close: () => Promise<void> }>} Client.
 */
async function start() {

    const config = tempConfig();
    const stateDir = JSON.parse(readFileSync(config, "utf8")).state_dir;
    const transport = new StdioClientTransport({
        command: process.execPath,
        args: [SERVER],
        env: { ...process.env, HOMELAB_CONFIG: config, HOMELAB_AGENT: "test-agent" },
    });
    const client = new Client({ name: "broker-test", version: "1.0.0" });

    await client.connect(transport);

    return { client, stateDir, close: () => client.close() };
}

/**
 * Parse the JSON text of a tool result.
 *
 * @param {{ content: Array<{ text: string }> }} result Tool result.
 * @returns {any} Parsed payload.
 */
function payload(result) {

    return JSON.parse(result.content[0].text);
}

test("lists its tools", async () => {

    const { client, close } = await start();

    try {

        const { tools } = await client.listTools();
        const names = tools.map((tool) => tool.name).sort();

        assert.deepEqual(names, [
            "homelab_exec",
            "homelab_hosts",
            "homelab_message",
            "homelab_pair",
            "homelab_session",
            "homelab_sessions",
            "homelab_status",
            "homelab_swarm",
            "homelab_swarm_send",
        ]);
    }
    finally {

        await close();
    }
});

test("hosts come from the config, with no addresses leaking in", async () => {

    const { client, close } = await start();

    try {

        const hosts = payload(await client.callTool({ name: "homelab_hosts", arguments: {} }));

        assert.deepEqual(Object.keys(hosts.hosts).sort(), ["ghost", "self"]);
        assert.equal(hosts.hosts.self.kind, "local");
        assert.equal(hosts.hosts.ghost.kind, "linux");
        assert.equal(hosts.hosts.self.address, undefined);
    }
    finally {

        await close();
    }
});

test("status reports the local host up and an unreachable one down", async () => {

    const { client, close } = await start();

    try {

        const status = payload(await client.callTool({ name: "homelab_status", arguments: {} }));

        assert.equal(status.hosts.self.ok, true);
        assert.equal(status.hosts.ghost.ok, false);
        assert.ok(status.hosts.self.durationMs >= 0);
    }
    finally {

        await close();
    }
});

test("exec runs locally without ssh", async () => {

    const { client, close } = await start();

    try {

        const result = payload(await client.callTool({
            name: "homelab_exec",
            arguments: { host: "self", command: "printf 'hello from the broker'" },
        }));

        assert.equal(result.code, 0);
        assert.equal(result.stdout, "hello from the broker");
        assert.equal(result.stderr, "");
    }
    finally {

        await close();
    }
});

test("exec reports a failure without throwing", async () => {

    const { client, close } = await start();

    try {

        const result = await client.callTool({
            name: "homelab_exec",
            arguments: { host: "self", command: "exit 3" },
        });

        assert.equal(result.isError, true);
        assert.equal(payload(result).code, 3);
    }
    finally {

        await close();
    }
});

test("an unknown host is a clear error, not an ssh attempt", async () => {

    const { client, close } = await start();

    try {

        const result = await client.callTool({
            name: "homelab_exec",
            arguments: { host: "nope", command: "true" },
        });

        assert.equal(result.isError, true);
        assert.match(result.content[0].text, /Unknown host "nope".*self/);
    }
    finally {

        await close();
    }
});

test("every write is audited, without command output", async () => {

    const { client, stateDir, close } = await start();

    try {

        const result = payload(await client.callTool({
            name: "homelab_exec",
            arguments: { host: "self", command: "uname -n" },
        }));
        const output = result.stdout.trim();

        assert.ok(output.length > 0, "the command should have produced output");

        const line = readFileSync(join(stateDir, "audit.log"), "utf8").trim().split("\n").at(-1);
        const entry = JSON.parse(line);

        assert.equal(entry.tool, "homelab_exec");
        assert.equal(entry.host, "self");
        assert.equal(entry.code, 0);
        assert.equal(entry.stdout, undefined);
        assert.ok(!line.includes(output), "audit must not carry command output");
    }
    finally {

        await close();
    }
});
