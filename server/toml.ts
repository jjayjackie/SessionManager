/**
 * Zero-dependency TOML reader and comment-preserving surgical updater for Codex `config.toml`.
 * Supports standard tables `[a.b."c@d"]`, array-of-tables `[[skills.config]]`, dotted keys,
 * basic/literal strings, booleans, numbers, arrays (single/multi-line), inline tables, and
 * full/inline comments. Refuses corrupt syntax with `TomlSyntaxError` so malformed configs
 * are never overwritten.
 */

export class TomlSyntaxError extends Error {
  constructor(message: string, readonly line?: number) {
    super(line !== undefined ? `${message} (line ${line})` : message);
    this.name = "TomlSyntaxError";
  }
}

export type TomlValue = string | number | boolean | TomlValue[] | { [key: string]: TomlValue };
export type TomlTable = { [key: string]: TomlValue };

const BARE_KEY = /^[A-Za-z0-9_-]+$/;

/** Formats a single TOML key segment, quoting when required. */
export function formatTomlKeySegment(segment: string): string {
  if (BARE_KEY.test(segment)) return segment;
  return JSON.stringify(segment);
}

/** Formats a TOML dotted path like `["plugins", "foo@bar"]` -> `plugins."foo@bar"`. */
export function formatTomlPath(segments: readonly string[]): string {
  return segments.map(formatTomlKeySegment).join(".");
}

/** Strips a `# ...` comment outside of single/double quotes. */
function stripInlineComment(line: string): string {
  let inDouble = false;
  let inSingle = false;
  let escaped = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (inDouble) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inDouble = false;
      }
      continue;
    }
    if (inSingle) {
      if (ch === "'") inSingle = false;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
    } else if (ch === "'") {
      inSingle = true;
    } else if (ch === "#") {
      return line.slice(0, i);
    }
  }
  return line;
}

/** Splits a TOML line into code + trailing whitespace/comment so edits preserve inline comments. */
function splitTrailingComment(line: string): { code: string; trailing: string } {
  const codeWithSpace = stripInlineComment(line);
  const code = codeWithSpace.trimEnd();
  const trailing = line.slice(code.length);
  return { code, trailing };
}

function unescapeBasicString(raw: string, lineNo?: number): string {
  let out = "";
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (ch !== "\\") {
      out += ch;
      continue;
    }
    if (i + 1 >= raw.length) throw new TomlSyntaxError("Unterminated escape sequence", lineNo);
    const next = raw[++i];
    switch (next) {
      case '"':
        out += '"';
        break;
      case "\\":
        out += "\\";
        break;
      case "b":
        out += "\b";
        break;
      case "f":
        out += "\f";
        break;
      case "n":
        out += "\n";
        break;
      case "r":
        out += "\r";
        break;
      case "t":
        out += "\t";
        break;
      case "u": {
        const hex = raw.slice(i + 1, i + 5);
        if (!/^[0-9a-fA-F]{4}$/.test(hex)) throw new TomlSyntaxError(`Invalid unicode escape \\u${hex}`, lineNo);
        out += String.fromCharCode(parseInt(hex, 16));
        i += 4;
        break;
      }
      case "U": {
        const hex = raw.slice(i + 1, i + 9);
        if (!/^[0-9a-fA-F]{8}$/.test(hex)) throw new TomlSyntaxError(`Invalid unicode escape \\U${hex}`, lineNo);
        out += String.fromCodePoint(parseInt(hex, 16));
        i += 8;
        break;
      }
      default:
        throw new TomlSyntaxError(`Unknown escape \\${next}`, lineNo);
    }
  }
  return out;
}

