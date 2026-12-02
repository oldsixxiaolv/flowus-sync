export function richTextToPlain(value: unknown): string {
  if (typeof value === "string") return value;
  if (!Array.isArray(value)) return "";
  return value
    .map((item) => {
      if (!item || typeof item !== "object") return "";
      const record = item as Record<string, unknown>;
      if (typeof record.plain_text === "string") return record.plain_text;
      const text = record.text as { content?: string } | undefined;
      return text?.content ?? "";
    })
    .join("");
}

export function titleFromProperties(properties: unknown, fallback = "未命名"): string {
  if (!properties || typeof properties !== "object") return fallback;
  for (const value of Object.values(properties as Record<string, unknown>)) {
    if (!value || typeof value !== "object") continue;
    const record = value as { type?: string; title?: unknown };
    if (record.type === "title") {
      const text = richTextToPlain(record.title).trim();
      if (text) return text;
    }
  }
  return fallback;
}

export function propertyToText(value: unknown): string {
  if (!value || typeof value !== "object") return "";
  const record = value as Record<string, any>;
  switch (record.type) {
    case "title":
    case "rich_text":
      return richTextToPlain(record[record.type]);
    case "number":
      if (record.parse_error?.raw_text) return String(record.parse_error.raw_text);
      return record.number === null || record.number === undefined ? "" : String(record.number);
    case "select":
      return record.select?.name ?? "";
    case "multi_select":
      return Array.isArray(record.multi_select)
        ? record.multi_select.map((option: { name?: string }) => option?.name ?? "").filter(Boolean).join(", ")
        : "";
    case "date":
      if (!record.date) return "";
      return record.date.end ? `${record.date.start} → ${record.date.end}` : String(record.date.start ?? "");
    case "people":
      return Array.isArray(record.people)
        ? record.people.map((person: { id?: string }) => person?.id ?? "").filter(Boolean).join(", ")
        : "";
    case "files":
      return Array.isArray(record.files)
        ? record.files
            .map((file: { name?: string; external?: { url?: string }; file?: { url?: string } }) =>
              file?.name || file?.external?.url || file?.file?.url || "",
            )
            .filter(Boolean)
            .join(", ")
        : "";
    case "checkbox":
      return record.checkbox ? "是" : "否";
    case "url":
      return record.url ?? "";
    case "email":
      return record.email ?? "";
    case "phone_number":
      return record.phone_number ?? "";
    case "formula":
      return formulaToText(record.formula);
    case "rollup":
      return rollupToText(record.rollup);
    case "relation":
      return Array.isArray(record.relation)
        ? record.relation.map((item: { id?: string } | string) => (typeof item === "string" ? item : item?.id ?? "")).filter(Boolean).join(", ")
        : "";
    case "created_time":
    case "last_edited_time":
      return record[record.type] ?? "";
    case "created_by":
    case "last_edited_by": {
      const user = record[record.type];
      return user?.id ?? "";
    }
    default: {
      const inner = record[record.type as string];
      if (inner === null || inner === undefined) return "";
      if (typeof inner === "string" || typeof inner === "number" || typeof inner === "boolean") return String(inner);
      return "";
    }
  }
}

function formulaToText(value: any): string {
  if (!value || typeof value !== "object") return "";
  if (value.type === "string") return value.string ?? "";
  if (value.type === "number") return value.number === null || value.number === undefined ? "" : String(value.number);
  if (value.type === "boolean") return value.boolean ? "是" : "否";
  if (value.type === "date") return value.date?.start ?? "";
  if (value.type === "error") return value.error ? String(value.error) : "";
  return "";
}

function rollupToText(value: any): string {
  if (!value || typeof value !== "object") return "";
  if (value.type === "number") return value.number === null || value.number === undefined ? "" : String(value.number);
  if (value.type === "date") return value.date?.start ?? "";
  if (value.type === "error") return value.error ? String(value.error) : "";
  if (value.type === "array" && Array.isArray(value.array)) {
    return value.array
      .map((item: unknown) => (item && typeof item === "object" && "type" in (item as object) ? propertyToText(item) : ""))
      .filter(Boolean)
      .join(", ");
  }
  return "";
}

export function escapeCell(value: string): string {
  return value.replace(/\|/g, "\\|").replace(/\r?\n/g, " ").trim();
}

export function wikiLink(path: string, label: string): string {
  const target = path.replace(/\.md$/i, "").replace(/[|\]]/g, "");
  const text = label.replace(/[|\]]/g, "").trim() || "未命名";
  return `[[${target}|${text}]]`;
}

export interface MindNode {
  rich_text?: unknown;
  children?: MindNode[];
}

export function mindMapToMarkdown(title: unknown, nodes: MindNode[] | undefined): string {
  const lines: string[] = [];
  const heading = richTextToPlain(title).trim();
  if (heading) lines.push(`# ${heading}`, "");
  const walk = (list: MindNode[] | undefined, depth: number) => {
    for (const node of list ?? []) {
      const text = richTextToPlain(node.rich_text).trim() || "未命名";
      lines.push(`${"  ".repeat(depth)}- ${text}`);
      if (node.children?.length) walk(node.children, depth + 1);
    }
  };
  walk(nodes, 0);
  if (!lines.length) lines.push("# 思维导图", "", "（没有节点）");
  return lines.join("\n");
}

export function renderRecord(cells: Record<string, string>, markdown: string): string {
  const lines = ["| 属性 | 值 |", "| --- | --- |"];
  for (const [name, value] of Object.entries(cells)) {
    lines.push(`| ${escapeCell(name)} | ${escapeCell(value)} |`);
  }
  const body = markdown.trim();
  if (body) {
    lines.push("", body);
  }
  return lines.join("\n");
}

export function renderDatabase(input: {
  title: string;
  description: string;
  columns: string[];
  rows: Array<{ id: string; title: string; cells: Record<string, string> }>;
  linkFor?: (rowId: string, title: string) => string | null;
}): string {
  const lines = [`# ${input.title}`, ""];
  if (input.description.trim()) lines.push(input.description.trim(), "");
  if (!input.rows.length) {
    lines.push("这个多维表还没有记录。");
    return lines.join("\n");
  }
  const columns = input.columns.length ? input.columns : ["名称"];
  lines.push(`| ${columns.map((column) => escapeCell(column)).join(" | ")} |`);
  lines.push(`| ${columns.map(() => "---").join(" | ")} |`);
  for (const row of input.rows) {
    const rendered = columns.map((column, index) => {
      if (index === 0) {
        const link = input.linkFor?.(row.id, row.title);
        if (link) return link;
      }
      const value = row.cells[column] ?? (index === 0 ? row.title : "");
      return escapeCell(value);
    });
    lines.push(`| ${rendered.join(" | ")} |`);
  }
  return lines.join("\n");
}

export function columnNames(properties: unknown): string[] {
  if (!properties || typeof properties !== "object") return [];
  const titles: string[] = [];
  const rest: string[] = [];
  for (const [key, schema] of Object.entries(properties as Record<string, { name?: string; type?: string }>)) {
    const name = schema?.name || key;
    if (schema?.type === "title") titles.push(name);
    else rest.push(name);
  }
  return [...titles, ...rest];
}

export function cellsFromProperties(properties: unknown, columns: string[]): Record<string, string> {
  const source = properties && typeof properties === "object" ? (properties as Record<string, unknown>) : {};
  const cells: Record<string, string> = {};
  for (const column of columns) {
    cells[column] = propertyToText(source[column]);
  }
  return cells;
}
