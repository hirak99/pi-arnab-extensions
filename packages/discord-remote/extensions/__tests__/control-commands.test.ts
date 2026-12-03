import { describe, expect, it, vi } from "vitest";
import {
  CONTROL_COMMANDS,
  createControlCommands,
  isControlMessage,
  resolveModel,
  runControlMessage,
} from "../control-commands.js";
import type { ControlEnv, ControlModel } from "../control-commands.js";

const MODELS: ControlModel[] = [
  { ref: "anthropic/claude-sonnet-5-5", provider: "anthropic", id: "claude-sonnet-5-5", name: "Claude Sonnet 5.5" },
  { ref: "anthropic/claude-opus-5-5", provider: "anthropic", id: "claude-opus-5-5", name: "Claude Opus 5.5" },
  { ref: "openai/gpt-5", provider: "openai", id: "gpt-5", name: "GPT-5" },
  { ref: "azure/gpt-5", provider: "azure", id: "gpt-5", name: "GPT-5" },
];

function makeEnv(overrides: Partial<ControlEnv> = {}): ControlEnv & { calls: string[] } {
  const calls: string[] = [];
  const env: ControlEnv = {
    isBusy: () => false,
    statusLines: () => ["**Model:** anthropic/claude-sonnet-5-5", "**State:** idle"],
    currentModel: () => "anthropic/claude-sonnet-5-5",
    availableModels: () => MODELS,
    setModel: vi.fn(async (m) => { calls.push(`setModel:${m.ref}`); return true; }),
    currentThinking: () => "medium",
    setThinking: vi.fn((level) => { calls.push(`setThinking:${level}`); return level; }),
    requestReload: vi.fn(() => { calls.push("reload"); return "now" as const; }),
    interrupt: vi.fn(() => { calls.push("interrupt"); return true; }),
    ...overrides,
  };
  return Object.assign(env, { calls });
}

describe("control message detection and routing", () => {
  it("treats only a leading ! as a control message", () => {
    expect(isControlMessage("!status")).toBe(true);
    expect(isControlMessage("  !!")).toBe(true);
    expect(isControlMessage("status !")).toBe(false);
    expect(isControlMessage("hello!")).toBe(false);
  });

  it("rejects unmatched ! messages with an error instead of passing them through", async () => {
    const env = makeEnv();
    for (const text of ["!bogus", "!", "!!!", "!/reload", "!important note"]) {
      const reply = await runControlMessage(text, env);
      expect(reply).toMatch(/^❌ Unknown command/);
      expect(reply).toContain("!help");
    }
    expect(env.calls).toEqual([]);
  });

  it("matches command names case-insensitively", async () => {
    expect(await runControlMessage("!STATUS", makeEnv())).toContain("idle");
  });

  it("converts a throwing command into an error reply", async () => {
    const env = makeEnv({ statusLines: () => { throw new Error("boom"); } });
    expect(await runControlMessage("!status", env)).toBe("❌ `!status` failed: boom");
  });
});

describe("!help", () => {
  it("is generated from the registry, so new commands appear automatically", async () => {
    const registry = [
      ...CONTROL_COMMANDS,
      { name: "extra", usage: "!extra <x>", description: "A newly added command", run: () => "ok" },
    ];
    const reply = await runControlMessage("!help", makeEnv(), registry);
    for (const command of registry) expect(reply).toContain(command.usage);
    expect(reply).toContain("A newly added command");
    expect(reply).toContain("!!");
  });
});

describe("!!", () => {
  it("interrupts a running turn and reports when idle", async () => {
    const env = makeEnv();
    expect(await runControlMessage("!!", env)).toBe("🛑 Interrupting…");
    expect(env.calls).toEqual(["interrupt"]);
    const idle = makeEnv({ interrupt: () => false });
    expect(await runControlMessage("!!", idle)).toBe("Nothing is running.");
  });
});