/** Parses a dotted TOML key path such as `mcp_servers."my.server"` into string segments. */
export function parseTomlKeyPath(raw: string, lineNo?: number): string[] {
  const segments: string[] = [];
  let i = 0;
  const n = raw.length;
  const skipWs = () => {
    while (i < n && (raw[i] === " " || raw[i] === "\t")) i += 1;
  };
  skipWs();
  if (i >= n) throw new TomlSyntaxError("Empty key path", lineNo);

  while (i < n) {
    skipWs();
    if (i >= n) throw new TomlSyntaxError("Trailing dot in key path", lineNo);
    const ch = raw[i];
    if (ch === '"') {
      i += 1;
      const start = i;
      let escaped = false;
      while (i < n) {
        const c = raw[i];
        if (escaped) {
          escaped = false;
        } else if (c === "\\") {
          escaped = true;
        } else if (c === '"') {
          break;
        }
        i += 1;
      }
      if (i >= n || raw[i] !== '"') throw new TomlSyntaxError("Unterminated quoted key", lineNo);
      segments.push(unescapeBasicString(raw.slice(start, i), lineNo));
      i += 1;
    } else if (ch === "'") {
      i += 1;
      const start = i;
      while (i < n && raw[i] !== "'") i += 1;
      if (i >= n || raw[i] !== "'") throw new TomlSyntaxError("Unterminated literal key", lineNo);
      segments.push(raw.slice(start, i));
      i += 1;
    } else {
      const start = i;
      while (i < n && /[A-Za-z0-9_-]/.test(raw[i])) i += 1;
      if (i === start) throw new TomlSyntaxError(`Invalid key character '${raw[i]}'`, lineNo);
      segments.push(raw.slice(start, i));
    }
    skipWs();
    if (i < n) {
      if (raw[i] !== ".") throw new TomlSyntaxError(`Expected '.' in key path, found '${raw[i]}'`, lineNo);
      i += 1;
    }
  }
  return segments;
}

/** Finds the first `=` at top level (outside quotes). */
function findAssignmentEquals(line: string): number {
  let inDouble = false;
  let inSingle = false;
  let escaped = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (inDouble) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inDouble = false;
      continue;
    }
    if (inSingle) {
      if (ch === "'") inSingle = false;
      continue;
    }
    if (ch === '"') inDouble = true;
    else if (ch === "'") inSingle = true;
    else if (ch === "=") return i;
  }
  return -1;
}

/** Counts unclosed brackets/braces outside quotes to support multi-line arrays/inline tables. */
function delimiterBalance(text: string): { brackets: number; braces: number; inDouble: boolean; inSingle: boolean } {
  let brackets = 0;
  let braces = 0;
  let inDouble = false;
  let inSingle = false;
  let escaped = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (inDouble) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inDouble = false;
      continue;
    }
    if (inSingle) {
      if (ch === "'") inSingle = false;
      continue;
    }
    if (ch === '"') inDouble = true;
    else if (ch === "'") inSingle = true;
    else if (ch === "#") {
      while (i < text.length && text[i] !== "\n") i += 1;
    } else if (ch === "[") brackets += 1;
    else if (ch === "]") brackets -= 1;
    else if (ch === "{") braces += 1;
    else if (ch === "}") braces -= 1;
  }
  return { brackets, braces, inDouble, inSingle };
}

function splitTopLevelCommas(text: string, lineNo?: number): string[] {
  const parts: string[] = [];
  let start = 0;
  let brackets = 0;
  let braces = 0;
  let inDouble = false;
  let inSingle = false;
  let escaped = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (inDouble) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inDouble = false;
      continue;
    }
    if (inSingle) {
      if (ch === "'") inSingle = false;
      continue;
    }
    if (ch === '"') inDouble = true;
    else if (ch === "'") inSingle = true;
    else if (ch === "#") {
      while (i < text.length && text[i] !== "\n") i += 1;
    } else if (ch === "[") brackets += 1;
    else if (ch === "]") brackets -= 1;
    else if (ch === "{") braces += 1;
    else if (ch === "}") braces -= 1;
    else if (ch === "," && brackets === 0 && braces === 0) {
      parts.push(text.slice(start, i));
      start = i + 1;
    }
  }
  if (inDouble || inSingle || brackets !== 0 || braces !== 0) {
    throw new TomlSyntaxError("Unclosed string or delimiter in value", lineNo);
  }
  parts.push(text.slice(start));
  return parts;
}

