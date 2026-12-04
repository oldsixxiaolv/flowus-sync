import { hashText } from "./hash";

/** Written when every attachment on the page was listed. Older notes used "1" and are retried. */
export const ATTACHMENTS_READY = "2";

const KEY_ORDER = [
  "flowus_id",
  "flowus_type",
  "flowus_workspace",
  "flowus_url",
  "flowus_parent",
  "flowus_last_edited",
  "flowus_icon",
  "flowus_attachments",
  "flowus_managed",
  "flowus_synced_at",
  "flowus_body_hash",
] as const;

export function yamlQuote(value: string): string {
  return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n")}"`;
}

export function yamlUnquote(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length < 2 || !trimmed.startsWith('"') || !trimmed.endsWith('"')) return trimmed;
  const inner = trimmed.slice(1, -1);
  let out = "";
  for (let i = 0; i < inner.length; i++) {
    if (inner[i] === "\\" && i + 1 < inner.length) {
      const next = inner[i + 1];
      if (next === "n") out += "\n";
      else if (next === "\\") out += "\\";
      else if (next === '"') out += '"';
      else out += next;
      i += 1;
    } else {
      out += inner[i];
    }
  }
  return out;
}

export function normalizeBody(body: string): string {
  return body.replace(/\r\n/g, "\n").replace(/\s+$/g, "") + "\n";
}

export function fingerprint(data: Record<string, string>, body: string): string {
  const keys = Object.keys(data)
    .filter((key) => key !== "flowus_synced_at" && key !== "flowus_body_hash")
    .sort();
  const canon = keys.map((key) => `${key}=${data[key] ?? ""}`).join("\n");
  return hashText(`${canon}\n${normalizeBody(body)}`);
}

export function serializeNote(data: Record<string, string>, body: string): string {
  const lines: string[] = [];
  const used = new Set<string>();
  for (const key of KEY_ORDER) {
    const value = data[key];
    if (value === undefined || value === "") continue;
    lines.push(`${key}: ${yamlQuote(value)}`);
    used.add(key);
  }
  for (const key of Object.keys(data).sort()) {
    if (used.has(key)) continue;
    const value = data[key];
    if (!value) continue;
    lines.push(`${key}: ${yamlQuote(value)}`);
  }
  return `---\n${lines.join("\n")}\n---\n${normalizeBody(body)}`;
}

export function buildNote(data: Record<string, string>, body: string, syncedAt: string): string {
  const withTime: Record<string, string> = { ...data, flowus_synced_at: syncedAt };
  delete withTime.flowus_body_hash;
  const hash = fingerprint(withTime, body);
  withTime.flowus_body_hash = hash;
  return serializeNote(withTime, body);
}

export function parseFrontmatter(raw: string): { data: Record<string, string>; body: string } | null {
  const text = raw.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
  if (!text.startsWith("---\n")) return null;
  const end = text.indexOf("\n---\n", 4);
  if (end < 0) return null;
  const data: Record<string, string> = {};
  for (const line of text.slice(4, end).split("\n")) {
    const match = /^([A-Za-z0-9_]+):\s*(.*)$/.exec(line);
    if (!match) continue;
    data[match[1]] = yamlUnquote(match[2]);
  }
  return { data, body: text.slice(end + 5) };
}

export interface InspectedNote {
  path: string;
  flowusId: string | null;
  locallyEdited: boolean;
  remoteLastEdited: string | null;
  body: string;
  fingerprint: string | null;
  /**
   * True only when attachment listing finished (`flowus_attachments` is "2").
   * "1" is an older sync that could stop after a partial attachment pass.
   */
  attachmentsReady: boolean;
  /** Vault paths of files this sync owns. User-added files are not listed. */
  managedFiles: string[];
}

export function inspectNote(path: string, raw: string): InspectedNote {
  const parsed = parseFrontmatter(raw);
  if (!parsed?.data.flowus_id) {
    return {
      path,
      flowusId: null,
      locallyEdited: false,
      remoteLastEdited: null,
      body: parsed?.body ?? raw,
      fingerprint: null,
      attachmentsReady: false,
      managedFiles: [],
    };
  }
  const current = fingerprint(parsed.data, parsed.body);
  const stored = parsed.data.flowus_body_hash ?? "";
  return {
    path,
    flowusId: parsed.data.flowus_id,
    locallyEdited: !stored || stored !== current,
    remoteLastEdited: parsed.data.flowus_last_edited ?? null,
    body: parsed.body,
    fingerprint: current,
    attachmentsReady: parsed.data.flowus_attachments === ATTACHMENTS_READY,
    managedFiles: splitManaged(parsed.data.flowus_managed),
  };
}

function splitManaged(value: string | undefined): string[] {
  if (!value) return [];
  return value
    .split("\n")
    .map((item) => item.trim())
    .filter(Boolean);
}
