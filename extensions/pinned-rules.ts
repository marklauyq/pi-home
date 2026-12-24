/**
 * Pinned Rules
 *
 * Injects a short "pinned rules" system message into EVERY model request,
 * positioned immediately before the user's latest message. Because the
 * `context` hook is non-destructive (the injection is never persisted to the
 * session), the rules are re-read fresh on every single LLM call — sitting on
 * top of the cached prefix instead of inside it. The cache breaks from the
 * insertion point onward, which is intentional: the rules stay hot and can
 * never age out or get compacted away.
 *
 * Rules live in `extensions/pinned-rules.json`. The injected message is
 * hard-capped at MAX_PINNED_TOKENS (pi's chars/4 estimator, conservative);
 * any mutation that would exceed the cap is rejected with an error so the
 * rules must be trimmed instead of grown unbounded.
 *
 * Commands (user):
 *   /pin-rules            list rules + token usage
 *   /pin-rules add <text>   append a rule (rejected if over the cap)
 *   /pin-rules remove <n> / /pin-rules rm <n>   drop rule n (1-based)
 *
 * Tool (agent): `pin_rules` with { action: "list" | "add" | "remove", ... }
 * — same logic, so the agent manages the rules through the same capped path.
 */

import { readFileSync, statSync, writeFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { estimateTokens, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "@earendil-works/pi-ai";

const CONFIG_PATH = join(dirname(new URL(import.meta.url).pathname), "pinned-rules.json");
const MAX_PINNED_TOKENS = 1000;

interface PinnedRulesConfig {
  rules?: string[];
}

let rules: string[] = [];
let lastMtimeMs = 0;

function loadRules(): void {
  try {
    const stat = statSync(CONFIG_PATH);
    if (stat.mtimeMs === lastMtimeMs) return; // unchanged, keep cached rules
    lastMtimeMs = stat.mtimeMs;
    const parsed = JSON.parse(readFileSync(CONFIG_PATH, "utf8")) as PinnedRulesConfig;
    rules = (Array.isArray(parsed.rules) ? parsed.rules : [])
      .map((r) => String(r).trim())
      .filter((r) => r.length > 0);
  } catch {
    // File missing or unreadable: pin nothing rather than break every request.
    rules = [];
  }
}

function buildPinnedMessage(ruleList: string[]): { role: "system"; content: string; timestamp: number } {
  const body = ruleList.map((r, i) => `${i + 1}. ${r}`).join("\n");
  return {
    role: "system",
    content:
      `<pinned-rules>\n` +
      `These rules are ALWAYS in effect and override anything earlier in the conversation:\n` +
      `${body}\n` +
      `</pinned-rules>`,
    timestamp: Date.now(),
  };
}

/** Token estimate of what the model will actually receive for a candidate rule set. */
function pinnedTokens(ruleList: string[]): number {
  if (ruleList.length === 0) return 0;
  return estimateTokens(buildPinnedMessage(ruleList));
}

/** Persist a new rule set, enforcing the token cap. Returns an error string or null on success. */
function commitRules(next: string[]): string | null {
  const tokens = pinnedTokens(next);
  if (tokens > MAX_PINNED_TOKENS) {
    const over = tokens - MAX_PINNED_TOKENS;
    return (
      `Rejected: pinned rules would be ${tokens} tokens, over the ${MAX_PINNED_TOKENS}-token cap ` +
      `by ${tokens - MAX_PINNED_TOKENS} tokens (~${over * 4} chars). ` +
      `Shorten the new rule, or remove/trim existing rules first (/pin-rules remove <n>).`
    );
  }
  writeFileSync(CONFIG_PATH, JSON.stringify({ rules: next }, null, 2) + "\n");
  // Refresh the cache so the next request picks this up without waiting for an mtime tick.
  lastMtimeMs = statSync(CONFIG_PATH).mtimeMs;
  rules = next;
  return null;
}

function fmtRuleList(ruleList: string[]): string {
  if (ruleList.length === 0) return "No pinned rules.";
  return ruleList.map((r, i) => `${i + 1}. ${r}`).join("\n");
}

function usageLine(ruleList: string[]): string {
  return `Pinned rules: ${ruleList.length} rule(s), ${pinnedTokens(ruleList)}/${MAX_PINNED_TOKENS} tokens.`;
}

/** Shared mutation logic for command + tool. Returns { ok, message }. */
function applyMutation(
  action: "list" | "add" | "remove",
  opts: { rule?: string; index?: number },
): { ok: boolean; message: string } {
  loadRules();
  if (action === "list") {
    return { ok: true, message: `${fmtRuleList(rules)}\n\n${usageLine(rules)}\nConfig: ${CONFIG_PATH}` };
  }
  if (action === "add") {
    const rule = (opts.rule ?? "").trim();
    if (!rule) return { ok: false, message: "add requires a non-empty rule text." };
    const err = commitRules([...rules, rule]);
    if (err) return { ok: false, message: err };
    return { ok: true, message: `Added. ${usageLine(rules)}` };
  }
  // remove
  const idx = opts.index ?? 0;
  if (!Number.isInteger(idx) || idx < 1 || idx > rules.length) {
    return { ok: false, message: `Invalid rule number ${idx}. Expected 1-${rules.length || 0}. Current rules:\n${fmtRuleList(rules)}` };
  }
  const next = rules.filter((_, i) => i !== idx - 1);
  const err = commitRules(next);
  if (err) return { ok: false, message: err }; // should not happen; removal only shrinks
  return { ok: true, message: `Removed rule ${idx}. ${usageLine(rules)}` };
}

export default function (pi: ExtensionAPI) {
  pi.on("session_start", () => {
    loadRules();
  });

  // Fires before every LLM call. event.messages is a deep copy WITHOUT the
  // leading system message; changes are request-local (never persisted).
  pi.on("context", async (event) => {
    loadRules();
    if (rules.length === 0) return;

    // Insert immediately before the user's latest message so the rules sit
    // right on top of the fresh content, not buried in cached history.
    const messages = event.messages;
    let insertAt = messages.length;
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i].role === "user") {
        insertAt = i;
        break;
      }
    }

    return {
      messages: [...messages.slice(0, insertAt), buildPinnedMessage(rules), ...messages.slice(insertAt)],
    };
  });

  pi.registerCommand("pin-rules", {
    description: "Manage pinned rules: /pin-rules [list|add <text>|remove <n>]",
    handler: async (args, ctx) => {
      const trimmed = (args ?? "").trim();
      const [head, ...rest] = trimmed.split(/\s+/);
      const restText = rest.join(" ");
      let result: { ok: boolean; message: string };
      if (!head || head === "list") {
        result = applyMutation("list", {});
      } else if (head === "add") {
        result = applyMutation("add", { rule: restText });
      } else if (head === "remove" || head === "rm") {
        result = applyMutation("remove", { index: Number.parseInt(rest[0] ?? "", 10) });
      } else {
        result = { ok: false, message: `Unknown subcommand "${head}". Use: /pin-rules [list|add <text>|remove <n>]` };
      }
      ctx.ui.notify(result.message, result.ok ? "info" : "error");
    },
  });

  // Agent-facing tool: same capped logic, callable by the agent directly.
  pi.registerTool({
    name: "pin_rules",
    label: "Pinned Rules",
    description:
      "Manage the pinned rules that are re-injected before every user message. " +
      "Actions: list (show rules + token usage), add (append a rule), remove (drop rule by 1-based number). " +
      "Adds that would push the injected message over 1000 tokens are rejected with an error.",
    parameters: Type.Object({
      action: Type.Union([Type.Literal("list"), Type.Literal("add"), Type.Literal("remove")], {
        description: "What to do",
      }),
      rule: Type.Optional(Type.String({ description: "Rule text (required for add)" })),
      index: Type.Optional(Type.Number({ description: "1-based rule number (required for remove)" })),
    }),
    async execute(_toolCallId, params) {
      const result = applyMutation(params.action, { rule: params.rule, index: params.index });
      return {
        content: [{ type: "text", text: result.message }],
        details: { ok: result.ok },
        isError: !result.ok,
      };
    },
  });
}