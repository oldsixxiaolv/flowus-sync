export function joinPosix(...parts: string[]): string {
  return parts
    .flatMap((part) => part.split("/"))
    .filter((part) => part && part !== "." && part !== "..")
    .join("/");
}

export function dirnamePosix(path: string): string {
  const index = path.lastIndexOf("/");
  return index < 0 ? "" : path.slice(0, index);
}

export function stemOf(path: string): string {
  const index = path.lastIndexOf("/");
  const base = index < 0 ? path : path.slice(index + 1);
  return base.toLowerCase().endsWith(".md") ? base.slice(0, -3) : base;
}

export function sanitizeSegment(name: string): string {
  const cleaned = name
    .replace(/[\\/:*?"<>|#^[\]\u0000-\u001f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[. ]+$/g, "")
    .slice(0, 80)
    .trim();
  return cleaned || "未命名";
}

export function sanitizeDest(input: string | undefined | null): string {
  const raw = (input ?? "").trim().replace(/\\/g, "/");
  const parts = raw
    .split("/")
    .map((part) => part.trim())
    .filter((part) => part && part !== "." && part !== "..")
    .map((part) => sanitizeSegment(part));
  return parts.join("/") || "FlowUs";
}

export function isInsideDest(path: string, dest: string): boolean {
  return path === dest || path.startsWith(`${dest}/`);
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function splitRootIds(text: string): { ids: string[]; invalid: string[] } {
  const ids: string[] = [];
  const invalid: string[] = [];
  const seen = new Set<string>();
  for (const chunk of text.split(/[\s,，;；]+/)) {
    const id = chunk.trim();
    if (!id) continue;
    if (!UUID_RE.test(id)) {
      invalid.push(id);
      continue;
    }
    const key = id.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    ids.push(id);
  }
  return { ids, invalid };
}