describe("!model", () => {
  it("shows the current model", async () => {
    expect(await runControlMessage("!model", makeEnv())).toBe("Model: anthropic/claude-sonnet-5-5");
  });

  it("lists models, marks the current one, and supports a filter", async () => {
    const all = await runControlMessage("!model list", makeEnv());
    expect(all).toContain("▶ anthropic/claude-sonnet-5-5 (Claude Sonnet 5.5)");
    expect(all).toContain("• openai/gpt-5");
    const filtered = await runControlMessage("!model list opus", makeEnv());
    expect(filtered).toContain("claude-opus-5-5");
    expect(filtered).not.toContain("gpt-5");
    expect(await runControlMessage("!model list zzz", makeEnv())).toBe("No models match `zzz`.");
  });

  it("truncates very long lists within Discord's message limit", async () => {
    const many = Array.from({ length: 400 }, (_, i): ControlModel => ({
      ref: `p/model-${i}`, provider: "p", id: `model-${i}`,
    }));
    const reply = await runControlMessage("!model list", makeEnv({ availableModels: () => many }));
    expect(reply.length).toBeLessThanOrEqual(1800);
    expect(reply).toMatch(/…and \d+ more/);
  });

  it("switches by unique partial name", async () => {
    const env = makeEnv();
    expect(await runControlMessage("!model opus", env)).toBe("✅ Model set to anthropic/claude-opus-5-5 for this session.");
    expect(env.calls).toEqual(["setModel:anthropic/claude-opus-5-5"]);
  });

  it("reports ambiguity instead of guessing", async () => {
    const env = makeEnv();
    const reply = await runControlMessage("!model gpt-5", env);
    expect(reply).toContain("matches 2 models");
    expect(reply).toContain("openai/gpt-5");
    expect(reply).toContain("azure/gpt-5");
    expect(env.calls).toEqual([]);
    expect(await runControlMessage("!model azure/gpt-5", env)).toContain("✅");
  });

  it("reports unknown models, same-model requests, auth failures, and busy state", async () => {
    expect(await runControlMessage("!model nothing", makeEnv())).toMatch(/^❌ No model matches/);
    expect(await runControlMessage("!model sonnet", makeEnv())).toBe("Already using anthropic/claude-sonnet-5-5.");
    const noAuth = makeEnv({ setModel: async () => false });
    expect(await runControlMessage("!model opus", noAuth)).toContain("authentication is not configured for anthropic");
    const busy = makeEnv({ isBusy: () => true });
    expect(await runControlMessage("!model opus", busy)).toContain("busy");
    expect(busy.calls).toEqual([]);
    // Read-only forms stay available while busy.
    expect(await runControlMessage("!model", busy)).toContain("Model:");
  });
});

describe("!thinking", () => {
  it("shows, sets, validates, and reports clamping", async () => {
    expect(await runControlMessage("!thinking", makeEnv())).toBe("Thinking level: medium");
    const env = makeEnv();
    expect(await runControlMessage("!thinking HIGH", env)).toBe("✅ Thinking level set to high.");
    expect(env.calls).toEqual(["setThinking:high"]);
    expect(await runControlMessage("!thinking loud", env)).toMatch(/^❌ Unknown thinking level/);
    const clamped = makeEnv({ setThinking: () => "high" });
    expect(await runControlMessage("!thinking max", clamped)).toContain("max is not supported");
    expect(await runControlMessage("!thinking low", makeEnv({ isBusy: () => true }))).toContain("busy");
  });
});

describe("!reload and !status", () => {
  it("distinguishes immediate and queued reloads", async () => {
    expect(await runControlMessage("!reload", makeEnv())).toBe("🔄 Reloading…");
    const queued = makeEnv({ requestReload: () => "queued" });
    const reply = await runControlMessage("!reload", queued);
    expect(reply).toContain("queued");
    // The interrupt hint must be rendered, not left as a template placeholder.
    expect(reply).toContain("`!!`");
    expect(reply).not.toContain("${");
  });

  it("returns status lines", async () => {
    expect(await runControlMessage("!status", makeEnv())).toBe("**Model:** anthropic/claude-sonnet-5-5\n**State:** idle");
  });
});

