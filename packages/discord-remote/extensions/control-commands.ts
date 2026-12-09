/**
 * Discord control commands (`!status`, `!model`, `!!`, …).
 *
 * A Discord message whose first character is `!` is a control message: it is
 * handled by the bridge and never reaches the model, including when it does
 * not match a known command (the sender gets an error instead). Everything
 * else remains an ordinary prompt.
 *
 * Commands live in a registry so `!help` is generated from it and stays
 * accurate as commands are added. The prefix and the interrupt trigger are
 * options so other transports (the web UI uses `/` and `/stop`) share the same
 * commands and resolution logic.
 */

export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

/** Discord rejects messages over 2000 characters; stay comfortably below. */
const MAX_REPLY_CHARS = 1800;
const MAX_AMBIGUOUS_MATCHES = 8;

export interface ControlModel {
  /** Canonical `provider/id` reference. */
  ref: string;
  provider: string;
  id: string;
  name?: string;
}

/** Everything a control command may touch; implemented by the extension. */
export interface ControlEnv {
  isBusy(): boolean;
  /** Human-readable status lines (model, thinking, state, session, cwd, …). */
  statusLines(): string[];
  currentModel(): string | undefined;
  availableModels(): ControlModel[];
  /** Optional catalog refresh; false means the available snapshot may be stale. */
  refreshModels?(): Promise<boolean>;
  setModel(model: ControlModel): Promise<boolean>;
  currentThinking(): string;
  /** Applies a level and returns the level actually in effect (it may be clamped). */
  setThinking(level: string): string;
  /** Reloads now when idle, otherwise after the agent settles. */
  requestReload(): "now" | "queued";
  /** Aborts the running turn; false when nothing was running. */
  interrupt(): boolean;
  /**
   * Starts compaction of the conversation (optionally with custom instructions). Returns "busy" without
   * doing anything while the agent is working, because compaction would interrupt the turn.
   * Only transports that list `compact` in `ControlOptions.include` need to provide it.
   */
  compact?(instructions: string | undefined): "started" | "busy";
}

export interface ControlCommand {
  /** Name typed after the prefix, lower-case, without `!` (the interrupt command is `!`). */
  name: string;
  /** Full usage shown by `!help`, e.g. `!model [list|<name>]`. */
  usage: string;
  description: string;
  run(args: string, env: ControlEnv, registry: readonly ControlCommand[]): Promise<string> | string;
}

function clip(text: string): string {
  if (text.length <= MAX_REPLY_CHARS) return text;
  return `${text.slice(0, MAX_REPLY_CHARS - 1)}…`;
}

function clipLines(lines: string[], footerForMore: (hidden: number) => string): string {
  const kept: string[] = [];
  let length = 0;
  for (const line of lines) {
    if (length + line.length + 1 > MAX_REPLY_CHARS - 80) break;
    kept.push(line);
    length += line.length + 1;
  }
  const hidden = lines.length - kept.length;
  return hidden > 0 ? `${kept.join("\n")}\n${footerForMore(hidden)}` : kept.join("\n");
}

function modelLabel(model: ControlModel): string {
  return model.name && model.name !== model.id ? `${model.ref} (${model.name})` : model.ref;
}

/** Resolves a user-supplied query to exactly one model, or explains why not. */
export function resolveModel(
  models: readonly ControlModel[],
  query: string,
  listCommand = "!model list",
): { model: ControlModel } | { error: string; missing?: true } {
  const q = query.trim().toLowerCase();
  if (!q) return { error: `Specify a model name; see \`${listCommand}\`.` };

  const exactRef = models.filter((m) => m.ref.toLowerCase() === q);
  if (exactRef[0] && exactRef.length === 1) return { model: exactRef[0] };

  const exactId = models.filter((m) => m.id.toLowerCase() === q);
  if (exactId[0] && exactId.length === 1) return { model: exactId[0] };

  const pool = exactId.length > 1 ? exactId : models;
  const partial = pool.filter((m) => `${m.ref} ${m.name ?? ""}`.toLowerCase().includes(q));
  if (partial[0] && partial.length === 1) return { model: partial[0] };
  if (partial.length === 0) return { error: `No model matches \`${query.trim()}\`; see \`${listCommand}\`.`, missing: true };

  const shown = partial.slice(0, MAX_AMBIGUOUS_MATCHES).map((m) => `• ${m.ref}`);
  const more = partial.length - shown.length;
  return {
    error: [
      `\`${query.trim()}\` matches ${partial.length} models; be more specific:`,
      ...shown,
      ...(more > 0 ? [`…and ${more} more`] : []),
    ].join("\n"),
  };
}