function stripAllLineComments(text: string): string {
  return text
    .split(/\r?\n/)
    .map((line) => stripInlineComment(line))
    .join("\n");
}

function parseTomlValue(rawInput: string, lineNo?: number): TomlValue {
  const raw = rawInput.trim();
  if (!raw) throw new TomlSyntaxError("Missing value", lineNo);

  if (raw === "true") return true;
  if (raw === "false") return false;

  // Triple-quoted strings
  if (raw.startsWith('"""') && raw.endsWith('"""') && raw.length >= 6) {
    const inner = raw.slice(3, -3).replace(/^\r?\n/, "");
    return unescapeBasicString(inner, lineNo);
  }
  if (raw.startsWith("'''") && raw.endsWith("'''") && raw.length >= 6) {
    return raw.slice(3, -3).replace(/^\r?\n/, "");
  }

  // Basic string
  if (raw.startsWith('"')) {
    if (!raw.endsWith('"') || raw.length < 2) throw new TomlSyntaxError("Unterminated basic string", lineNo);
    // Ensure closing quote isn't escaped
    let backslashes = 0;
    for (let i = raw.length - 2; i >= 1 && raw[i] === "\\"; i -= 1) backslashes += 1;
    if (backslashes % 2 === 1) throw new TomlSyntaxError("Unterminated basic string", lineNo);
    return unescapeBasicString(raw.slice(1, -1), lineNo);
  }

  // Literal string
  if (raw.startsWith("'")) {
    if (!raw.endsWith("'") || raw.length < 2) throw new TomlSyntaxError("Unterminated literal string", lineNo);
    return raw.slice(1, -1);
  }

  // Array
  if (raw.startsWith("[")) {
    if (!raw.endsWith("]")) throw new TomlSyntaxError("Unterminated array", lineNo);
    const inner = stripAllLineComments(raw.slice(1, -1)).trim();
    if (!inner) return [];
    const elements = splitTopLevelCommas(inner, lineNo);
    const out: TomlValue[] = [];
    for (let i = 0; i < elements.length; i += 1) {
      const piece = elements[i].trim();
      if (!piece) {
        // Trailing comma is valid in TOML arrays.
        if (i === elements.length - 1) continue;
        throw new TomlSyntaxError("Empty element in array", lineNo);
      }
      out.push(parseTomlValue(piece, lineNo));
    }
    return out;
  }

  // Inline table
  if (raw.startsWith("{")) {
    if (!raw.endsWith("}")) throw new TomlSyntaxError("Unterminated inline table", lineNo);
    const inner = raw.slice(1, -1).trim();
    const out: TomlTable = {};
    if (!inner) return out;
    const entries = splitTopLevelCommas(inner, lineNo);
    for (let i = 0; i < entries.length; i += 1) {
      const entry = entries[i].trim();
      if (!entry) {
        if (i === entries.length - 1) continue;
        throw new TomlSyntaxError("Empty entry in inline table", lineNo);
      }
      const eq = findAssignmentEquals(entry);
      if (eq < 0) throw new TomlSyntaxError("Missing '=' in inline table entry", lineNo);
      const path = parseTomlKeyPath(entry.slice(0, eq), lineNo);
      const val = parseTomlValue(entry.slice(eq + 1), lineNo);
      assignNested(out, path, val, lineNo);
    }
    return out;
  }

  // Numbers (int/float with optional underscores, hex/oct/bin)
  const cleanedNum = raw.replace(/_/g, "");
  if (/^[+-]?(?:0x[0-9a-fA-F]+|0o[0-7]+|0b[01]+|\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)$/.test(cleanedNum)) {
    const num = Number(cleanedNum);
    if (!Number.isNaN(num)) return num;
  }

  // Dates/times (stored as string)
  if (/^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})?)?$/.test(raw)) {
    return raw;
  }

  throw new TomlSyntaxError(`Invalid TOML value: ${raw.slice(0, 40)}`, lineNo);
}

