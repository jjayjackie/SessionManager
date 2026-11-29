import { clip } from "../../shared/format";

/**
 * Lightweight SKILL.md YAML frontmatter parser and URL redaction helper.
 * Extracts only non-sensitive display metadata (`name`, `description`, `disable-model-invocation`).
 */

export interface SkillFrontmatter {
  name: string;
  description: string;
  disableModelInvocation: boolean;
}

function unquoteYaml(raw: string): string {
  const trimmed = raw.trim();
  if ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'"))) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

export function parseSkillFrontmatter(markdown: string): SkillFrontmatter {
  const result: SkillFrontmatter = { name: "", description: "", disableModelInvocation: false };
  const match = /^\s*---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(markdown);
  if (!match) return result;
  const lines = match[1].split(/\r?\n/);

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const kv = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(line);
    if (!kv) continue;
    const key = kv[1].toLowerCase();
    let value = kv[2].trim();

    if (value === ">" || value === ">-" || value === "|" || value === "|-") {
      const folded = value.startsWith(">");
      const block: string[] = [];
      while (i + 1 < lines.length) {
        const next = lines[i + 1];
        if (next.trim() === "" || /^\s+/.test(next)) {
          block.push(next.trim());
          i += 1;
        } else {
          break;
        }
      }
      value = folded ? block.filter(Boolean).join(" ") : block.join("\n").trim();
    } else {
      value = unquoteYaml(value);
    }

    if (key === "name" && value) result.name = clip(value, 160);
    else if (key === "description" && value) result.description = clip(value, 400);
    else if (key === "disable-model-invocation") result.disableModelInvocation = value.toLowerCase() === "true";
  }

  return result;
}

/** Strips credentials, query parameters, and fragments from HTTP(S) MCP endpoints before sending to client. */
export function redactEndpoint(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:" && parsed.protocol !== "ws:" && parsed.protocol !== "wss:") {
      return "";
    }
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return "";
  }
}

/** Formats an MCP command safely (executable name + non-flag arg count, never exposing secret flag values). */
export function formatCommandSummary(command: string, args?: unknown): string {
  const cmd = command.trim();
  if (!cmd) return "";
  if (!Array.isArray(args) || args.length === 0) return cmd;
  const safeArgs: string[] = [];
  let skipNext = false;
  for (const raw of args) {
    if (typeof raw !== "string") continue;
    const item = raw.trim();
    if (!item) continue;
    if (skipNext) {
      safeArgs.push("[redacted]");
      skipNext = false;
      continue;
    }
    if (/^--?[A-Za-z0-9_-]*(key|token|secret|pass|auth|bearer|cookie|cred)/i.test(item)) {
      if (item.includes("=")) {
        safeArgs.push(`${item.slice(0, item.indexOf("=") + 1)}[redacted]`);
      } else {
        safeArgs.push(item);
        skipNext = true;
      }
      continue;
    }
    if (item.includes("=") && /(key|token|secret|pass|auth|bearer)/i.test(item.slice(0, item.indexOf("=")))) {
      safeArgs.push(`${item.slice(0, item.indexOf("=") + 1)}[redacted]`);
      continue;
    }
    safeArgs.push(item);
  }
  return clip([cmd, ...safeArgs].join(" "), 200);
}