describe("resolveModel", () => {
  it("prefers an exact reference, then an exact id, then a unique partial", () => {
    expect(resolveModel(MODELS, "OPENAI/GPT-5")).toEqual({ model: MODELS[2] });
    expect(resolveModel(MODELS, "claude-opus-5-5")).toEqual({ model: MODELS[1] });
    expect(resolveModel(MODELS, "sonnet")).toEqual({ model: MODELS[0] });
    expect(resolveModel(MODELS, "")).toHaveProperty("error");
  });
});

describe("slash-prefixed registry (web UI)", () => {
  const WEB = createControlCommands({ prefix: "/", interrupt: "stop", include: ["help", "model", "thinking", "reload", "interrupt"] });
  const run = (text: string, env = makeEnv()) => runControlMessage(text, env, WEB, "/");

  it("recognises only a plain command word right after the slash", () => {
    expect(isControlMessage("/model", "/")).toBe(true);
    expect(isControlMessage("/thinking high", "/")).toBe(true);
    expect(isControlMessage("/home/me/file.txt is broken", "/")).toBe(false);
    expect(isControlMessage("/ model", "/")).toBe(false);
    expect(isControlMessage(" /model", "/")).toBe(false);
    expect(isControlMessage("see /model", "/")).toBe(false);
    expect(isControlMessage("//comment", "/")).toBe(false);
    expect(isControlMessage("/1abc", "/")).toBe(false);
  });

  it("uses the slash prefix in usage, help and hints, and omits excluded commands", async () => {
    const help = await run("/help");
    expect(help).toContain("`/model [list [filter]|<name>]`");
    expect(help).toContain("`/stop`");
    expect(help).not.toContain("!");
    expect(help).not.toContain("/status");
    expect(await run("/status")).toContain("Unknown command `/status`");
    expect(await run("/reload", makeEnv({ requestReload: () => "queued" }))).toContain("`/stop`");
  });

  it("runs commands through the same environment", async () => {
    const env = makeEnv();
    expect(await run("/model opus", env)).toContain("opus");
    expect(await run("/thinking high", env)).toContain("high");
    expect(await run("/stop", env)).toBe("🛑 Interrupting…");
    expect(env.calls).toEqual(["setModel:anthropic/claude-opus-5-5", "setThinking:high", "interrupt"]);
    expect(await run("/stop", makeEnv({ interrupt: () => false }))).toBe("Nothing is running.");
  });

  it("offers compact only to transports that ask for it, and never compacts a busy agent", async () => {
    // Discord's default registry does not include it.
    expect(createControlCommands().map((c) => c.name)).not.toContain("compact");
    const withCompact = createControlCommands({ prefix: "/", interrupt: "stop", include: ["help", "compact", "interrupt"] });
    const runCompact = (text: string, env: ControlEnv) => runControlMessage(text, env, withCompact, "/");
    expect(await runCompact("/help", makeEnv())).toContain("`/compact [instructions]`");

    const seen: Array<string | undefined> = [];
    const env = makeEnv({ compact: (instructions) => { seen.push(instructions); return "started"; } });
    expect(await runCompact("/compact", env)).toContain("Compacting");
    expect(await runCompact("/compact  keep the schema decisions ", env)).toContain("Compacting");
    expect(seen).toEqual([undefined, "keep the schema decisions"]);

    const busy = makeEnv({ compact: () => "busy" });
    expect(await runCompact("/compact", busy)).toContain("`/stop`");
    expect(await runCompact("/compact", makeEnv())).toBe("Compaction is not available here.");
  });

  it("refuses model and thinking changes while busy", async () => {
    const env = makeEnv({ isBusy: () => true });
    expect(await run("/model opus", env)).toMatch(/busy|running/i);
    expect(env.calls).toEqual([]);
  });
});