function isPlainTable(value: unknown): value is TomlTable {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function assignNested(target: TomlTable, path: string[], value: TomlValue, lineNo?: number): void {
  let cursor = target;
  for (let i = 0; i < path.length - 1; i += 1) {
    const key = path[i];
    if (key === "__proto__" || key === "constructor" || key === "prototype") {
      throw new TomlSyntaxError(`Forbidden key '${key}'`, lineNo);
    }
    const existing = cursor[key];
    if (existing === undefined) {
      const child: TomlTable = {};
      cursor[key] = child;
      cursor = child;
    } else if (isPlainTable(existing)) {
      cursor = existing;
    } else if (Array.isArray(existing) && existing.length > 0 && isPlainTable(existing[existing.length - 1])) {
      cursor = existing[existing.length - 1] as TomlTable;
    } else {
      throw new TomlSyntaxError(`Key '${key}' is not a table`, lineNo);
    }
  }
  const leaf = path[path.length - 1];
  if (leaf === "__proto__" || leaf === "constructor" || leaf === "prototype") {
    throw new TomlSyntaxError(`Forbidden key '${leaf}'`, lineNo);
  }
  cursor[leaf] = value;
}

function navigateTable(root: TomlTable, path: string[], isArray: boolean, lineNo?: number): TomlTable {
  let cursor = root;
  for (let i = 0; i < path.length; i += 1) {
    const key = path[i];
    if (key === "__proto__" || key === "constructor" || key === "prototype") {
      throw new TomlSyntaxError(`Forbidden key '${key}'`, lineNo);
    }
    const isLast = i === path.length - 1;
    const existing = cursor[key];
    if (isLast && isArray) {
      const nextTable: TomlTable = {};
      if (existing === undefined) {
        cursor[key] = [nextTable];
      } else if (Array.isArray(existing)) {
        existing.push(nextTable);
      } else {
        throw new TomlSyntaxError(`Cannot redefine '${key}' as array of tables`, lineNo);
      }
      return nextTable;
    }
    if (existing === undefined) {
      const child: TomlTable = {};
      cursor[key] = child;
      cursor = child;
    } else if (isPlainTable(existing)) {
      cursor = existing;
    } else if (Array.isArray(existing) && existing.length > 0 && isPlainTable(existing[existing.length - 1])) {
      cursor = existing[existing.length - 1] as TomlTable;
    } else {
      throw new TomlSyntaxError(`Key '${key}' is not a table`, lineNo);
    }
  }
  return cursor;
}

interface ParsedHeader {
  isArray: boolean;
  path: string[];
}

function parseHeaderLine(trimmed: string, lineNo?: number): ParsedHeader | null {
  if (!trimmed.startsWith("[")) return null;
  if (trimmed.startsWith("[[")) {
    if (!trimmed.endsWith("]]")) throw new TomlSyntaxError("Invalid array-of-tables header", lineNo);
    const inner = trimmed.slice(2, -2).trim();
    return { isArray: true, path: parseTomlKeyPath(inner, lineNo) };
  }
  if (!trimmed.endsWith("]")) throw new TomlSyntaxError("Invalid table header", lineNo);
  const inner = trimmed.slice(1, -1).trim();
  return { isArray: false, path: parseTomlKeyPath(inner, lineNo) };
}

/** Parses a TOML document into a plain JS object tree, throwing `TomlSyntaxError` on invalid input. */
export function parseToml(source: string): TomlTable {
  const root: TomlTable = {};
  let current: TomlTable = root;
  const lines = source.split(/\r?\n/);

  for (let i = 0; i < lines.length; i += 1) {
    const lineNo = i + 1;
    const stripped = stripInlineComment(lines[i]).trim();
    if (!stripped) continue;

    if (stripped.startsWith("[")) {
      const header = parseHeaderLine(stripped, lineNo);
      if (!header) throw new TomlSyntaxError("Malformed table header", lineNo);
      current = navigateTable(root, header.path, header.isArray, lineNo);
      continue;
    }

    const eq = findAssignmentEquals(stripped);
    if (eq < 0) throw new TomlSyntaxError(`Expected '=' in assignment: ${stripped.slice(0, 40)}`, lineNo);
    const keyPath = parseTomlKeyPath(stripped.slice(0, eq), lineNo);
    let valueText = stripped.slice(eq + 1).trim();

    // Handle multi-line arrays / inline tables / triple-quoted strings.
    const tripleDouble = valueText.startsWith('"""') && !(valueText.length >= 6 && valueText.endsWith('"""'));
    const tripleSingle = valueText.startsWith("'''") && !(valueText.length >= 6 && valueText.endsWith("'''"));
    if (tripleDouble || tripleSingle) {
      const delim = tripleDouble ? '"""' : "'''";
      let closed = false;
      while (i + 1 < lines.length) {
        i += 1;
        valueText += `\n${lines[i]}`;
        if (lines[i].trimEnd().endsWith(delim)) {
          closed = true;
          break;
        }
      }
      if (!closed) throw new TomlSyntaxError("Unterminated multi-line string", lineNo);
    } else {
      let bal = delimiterBalance(valueText);
      while ((bal.brackets > 0 || bal.braces > 0) && !bal.inDouble && !bal.inSingle && i + 1 < lines.length) {
        i += 1;
        valueText += `\n${stripInlineComment(lines[i])}`;
        bal = delimiterBalance(valueText);
      }
      if (bal.brackets !== 0 || bal.braces !== 0 || bal.inDouble || bal.inSingle) {
        throw new TomlSyntaxError("Unclosed bracket, brace, or string", lineNo);
      }
    }

    const val = parseTomlValue(valueText, lineNo);
    assignNested(current, keyPath, val, lineNo);
  }

  return root;
}

function samePath(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((seg, idx) => seg === b[idx]);
}

interface SectionRange {
  headerLine: number;
  endLine: number; // exclusive
  isArray: boolean;
  path: string[];
}

function scanSections(lines: string[]): SectionRange[] {
  const sections: SectionRange[] = [];
  let inMultiline = 0;
  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = stripInlineComment(lines[i]).trim();
    if (!trimmed) continue;
    if (inMultiline > 0) {
      const bal = delimiterBalance(trimmed);
      inMultiline = Math.max(0, inMultiline + bal.brackets + bal.braces);
      continue;
    }
    if (trimmed.startsWith("[")) {
      const header = parseHeaderLine(trimmed, i + 1);
      if (header) {
        if (sections.length > 0) sections[sections.length - 1].endLine = i;
        sections.push({ headerLine: i, endLine: lines.length, isArray: header.isArray, path: header.path });
      }
      continue;
    }
    const eq = findAssignmentEquals(trimmed);
    if (eq >= 0) {
      const bal = delimiterBalance(trimmed.slice(eq + 1));
      if (bal.brackets > 0 || bal.braces > 0) inMultiline = bal.brackets + bal.braces;
    }
  }
  return sections;
}

