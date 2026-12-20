// Claude Code hook: report a permission dialog or question to Switchboard, and its answer.
// PermissionRequest fires as the dialog opens (AskUserQuestion's question included);
// the tool's PostToolUse or failure closes it. A refused prompt (Esc or "No") runs no
// hook, so the daemon also sets a report aside on the keystroke that answers it.
// Prints nothing: SessionStart and UserPromptSubmit stdout reaches the model.
import { updateAttention } from "./attention.mjs";

let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => { input += chunk; });
process.stdin.on("end", () => {
  try {
    const event = JSON.parse(input);
    // A subagent's prompt is its own: the main agent's tools must not close it.
    const key = typeof event.agent_id === "string" && event.agent_id ? "agent:" + event.agent_id : "main";
    updateAttention((open) => {
      switch (event.hook_event_name) {
        case "PermissionRequest":
          open[key] = { kind: event.tool_name === "AskUserQuestion" ? "question" : "approval", at: Date.now() };
          break;
        case "Notification":
          if (event.notification_type === "elicitation_dialog") open["elicitation"] = { kind: "question", at: Date.now() };
          else delete open["elicitation"];
          break;
        case "PostToolUse": case "PostToolUseFailure": case "PermissionDenied": case "SubagentStop":
          delete open[key];
          break;
        default: // the turn ended or a new one began: nothing is still being asked
          if (key === "main") for (const k of Object.keys(open)) delete open[k];
          else delete open[key];
      }
    });
  } catch { /* cosmetic */ }
});
