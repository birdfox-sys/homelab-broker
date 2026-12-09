#!/usr/bin/env node
/**
 * Command-line front end for the homelab broker.
 *
 * The broker speaks MCP over stdio, which is awkward to poke by hand. This
 * wrapper keeps one connection helper and the quoting in one place instead of
 * repeating it in every session.
 *
 *   homelab tools
 *   homelab call <tool> [json]
 *   homelab py <host> <script.py> [timeout_ms]
 *   homelab ps <host> <script.ps1> [timeout_ms]
 *
 * Examples:
 *   homelab call homelab_sessions '{"limit":5}'
 *   homelab call homelab_exec '{"host":"desk","command":"hostname"}'
 *   homelab py pi probe.py
 */

import { readFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const BROKER = process.env.HOMELAB_BROKER || join(HERE, "index.mjs");
const TIMEOUT_MS = Number(process.env.HOMELAB_TIMEOUT_MS || 300_000);

/**
 * Connect to the broker over stdio.
 *
 * @returns {Promise<Client>} Connected client.
 */
async function connect() {

    const transport = new StdioClientTransport({
        command: process.execPath,
        args: [BROKER],
        // StdioClientTransport keeps only a safe subset of the environment by
        // default, which would drop HOMELAB_CONFIG.
        env: { ...process.env },
    });
    const client = new Client({ name: "homelab-cli", version: "1.0.0" });

    await client.connect(transport);

    return client;
}

/**
 * Print a tool result, pretty-printing JSON when the text is JSON.
 *
 * @param {{ content?: Array<{ text?: string }>, isError?: boolean }} result Tool result.
 * @returns {number} Exit code.
 */
function emit(result) {

    const text = result.content?.[0]?.text ?? JSON.stringify(result);

    try {

        console.log(JSON.stringify(JSON.parse(text), null, 2));
    }
    catch {

        console.log(text);
    }

    return result.isError ? 1 : 0;
}

/**
 * Wrap a script so it can be written and run on a Windows host without any
 * quoting surviving the trip.
 *
 * @param {"py"|"ps"} kind Interpreter to use.
 * @param {string} source Script body.
 * @param {string} name File name to use on the host.
 * @returns {string} PowerShell one-liner.
 */
function remoteScript(kind, source, name) {

    const encoded = Buffer.from(source, "utf8").toString("base64");
    const steps = [
        `$b=[Convert]::FromBase64String('${encoded}')`,
        `$f=Join-Path $env:TEMP '${name}'`,
        "[IO.File]::WriteAllBytes($f,$b)",
    ];

    if (kind === "py") {

        steps.push(
            "$py=(Get-Command python -ErrorAction SilentlyContinue).Source",
            "if (-not $py) { $py=(Get-Command py -ErrorAction SilentlyContinue).Source }",
            "if (-not $py) { Write-Error 'python not found on the host'; exit 127 }",
            "& $py $f",
        );
    }
    else {

        steps.push("& powershell -NoProfile -ExecutionPolicy Bypass -File $f");
    }

    return steps.join("; ");
}

const [command, ...rest] = process.argv.slice(2);

try {

    if (!command || command === "help" || command === "--help") {

        console.log([
            "usage: homelab <command>",
            "",
            "  tools                          list broker tools",
            "  call <tool> [json]             call a tool and print its text",
            "  py <host> <file.py> [ms]       run a Python file on a host",
            "  ps <host> <file.ps1> [ms]      run a PowerShell file on a host",
            "",
            "HOMELAB_CONFIG picks the config; HOMELAB_BROKER picks the server.",
        ].join("\n"));
        process.exit(0);
    }

    const client = await connect();

    try {

        if (command === "tools") {

            const listed = await client.listTools();

            for (const tool of listed.tools ?? []) {

                console.log(`${tool.name.padEnd(24)} ${tool.description ?? ""}`);
            }
            process.exitCode = 0;
        }
        else if (command === "call") {

            const [tool, json] = rest;

            if (!tool) {

                throw new Error("call needs a tool name");
            }

            const args = json ? JSON.parse(json) : {};
            const result = await client.callTool({ name: tool, arguments: args }, undefined, { timeout: TIMEOUT_MS });

            process.exitCode = emit(result);
        }
        else if (command === "py" || command === "ps") {

            const [host, file, timeout] = rest;

            if (!host || !file) {

                throw new Error(`${command} needs a host and a script path`);
            }

            const body = await readFile(file, "utf8");
            const script = remoteScript(command, body, `homelab-cli-${basename(file)}`);
            const result = await client.callTool({
                name: "homelab_exec",
                arguments: {
                    host,
                    command: script,
                    ...(timeout ? { timeout_ms: Number(timeout) } : {}),
                },
            }, undefined, { timeout: TIMEOUT_MS });

            const payload = JSON.parse(result.content?.[0]?.text ?? "{}");

            if (payload.stdout) {

                process.stdout.write(payload.stdout);
            }

            if (payload.stderr) {

                process.stderr.write(payload.stderr);
            }

            process.exitCode = payload.code === 0 ? 0 : 1;
        }
        else {

            throw new Error(`unknown command: ${command}`);
        }
    }
    finally {

        await client.close().catch(() => undefined);
    }
}
catch (error) {

    console.error(String(error.message ?? error));
    process.exitCode = 1;
}
