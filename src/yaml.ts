/**
 * Penteract Unity Scene Importer — the small YAML reader Unity's text assets use.
 *
 * A Unity `.unity`, `.prefab` or `.mat` file is not general YAML. It is a sequence of documents tagged with a class id
 * and a file id, each a mapping of `key: value` lines, two spaces of indentation per level, lists of `- key: value`, and
 * inline flow mappings such as `{x: 1, y: 2, z: 3}`. That is the whole grammar this reader accepts, which is why it is
 * forty lines of parsing and not a YAML library: an importer must not execute or expand anything a file says.
 */

export type YamlValue = string | number | boolean | null | YamlValue[] | { [key: string]: YamlValue };

export interface UnityYamlDocument {
  /** The class id from `!u!<class>`. */
  readonly classId: number;
  /** The file id from `&<id>`, or 0 when the document has none. */
  readonly fileId: number;
  readonly body: Record<string, YamlValue>;
}

function scalar(text: string): YamlValue {
  const trimmed = text.trim();
  if (trimmed === "" || trimmed === "~" || trimmed === "null") return null;
  if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
    const inner = trimmed.slice(1, -1).trim();
    const out: Record<string, YamlValue> = {};
    if (!inner) return out;
    for (const part of inner.split(",")) {
      const at = part.indexOf(":");
      if (at < 0) continue;
      out[part.slice(0, at).trim()] = scalar(part.slice(at + 1));
    }
    return out;
  }
  if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
    const inner = trimmed.slice(1, -1).trim();
    return inner ? inner.split(",").map((part) => scalar(part)) : [];
  }
  // Unity quotes strings that could read as something else; the quotes are not part of the value.
  if ((trimmed.startsWith("'") && trimmed.endsWith("'")) || (trimmed.startsWith('"') && trimmed.endsWith('"')))
    return trimmed.slice(1, -1);
  // A 32-digit GUID is all digits in a fixture and can be all digits in Unity's own files; it stays a string.
  if (/^-?\d+$/.test(trimmed) && trimmed.length <= 16) {
    const value = Number(trimmed);
    // A file id or a path id can exceed 2^53 only in a hostile file; a plain number is the honest result.
    return Number.isFinite(value) ? value : trimmed;
  }
  if (/^-?\d*\.\d+([eE][-+]?\d+)?$/.test(trimmed) || /^-?\d+[eE][-+]?\d+$/.test(trimmed)) return Number(trimmed);
  if (trimmed === "true" || trimmed === "false") return trimmed === "true";
  return trimmed;
}

interface Line {
  readonly indent: number;
  readonly text: string;
}

function parseBlock(lines: readonly Line[], start: number, indent: number): { value: YamlValue; next: number } {
  if (start >= lines.length) return { value: null, next: start };
  if (lines[start].text.startsWith("- ")) {
    const items: YamlValue[] = [];
    let index = start;
    while (index < lines.length && lines[index].indent === indent && lines[index].text.startsWith("- ")) {
      const rest = lines[index].text.slice(2);
      // `- {fileID: 2100000, guid: ...}` is one flow value, not a key followed by a value.
      const inline = rest.startsWith("{") || rest.startsWith("[") ? null : rest.match(/^([^:]+):\s*(.*)$/);
      if (!inline) {
        items.push(scalar(rest));
        index += 1;
        if (index < lines.length && lines[index].indent > indent) {
          const child = parseBlock(lines, index, lines[index].indent);
          items[items.length - 1] = child.value;
          index = child.next;
        }
        continue;
      }
      const key = inline[1].trim();
      const value = inline[2].trim();
      index += 1;
      if (value) {
        // `- component: {fileID: 101}`: a one-line mapping, with any deeper lines belonging to it.
        const object: Record<string, YamlValue> = { [key]: scalar(value) };
        if (index < lines.length && lines[index].indent > indent) {
          const child = parseBlock(lines, index, lines[index].indent);
          const merged = child.value;
          if (merged && typeof merged === "object" && !Array.isArray(merged))
            Object.assign(object, merged as Record<string, YamlValue>);
          index = child.next;
        }
        items.push(object);
        continue;
      }
      // `- first:` starts a mapping that runs until the next item or a dedent; its keys sit at the item's own column.
      const itemLines: Line[] = [{ indent: indent + 2, text: rest }];
      while (index < lines.length && lines[index].indent > indent) {
        itemLines.push(lines[index]);
        index += 1;
      }
      items.push(parseBlock(itemLines, 0, indent + 2).value);
    }
    return { value: items, next: index };
  }
  const object: Record<string, YamlValue> = {};
  let index = start;
  while (index < lines.length && lines[index].indent === indent && !lines[index].text.startsWith("- ")) {
    const match = lines[index].text.match(/^([^:]+):(?:\s+(.*))?$/);
    if (!match) {
      index += 1;
      continue;
    }
    const key = match[1].trim();
    const rest = (match[2] ?? "").trim();
    index += 1;
    if (rest) object[key] = scalar(rest);
    // Unity writes a block list at the key's own indent (`m_Component:` then `- component: ...`), so an equal-indent
    // `- ` line belongs to this key and is not the end of the mapping.
    else if (index < lines.length && (lines[index].indent > indent || (lines[index].indent === indent && lines[index].text.startsWith("- ")))) {
      const child = parseBlock(lines, index, lines[index].indent);
      object[key] = child.value;
      index = child.next;
    } else object[key] = null;
  }
  return { value: object, next: index };
}

