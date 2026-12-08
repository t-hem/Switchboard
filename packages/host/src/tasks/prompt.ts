import path from "node:path";
import type { TaskRequest } from "./intake.js";

// Only startup options with a known single operand are admitted for managed
// prompts. In particular a subcommand or print flag could change CLI modes.
const options = {
  codex: ["--model", "-m", "--profile"],
  claude: ["--model", "--agent"],
  vibe: ["--agent"],
  pi: ["--model", "--provider", "--thinking"],
} as const;

export type PromptHarness = keyof typeof options;

export function promptHarness(command: string, args: string[]): PromptHarness | undefined {
  const name = path.basename(command);
  if (!Object.hasOwn(options, name)) return undefined;
  const flags: readonly string[] = options[name as PromptHarness];
  for (let i = 0; i < args.length; i += 2) {
    const value = args[i + 1];
    if (!flags.includes(args[i]!) || !value || value.startsWith("-") || value.includes("\0")) return undefined;
  }
  return name as PromptHarness;
}

export function initialPrompt(request: TaskRequest): string {
  return JSON.stringify({ instructions: request.instructions, context: request.context ?? {} });
}