function detectEol(source: string): string {
  return source.includes("\r\n") ? "\r\n" : "\n";
}

function updateOrInsertKeyInSection(lines: string[], section: SectionRange, key: string, valueLiteral: string): boolean {
  let lastContentLine = section.headerLine;
  for (let i = section.headerLine + 1; i < section.endLine; i += 1) {
    const { code, trailing } = splitTrailingComment(lines[i]);
    const trimmed = code.trim();
    if (!trimmed) continue;
    lastContentLine = i;
    const eq = findAssignmentEquals(trimmed);
    if (eq < 0) continue;
    let keyPath: string[];
    try {
      keyPath = parseTomlKeyPath(trimmed.slice(0, eq), i + 1);
    } catch {
      continue;
    }
    if (keyPath.length === 1 && keyPath[0] === key) {
      const indent = /^(\s*)/.exec(lines[i])?.[1] ?? "";
      lines[i] = `${indent}${formatTomlKeySegment(key)} = ${valueLiteral}${trailing}`;
      return true;
    }
  }
  lines.splice(lastContentLine + 1, 0, `${formatTomlKeySegment(key)} = ${valueLiteral}`);
  return true;
}

/**
 * Surgically updates or inserts a boolean key inside `[a.b."c"]` while preserving all comments,
 * blank lines, unrelated keys, and root-level scalar placement.
 */
