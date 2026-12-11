#!/usr/bin/env -S node --experimental-strip-types --disable-warning=ExperimentalWarning
import { realpathSync } from "node:fs";
import { access } from "node:fs/promises";
import { fileURLToPath } from "node:url";

import { hashPassword } from "./auth.ts";
import { ConfigError, DEFAULT_CONFIG, isLoopbackHost, loadConfig, saveConfig, consoleDir, consolePaths, userIdProblem } from "./config.ts";
import type { ConsoleConfig } from "./config.ts";
import { Hub } from "./hub/hub.ts";
import { teamRegistrySource } from "./hub/registry.ts";

const MIN_PASSWORD = 10;

export interface CliIo {
	out: (text: string) => void;
	err: (text: string) => void;
	/** Asks for a password without echoing it; returns the entered text. */
	askPassword: (prompt: string) => Promise<string>;
	/** Reads all of stdin (for --password-stdin). */
	readStdin: () => Promise<string>;
	env: NodeJS.ProcessEnv;
}

const USAGE = `pi-team-console: the team console for Pi agents (a password-protected web UI)

Usage:
  pi-team-console init [--user <id>] [--name <display name>]   create a starter config with a first user
  pi-team-console add-user <id> [--name <display name>]        add a user, or change a user's password
  pi-team-console serve                                        run the hub (foreground; use a service manager;
                                                               SIGHUP reloads users, history size and server stats)

Options for init and add-user:
  --password-stdin    read the password from stdin instead of prompting

Config:  ${"$"}PI_TEAM_CONSOLE_DIR/config.json (default ~/.pi/agent/pi-team-console/config.json), hand-edited, mode 0600.
Pi sessions on this machine connect automatically once this config exists; /web stop and /web start toggle one session.
`;

interface Parsed {
	command: string;
	positional: string[];
	flags: Map<string, string | true>;
}

export function parseArgs(argv: string[]): Parsed {
	const [command = "help", ...rest] = argv;
	const positional: string[] = [];
	const flags = new Map<string, string | true>();
	for (let i = 0; i < rest.length; i++) {
		const arg = rest[i] as string;
		if (arg.startsWith("--")) {
			const [key, inline] = arg.slice(2).split("=", 2) as [string, string | undefined];
			if (inline !== undefined) flags.set(key, inline);
			else if (key === "password-stdin") flags.set(key, true);
			else {
				const next = rest[i + 1];
				if (next === undefined || next.startsWith("--")) throw new ConfigError(`--${key} needs a value`);
				flags.set(key, next);
				i++;
			}
		} else positional.push(arg);
	}
	return { command, positional, flags };
}

async function readPassword(parsed: Parsed, io: CliIo, who: string): Promise<string> {
	if (parsed.flags.get("password-stdin")) {
		const value = (await io.readStdin()).replace(/\r?\n$/, "");
		if (value.length < MIN_PASSWORD) throw new ConfigError(`password must be at least ${MIN_PASSWORD} characters`);
		return value;
	}
	const first = await io.askPassword(`Password for ${who}: `);
	if (first.length < MIN_PASSWORD) throw new ConfigError(`password must be at least ${MIN_PASSWORD} characters`);
	const second = await io.askPassword("Repeat password: ");
	if (first !== second) throw new ConfigError("passwords do not match");
	return first;
}

async function exists(path: string): Promise<boolean> {
	try {
		await access(path);
		return true;
	} catch {
		return false;
	}
}