/** Read every document in one Unity YAML file. A line this reader cannot place is skipped, never interpreted. */
export function readUnityYaml(text: string): UnityYamlDocument[] {
  const documents: UnityYamlDocument[] = [];
  const lines = text.split(/\r?\n/);
  let index = 0;
  while (index < lines.length) {
    const line = lines[index];
    const header = line.match(/^---\s+!u!(-?\d+)\s+&(-?\d+)/);
    if (!header) {
      index += 1;
      continue;
    }
    const classId = Number(header[1]);
    const fileId = Number(header[2]);
    index += 1;
    const block: Line[] = [];
    while (index < lines.length && !/^---/.test(lines[index])) {
      const raw = lines[index];
      if (!raw.trim() || raw.trimStart().startsWith("#")) {
        index += 1;
        continue;
      }
      const indent = raw.length - raw.trimStart().length;
      // Unity's stripped documents start with `MonoBehaviour:` or the class name at zero indent; the parser treats
      // the first zero-indent key as the document's own, which is what every example here does.
      block.push({ indent, text: raw.trim() });
      index += 1;
    }
    const parsed = block.length ? parseBlock(block, 0, block[0].indent) : { value: {}, next: 0 };
    const value = parsed.value;
    const body = value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, YamlValue>) : {};
    // A document's body is wrapped in its class name (`GameObject:`), which is one level of nesting.
    const inner = Object.values(body)[0];
    documents.push({
      classId,
      fileId,
      body: inner && typeof inner === "object" && !Array.isArray(inner) ? (inner as Record<string, YamlValue>) : body,
    });
  }
  return documents;
}

/** A reference in Unity YAML: `{fileID: 123, guid: 456, type: 3}`. `guid` is present for an asset reference. */
export interface YamlPointer {
  readonly fileId: number;
  readonly guid: string;
  readonly type: number;
}

export function yamlPointer(value: YamlValue | undefined): YamlPointer | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const object = value as Record<string, YamlValue>;
  const fileId = typeof object["fileID"] === "number" ? object["fileID"] : 0;
  const guid = typeof object["guid"] === "string" ? object["guid"] : "";
  const type = typeof object["type"] === "number" ? object["type"] : 0;
  if (!fileId && !guid) return null;
  return { fileId, guid, type };
}

export function yamlString(value: YamlValue | undefined, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

export function yamlNumber(value: YamlValue | undefined, fallback = 0): number {
  return typeof value === "number" ? value : fallback;
}

export function yamlList(value: YamlValue | undefined): YamlValue[] {
  return Array.isArray(value) ? value : [];
}

export function yamlObject(value: YamlValue | undefined): Record<string, YamlValue> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, YamlValue>) : null;
}