export interface ControlOptions {
  /** Character(s) that introduce a control message, e.g. `!` or `/`. */
  prefix: string;
  /** Trigger of the interrupt command after the prefix (`!` gives `!!`, `stop` gives `/stop`). */
  interrupt: string;
  /** Commands to include; defaults to all except `compact`, which a transport has to ask for. */
  include?: readonly ("help" | "status" | "model" | "thinking" | "reload" | "interrupt" | "compact")[];
}

export const DISCORD_CONTROL_OPTIONS: ControlOptions = { prefix: "!", interrupt: "!" };

/** Builds the command registry for a transport. `help` is generated from the result. */
export function createControlCommands(o: ControlOptions = DISCORD_CONTROL_OPTIONS): ControlCommand[] {
  const p = o.prefix;
  const status: ControlCommand = {
    name: "status",
    usage: `${p}status`,
    description: "Show model, thinking level, state, session, and working directory",
    run: (_args, env) => clip(env.statusLines().join("\n")),
  };

  const model: ControlCommand = {
    name: "model",
    usage: `${p}model [list [filter]|<name>]`,
    description: "Show, list, or switch the model for this session",
    async run(args, env) {
      const trimmed = args.trim();
      if (!trimmed) return `Model: ${env.currentModel() ?? "none selected"}`;

      const listCommand = `${p}model list`;
      const refreshWarning = "Could not fully refresh the model catalog; results may be cached.";
      const [first = "", ...rest] = trimmed.split(/\s+/);
      if (first.toLowerCase() === "list") {
        const refreshed = await env.refreshModels?.();
        const filter = rest.join(" ").trim().toLowerCase();
        const models = env
          .availableModels()
          .filter((m) => !filter || `${m.ref} ${m.name ?? ""}`.toLowerCase().includes(filter));
        const current = env.currentModel();
        const lines = models.length > 0
          ? models.map((m) => `${m.ref === current ? "▶" : "•"} ${modelLabel(m)}`)
          : [filter ? `No models match \`${filter}\`.` : "No models are available."];
        if (refreshed === false) lines.unshift(refreshWarning);
        if (models.length === 0) return clip(lines.join("\n"));
        return clipLines(lines, (hidden) => `…and ${hidden} more; narrow with \`${listCommand} <filter>\`.`);
      }

      const busyReply = `⏳ The agent is busy; send \`${p}${o.interrupt}\` to interrupt first, then change the model.`;
      if (env.isBusy()) return busyReply;
      let resolved = resolveModel(env.availableModels(), trimmed, listCommand);
      let refreshed: boolean | undefined;
      if ("error" in resolved && resolved.missing && env.refreshModels) {
        refreshed = await env.refreshModels();
        if (env.isBusy()) return busyReply;
        resolved = resolveModel(env.availableModels(), trimmed, listCommand);
      }
      if ("error" in resolved) return `❌ ${resolved.error}${refreshed === false ? `\n${refreshWarning}` : ""}`;
      if (resolved.model.ref === env.currentModel()) return `Already using ${resolved.model.ref}.`;
      const ok = await env.setModel(resolved.model);
      return ok
        ? `✅ Model set to ${resolved.model.ref} for this session.`
        : `❌ Could not switch to ${resolved.model.ref}: authentication is not configured for ${resolved.model.provider}.`;
    },
  };

  const thinking: ControlCommand = {
    name: "thinking",
    usage: `${p}thinking [${THINKING_LEVELS.join("|")}]`,
    description: "Show or set the thinking level for this session",
    run(args, env) {
      const level = args.trim().toLowerCase();
      if (!level) return `Thinking level: ${env.currentThinking()}`;
      if (!(THINKING_LEVELS as readonly string[]).includes(level)) {
        return `❌ Unknown thinking level \`${level}\`. Choose one of: ${THINKING_LEVELS.join(", ")}.`;
      }
      if (env.isBusy()) return "⏳ The agent is busy; send `${p}${o.interrupt}` to interrupt first, then change the thinking level.";
      const effective = env.setThinking(level);
      return effective === level
        ? `✅ Thinking level set to ${effective}.`
        : `✅ Thinking level set to ${effective} (${level} is not supported by the current model).`;
    },
  };

  const reload: ControlCommand = {
    name: "reload",
    usage: `${p}reload`,
    description: "Reload extensions, skills, and prompts (waits for the agent to finish if busy)",
    run(_args, env) {
      return env.requestReload() === "now"
        ? "🔄 Reloading…"
        : `⏳ The agent is busy; reload is queued and will run when it finishes. Send \`${p}${o.interrupt}\` to interrupt instead.`;
    },
  };

  const compact: ControlCommand = {
    name: "compact",
    usage: `${p}compact [instructions]`,
    description: "Compact the conversation to free context (optionally say what to keep); the agent must be idle",
    run(args, env) {
      if (!env.compact) return "Compaction is not available here.";
      const instructions = args.trim() || undefined;
      return env.compact(instructions) === "started"
        ? "🗜️ Compacting the conversation…"
        : `⏳ The agent is busy; send \`${p}${o.interrupt}\` to interrupt first, then compact.`;
    },
  };

  const interrupt: ControlCommand = {
    name: o.interrupt,
    usage: `${p}${o.interrupt}`,
    description: "Interrupt the running turn",
    run: (_args, env) => (env.interrupt() ? "🛑 Interrupting…" : "Nothing is running."),
  };

  const help: ControlCommand = {
    name: "help",
    usage: `${p}help`,
    description: "List control commands",
    run: (_args, _env, registry) =>
      [
        "**Control commands** (handled by the bridge, never sent to the model):",
        ...registry.map((c) => `• \`${c.usage}\` — ${c.description}`),
        `Messages starting with \`${p}\` that match no command are rejected.`,
      ].join("\n"),
  };

  const all = { help, status, model, thinking, reload, compact, interrupt };
  const order = ["help", "status", "model", "thinking", "reload", "compact", "interrupt"] as const;
  return order.filter((name) => (o.include ? o.include.includes(name) : name !== "compact")).map((name) => all[name]);
}