export async function runCli(argv: string[], io: CliIo): Promise<number> {
	let parsed: Parsed;
	try {
		parsed = parseArgs(argv);
	} catch (error) {
		io.err(`${error instanceof Error ? error.message : String(error)}\n`);
		return 2;
	}
	const paths = consolePaths(consoleDir(io.env));
	try {
		switch (parsed.command) {
			case "init": {
				if (await exists(paths.config)) throw new ConfigError(`${paths.config} already exists; edit it by hand or use: pi-team-console add-user <id>`);
				const id = String(parsed.flags.get("user") ?? "admin");
				const idProblem = userIdProblem(id);
				if (idProblem) throw new ConfigError(idProblem);
				const name = String(parsed.flags.get("name") ?? id);
				const password = await readPassword(parsed, io, id);
				const config: ConsoleConfig = {
					...DEFAULT_CONFIG,
					users: { [id]: { displayName: name, passwordHash: await hashPassword(password) } },
				};
				await saveConfig(paths.config, config);
				io.out(`Wrote ${paths.config} (mode 0600) with user "${id}".\n`);
				io.out(`Defaults: listen on ${config.server.host}:${config.server.port}. Edit "server" to change host/port; set "secure": true when serving over HTTPS.\n`);
				io.out("Start the hub with: pi-team-console serve\n");
				return 0;
			}
			case "add-user": {
				const id = parsed.positional[0];
				if (!id) throw new ConfigError("usage: pi-team-console add-user <id> [--name <display name>]");
				const idProblem = userIdProblem(id);
				if (idProblem) throw new ConfigError(idProblem);
				const config = await loadConfig(paths.config);
				const existing = config.users[id];
				const name = String(parsed.flags.get("name") ?? existing?.displayName ?? id);
				const password = await readPassword(parsed, io, id);
				config.users[id] = { displayName: name, passwordHash: await hashPassword(password) };
				await saveConfig(paths.config, config);
				io.out(`${existing ? "Updated" : "Added"} user "${id}". A running hub picks this up on SIGHUP (systemctl --user reload pi-team-console) or after a restart.\n`);
				return 0;
			}
			case "serve": {
				const config = await loadConfig(paths.config);
				if (Object.keys(config.users).length === 0) throw new ConfigError("no users configured; run: pi-team-console add-user <id>");
				if (!isLoopbackHost(config.server.host) && !config.server.secure) {
					io.err(
						`Warning: listening on ${config.server.host} with "secure": false. Passwords and session cookies would travel unencrypted; put an HTTPS front end in front and set "secure": true, or bind to 127.0.0.1.\n`,
					);
				}
				const hub = new Hub({ config, paths, registry: teamRegistrySource() });
				await hub.start();
				const mount = config.server.basePath === "/" ? "/" : `${config.server.basePath}/`;
				io.out(`pi-team-console listening on http://${config.server.host}:${hub.port}${mount} (agents connect via ${hub.socketPath})\n`);
				const reload = async (): Promise<void> => {
					try {
						const result = await hub.reloadConfig(await loadConfig(paths.config));
						const parts = [
							result.added.length ? `added ${result.added.join(", ")}` : "",
							result.removed.length ? `removed ${result.removed.join(", ")} (signed out)` : "",
							result.passwordChanged.length ? `new password for ${result.passwordChanged.join(", ")} (signed out)` : "",
						].filter(Boolean);
						io.out(`Config reloaded${parts.length ? `: ${parts.join("; ")}` : ""}.\n`);
						if (result.restartRequired) io.err("server.host, server.port, server.basePath or server.secure changed; restart the hub to apply them.\n");
					} catch (error) {
						io.err(`Config reload failed, keeping the previous config: ${error instanceof Error ? error.message : String(error)}\n`);
					}
				};
				process.on("SIGHUP", () => void reload());
				await new Promise<void>((resolveStop) => {
					const stop = (): void => resolveStop();
					process.once("SIGINT", stop);
					process.once("SIGTERM", stop);
				});
				io.out("Shutting down…\n");
				await hub.stop();
				return 0;
			}
			case "help":
			case "--help":
			case "-h":
				io.out(USAGE);
				return 0;
			default:
				io.err(`Unknown command "${parsed.command}".\n\n${USAGE}`);
				return 2;
		}
	} catch (error) {
		if (error instanceof ConfigError) {
			io.err(`${error.message}\n`);
			return 1;
		}
		throw error;
	}
}

function askPasswordTty(prompt: string): Promise<string> {
	return new Promise((resolveAsk, rejectAsk) => {
		const stdin = process.stdin;
		if (!stdin.isTTY) {
			rejectAsk(new ConfigError("no terminal available; use --password-stdin"));
			return;
		}
		process.stderr.write(prompt);
		let value = "";
		stdin.setRawMode(true);
		stdin.resume();
		stdin.setEncoding("utf8");
		const onData = (chunk: string): void => {
			for (const char of chunk) {
				if (char === "\u0003") {
					cleanup();
					rejectAsk(new ConfigError("cancelled"));
					return;
				}
				if (char === "\r" || char === "\n") {
					cleanup();
					process.stderr.write("\n");
					resolveAsk(value);
					return;
				}
				if (char === "\u007f" || char === "\b") value = value.slice(0, -1);
				else value += char;
			}
		};
		const cleanup = (): void => {
			stdin.off("data", onData);
			stdin.setRawMode(false);
			stdin.pause();
		};
		stdin.on("data", onData);
	});
}

async function readAllStdin(): Promise<string> {
	const chunks: Buffer[] = [];
	for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
	return Buffer.concat(chunks).toString("utf8");
}

function isMain(): boolean {
	try {
		return Boolean(process.argv[1]) && realpathSync(process.argv[1] as string) === realpathSync(fileURLToPath(import.meta.url));
	} catch {
		return false;
	}
}

if (isMain()) {
	runCli(process.argv.slice(2), {
		out: (text) => void process.stdout.write(text),
		err: (text) => void process.stderr.write(text),
		askPassword: askPasswordTty,
		readStdin: readAllStdin,
		env: process.env,
	}).then(
		(code) => process.exit(code),
		(error) => {
			console.error(error);
			process.exit(1);
		},
	);
}
