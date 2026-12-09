/**
 * Everything the broker needs to know about *this* lab, in one file.
 *
 * The broker used to have machine names baked into it. They live here now:
 * one JSON file, read at startup, so the code can be published without
 * carrying somebody's addresses around in it.
 *
 *   $HOMELAB_CONFIG, or ~/.config/homelab-broker/broker.json
 *
 * See examples/broker.json for a filled-in one.
 */

import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";

const CONFIG_PATH = resolve(
    process.env.HOMELAB_CONFIG || join(homedir(), ".config", "homelab-broker", "broker.json"),
);

/**
 * Expand a leading ~ so config paths behave like shell paths.
 *
 * @param {string} value Path from the config.
 * @returns {string} Absolute path.
 */
function expand(value) {

    if (!value) {

        return value;
    }

    if (value === "~") {

        return homedir();
    }

    if (value.startsWith("~/")) {

        return join(homedir(), value.slice(2));
    }

    return isAbsolute(value) ? value : resolve(value);
}

/**
 * Read and sanity-check the config.
 *
 * @returns {Record<string, any>} Parsed config.
 */
function loadConfig() {

    if (!existsSync(CONFIG_PATH)) {

        process.stderr.write(
            `homelab-broker: no config at ${CONFIG_PATH}\n`
            + "  copy examples/broker.json there and edit it, or set HOMELAB_CONFIG.\n",
        );
        process.exit(1);
    }

    let config;

    try {

        config = JSON.parse(readFileSync(CONFIG_PATH, "utf8"));
    }
    catch (error) {

        process.stderr.write(`homelab-broker: ${CONFIG_PATH} is not valid json: ${error.message}\n`);
        process.exit(1);
    }

    if (!config.hosts || typeof config.hosts !== "object" || Object.keys(config.hosts).length === 0) {

        process.stderr.write(`homelab-broker: ${CONFIG_PATH} needs a "hosts" object with at least one machine.\n`);
        process.exit(1);
    }

    for (const [name, host] of Object.entries(config.hosts)) {

        if (!host || typeof host !== "object") {

            process.stderr.write(`homelab-broker: host "${name}" should be an object.\n`);
            process.exit(1);
        }

        if (host.kind && !["local", "linux", "windows"].includes(host.kind)) {

            process.stderr.write(`homelab-broker: host "${name}" has kind "${host.kind}"; expected local, linux or windows.\n`);
            process.exit(1);
        }
    }

    // Every OpenCode target must be a host the broker can actually reach.
    config.opencode = config.opencode || {};

    for (const [name, target] of Object.entries(config.opencode)) {

        const hostName = target?.host ?? name;

        if (!config.hosts[hostName]) {

            process.stderr.write(
                `homelab-broker: opencode target "${name}" wants host "${hostName}", which is not in hosts.\n`,
            );
            process.exit(1);
        }
    }

    return config;
}

export const CONFIG = loadConfig();

/** Machines reachable by homelab_exec, keyed by the name a caller uses. */
export const HOSTS = CONFIG.hosts;

/** Machines that run OpenCode, so a session can be started there. */
export const OPENCODE_TARGETS = CONFIG.opencode;

/** Names accepted by the session tools. */
export const MACHINES = Object.keys(OPENCODE_TARGETS);

/**
 * The machine the broker itself runs on. This is the only host that does not
 * go through SSH, and the one that decides how a command is quoted.
 */
export const LOCAL_HOST = Object.keys(HOSTS).find((name) => HOSTS[name].kind === "local") ?? null;

/** Defaults for the optional machine arguments, so no name is hardcoded. */
export const DEFAULTS = {
    machine: CONFIG.defaults?.machine ?? LOCAL_HOST ?? MACHINES[0],
    swarm_machine: CONFIG.defaults?.swarm_machine ?? MACHINES[0],
    from_machine: CONFIG.defaults?.from_machine ?? LOCAL_HOST ?? MACHINES[0],
};

/** The opencode executable. Bare "opencode" means: find it on PATH. */
export const OPENCODE_BIN = expand(process.env.OPENCODE_BIN || CONFIG.opencode_bin || "opencode");

/** Agent used for a local session, and for sessions on other machines. */
export const MESSAGE_AGENT = process.env.HOMELAB_AGENT || CONFIG.agent || "build";
export const REMOTE_AGENT = process.env.HOMELAB_REMOTE_AGENT || CONFIG.remote_agent || "build";

/** Default model for a new session. Unset means: let OpenCode choose. */
export const MESSAGE_MODEL = process.env.HOMELAB_MODEL || CONFIG.model || undefined;

/** Where state and the audit log live. */
export const STATE_DIR = expand(
    process.env.HOMELAB_STATE_DIR || CONFIG.state_dir || join(homedir(), ".local", "state", "homelab-broker"),
);
export const AUDIT_LOG = join(STATE_DIR, "audit.log");

/** Sessions the broker creates are prefixed, so they can be hidden from lists. */
export const BROKER_SESSION_PREFIX = CONFIG.session_prefix || "ses_broker_";

/**
 * Transport kind for a host used by homelab_exec.
 *
 * @param {string} host Host name from the config.
 * @returns {"local"|"linux"|"windows"} Kind.
 */
export function hostKind(host) {

    return HOSTS[host]?.kind ?? "linux";
}

/**
 * What ssh receives. The key defaults to itself, so a name that exists in
 * ~/.ssh/config keeps working, and an address can be given explicitly.
 *
 * @param {string} host Host name from the config.
 * @returns {string} ssh target or alias.
 */
export function sshTarget(host) {

    return HOSTS[host]?.ssh ?? host;
}

/**
 * Transport kind for a machine used by the session tools.
 *
 * @param {string} machine Target name.
 * @returns {"local"|"linux"|"windows"} Kind.
 */
export function targetKind(machine) {

    const target = OPENCODE_TARGETS[machine];

    if (!target) {

        throw new Error(`unknown OpenCode target "${machine}"; known: ${MACHINES.join(", ")}`);
    }

    return target.kind ?? "linux";
}

/**
 * The host a session target runs on. A target may point at another host entry,
 * which is how a machine with a different ssh alias is addressed.
 *
 * @param {string} machine Target name.
 * @returns {string} Host name.
 */
export function targetHost(machine) {

    const target = OPENCODE_TARGETS[machine];

    if (!target) {

        throw new Error(`unknown OpenCode target "${machine}"; known: ${MACHINES.join(", ")}`);
    }

    return target.host ?? machine;
}

/**
 * The cheap command homelab_status runs on each host. Kinds pick the command;
 * a host may override it with "status".
 */
export const STATUS_COMMANDS = Object.fromEntries(
    Object.entries(HOSTS).map(([name, host]) => [
        name,
        host.status ?? (host.kind === "windows" ? "hostname" : "uname -n"),
    ]),
);