/** Default registry; `!help` is generated from this list, so add new commands here. */
export const CONTROL_COMMANDS: readonly ControlCommand[] = createControlCommands();

/**
 * True when the message is a control message. `!` (Discord) accepts any message
 * whose first non-space character is `!`. Other prefixes such as `/` are
 * stricter, because ordinary text like a file path starts with them: the first
 * word must be the prefix plus a plain name (so `/home/me/x` is a normal
 * message), and a leading space keeps the message ordinary.
 */
export function isControlMessage(content: string, prefix = "!"): boolean {
  if (prefix === "!") return content.trimStart().startsWith("!");
  if (!content.startsWith(prefix)) return false;
  const first = content.slice(prefix.length).split(/\s/, 1)[0] ?? "";
  return /^[A-Za-z][\w-]*$/.test(first);
}

/**
 * Executes a control message and returns the reply text. Callers must have
 * checked `isControlMessage`; unknown commands produce an error reply and are
 * never forwarded to the model.
 */
export async function runControlMessage(
  content: string,
  env: ControlEnv,
  registry: readonly ControlCommand[] = CONTROL_COMMANDS,
  prefix = "!",
): Promise<string> {
  const body = (prefix === "!" ? content.trimStart() : content).slice(prefix.length);
  const match = /^(\S*)\s*([\s\S]*)$/.exec(body);
  const token = (match?.[1] ?? "").toLowerCase();
  const args = match?.[2] ?? "";
  // `!!` leaves a lone "!" token after the prefix is removed.
  const command = registry.find((c) => c.name === token);
  if (!command) {
    const shown = `${prefix}${token}`.slice(0, 40);
    return `❌ Unknown command \`${shown}\`. Send \`${prefix}help\` for the available commands.`;
  }
  try {
    return clip(await command.run(args, env, registry));
  } catch (error) {
    return `❌ \`${command.usage.split(/\s/)[0]}\` failed: ${error instanceof Error ? error.message : String(error)}`;
  }
}