export function upsertTomlTableBoolean(source: string, headerPath: readonly string[], key: string, value: boolean): string {
  // Validate existing syntax before mutating so corrupt files are never overwritten.
  if (source.trim()) parseToml(source);
  const eol = detectEol(source);
  const hadTrailingNewline = source.length === 0 || source.endsWith("\n");
  const lines = source.length === 0 ? [] : source.replace(/\r?\n$/, "").split(/\r?\n/);
  const sections = scanSections(lines);
  const existing = sections.find((sec) => !sec.isArray && samePath(sec.path, headerPath));

  if (existing) {
    updateOrInsertKeyInSection(lines, existing, key, value ? "true" : "false");
    return `${lines.join(eol)}${hadTrailingNewline ? eol : ""}`;
  }

  // Append new section at EOF (never above root-level scalar keys).
  if (lines.length > 0 && lines[lines.length - 1].trim() !== "") lines.push("");
  lines.push(`[${formatTomlPath(headerPath)}]`);
  lines.push(`${formatTomlKeySegment(key)} = ${value ? "true" : "false"}`);
  return `${lines.join(eol)}${eol}`;
}

function normalizeSkillPath(p: string): string {
  return p.trim().replace(/\\/g, "/").replace(/\/+$/, "");
}

/**
 * Surgically updates an existing `[[skills.config]]` block matching `path` or `name`, or appends
 * a new block at EOF. Preserves all comments and other TOML sections.
 */
export function upsertCodexSkillConfig(
  source: string,
  match: { path?: string; name?: string },
  enabled: boolean,
): string {
  if (source.trim()) parseToml(source);
  const eol = detectEol(source);
  const hadTrailingNewline = source.length === 0 || source.endsWith("\n");
  const lines = source.length === 0 ? [] : source.replace(/\r?\n$/, "").split(/\r?\n/);
  const sections = scanSections(lines);
  const normTargetPath = match.path ? normalizeSkillPath(match.path) : "";

  // Check matching [[skills.config]] entries from last to first (last matching rule wins in Codex).
  let matchedSection: SectionRange | null = null;
  for (let idx = sections.length - 1; idx >= 0; idx -= 1) {
    const sec = sections[idx];
    if (!sec.isArray || !samePath(sec.path, ["skills", "config"])) continue;
    const blockSource = lines.slice(sec.headerLine + 1, sec.endLine).join("\n");
    let blockTable: TomlTable;
    try {
      blockTable = parseToml(blockSource);
    } catch {
      continue;
    }
    const blockPath = typeof blockTable.path === "string" ? normalizeSkillPath(blockTable.path) : "";
    const blockName = typeof blockTable.name === "string" ? blockTable.name.trim() : "";
    if ((normTargetPath && blockPath && blockPath === normTargetPath) || (match.name && blockName && blockName === match.name)) {
      matchedSection = sec;
      break;
    }
  }

  if (matchedSection) {
    updateOrInsertKeyInSection(lines, matchedSection, "enabled", enabled ? "true" : "false");
    return `${lines.join(eol)}${hadTrailingNewline ? eol : ""}`;
  }

  if (lines.length > 0 && lines[lines.length - 1].trim() !== "") lines.push("");
  lines.push("[[skills.config]]");
  if (match.path) lines.push(`path = ${JSON.stringify(match.path)}`);
  else if (match.name) lines.push(`name = ${JSON.stringify(match.name)}`);
  lines.push(`enabled = ${enabled ? "true" : "false"}`);
  return `${lines.join(eol)}${eol}`;
}
