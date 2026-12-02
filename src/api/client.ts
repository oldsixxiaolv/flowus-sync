import { FLOWUS_RATE, RequestBudget, retryDelayMs, systemClock, type Clock } from "../core/budget";
import type { DatabaseSnapshot, FlowNode, FlowUsSource, Identity, PageType } from "../core/model";
import {
  cellsFromProperties,
  columnNames,
  mindMapToMarkdown,
  richTextToPlain,
  titleFromProperties,
} from "../core/render";
import { FlowUsApiError, explainFlowUsError, redactSecret, type ErrorContext } from "./errors";
import { buildApiUrl, type HttpClient } from "./http";
import { allowsWorkspaceDirectory, asResourceScope, readAccess } from "./scope";

const PAGE_SIZE = 100;
const SECTIONS = ["team", "shared", "private", "favorites"] as const;

/**
 * Read-only FlowUs V2 client.
 * Write routes (POST /v2/pages, PATCH, DELETE, mutations, uploads) are intentionally absent.
 * POST /v2/databases/:id/query is a read query, not a mutation.
 */
export class FlowUsClient implements FlowUsSource {
  private readonly http: HttpClient;
  private readonly token: string;
  private readonly budget: RequestBudget;
  private readonly clock: Clock;
  private identity: Identity | null = null;

  constructor(options: { http: HttpClient; token: string; budget?: RequestBudget; clock?: Clock }) {
    this.http = options.http;
    this.token = normalizeToken(options.token);
    this.clock = options.clock ?? systemClock;
    this.budget = options.budget ?? new RequestBudget({ clock: this.clock });
  }

  async identify(): Promise<Identity> {
    if (!this.token) {
      throw new FlowUsApiError(401, "unauthorized", explainFlowUsError(401, "unauthorized", "", "auth"));
    }
    const meResponse = await this.request("GET", "/v2/users/me", { context: "auth" });
    const me = asRecord(meResponse.body);
    const workspaceResponse = await this.request("GET", "/v2/workspace", { context: "auth" });
    const workspace = asRecord(workspaceResponse.body);
    const credential = asRecord(workspace.credential);
    const settings = asRecord(workspace.settings);
    const headerScope = headerValue(meResponse.headers, "x-resource-scope");
    const credentialScope = typeof credential.resource_scope === "string" ? credential.resource_scope : undefined;
    const scopes = Array.isArray(credential.scopes) ? credential.scopes.filter((item): item is string => typeof item === "string") : [];
    const capabilities = asBoolMap(me.capabilities);
    const access = readAccess(scopes, capabilities);
    const identity: Identity = {
      botName: typeof me.name === "string" ? me.name : "",
      workspaceId: typeof workspace.id === "string" ? workspace.id : typeof me.workspace_id === "string" ? me.workspace_id : "",
      workspaceName:
        typeof workspace.name === "string" ? workspace.name : typeof me.workspace_name === "string" ? me.workspace_name : "",
      resourceScope: asResourceScope(credentialScope ?? headerScope),
      useWorkspaceDirectory: allowsWorkspaceDirectory(headerScope, credentialScope),
      scopes,
      exportDisabled: settings.export_disabled === true,
      planType: typeof workspace.plan_type === "string" ? workspace.plan_type : "",
      canReadPages: access.pages,
      canReadBlocks: access.blocks,
      canReadDatabases: access.databases,
    };
    this.identity = identity;
    return identity;
  }

  async listRoots(): Promise<FlowNode[]> {
    const identity = await this.ensureIdentity();
    if (identity.useWorkspaceDirectory) return this.listWorkspaceRoots();
    return this.listPages(undefined);
  }

  async listChildren(parentId: string): Promise<FlowNode[]> {
    return this.listPages(parentId);
  }

  async getNode(pageId: string): Promise<FlowNode> {
    try {
      const page = await this.send("GET", `/v2/pages/${encodeURIComponent(pageId)}`, { context: "page" });
      const node = pageObjectToNode(page);
      node.hasChildren = true;
      return node;
    } catch (error) {
      if (error instanceof FlowUsApiError && (error.status === 400 || error.status === 404)) {
        const database = await this.readDatabase(pageId);
        return {
          id: database.id,
          title: database.title,
          pageType: "database",
          parentId: null,
          url: database.url,
          lastEditedTime: database.lastEditedTime,
          hasChildren: true,
          icon: null,
          inTrash: false,
          isRecord: false,
        };
      }
      throw error;
    }
  }

  async readMarkdown(pageId: string): Promise<string> {
    const payload = await this.send("GET", `/v2/pages/${encodeURIComponent(pageId)}/content/markdown`, { context: "page" });
    return typeof payload.markdown === "string" ? payload.markdown : "";
  }

  async readMindMap(pageId: string): Promise<string> {
    const payload = await this.send("GET", `/v2/mind-maps/${encodeURIComponent(pageId)}`, { context: "page" });
    const nodes = Array.isArray(payload.nodes) ? payload.nodes : [];
    return mindMapToMarkdown(payload.title, nodes);
  }

  async readDatabase(databaseId: string): Promise<DatabaseSnapshot> {
    const database = await this.send("GET", `/v2/databases/${encodeURIComponent(databaseId)}`, { context: "page" });
    const columns = columnNames(database.properties);
    const title = richTextToPlain(database.title).trim() || "未命名多维表";
    const rows: DatabaseSnapshot["rows"] = [];
    const records = await this.paginatePost(`/v2/databases/${encodeURIComponent(databaseId)}/query`);
    for (const record of records) {
      if (record.in_trash === true) continue;
      const cells = cellsFromProperties(record.properties, columns);
      const rowTitle = titleFromProperties(record.properties, "未命名");
      const node = pageObjectToNode(record);
      node.title = rowTitle || node.title;
      node.isRecord = true;
      node.cells = cells;
      node.parentId = databaseId;
      if (node.inTrash) continue;
      rows.push({ id: node.id, title: node.title, cells, node });
    }
    return {
      id: typeof database.id === "string" ? database.id : databaseId,
      title,
      description: richTextToPlain(database.description),
      url: typeof database.url === "string" ? database.url : "",
      lastEditedTime: typeof database.last_edited_time === "string" ? database.last_edited_time : "",
      columns,
      rows,
    };
  }

  private async listWorkspaceRoots(): Promise<FlowNode[]> {
    const directory = await this.send("GET", "/v2/workspace/pages", {
      context: "page",
      query: { page_size: PAGE_SIZE },
    });
    const collected: FlowNode[] = [];
    for (const section of SECTIONS) {
      let page = directory[section] as ListPayload | undefined;
      const seen = new Set<string>();
      while (page && Array.isArray(page.results)) {
        collected.push(...nodesFromList(page));
        if (!page.has_more || !page.next_cursor || seen.has(page.next_cursor)) break;
        if (seen.size >= 200) throw tooManyPages();
        seen.add(page.next_cursor);
        page = (await this.send("GET", `/v2/workspace/pages/${section}`, {
          context: "page",
          query: { page_size: PAGE_SIZE, start_cursor: page.next_cursor },
        })) as ListPayload;
      }
    }
    return dedupe(collected);
  }

  private async listPages(parentId: string | undefined): Promise<FlowNode[]> {
    const results = await this.paginateGet("/v2/pages", parentId ? { parent_id: parentId } : {});
    return dedupe(results.map(listNodeToFlow).filter((node): node is FlowNode => node !== null));
  }

  private async paginateGet(path: string, query: Record<string, string | number | undefined>): Promise<any[]> {
    const items: any[] = [];
    let cursor: string | undefined;
    const seen = new Set<string>();
    for (;;) {
      const payload = (await this.send("GET", path, {
        context: "page",
        query: { ...query, page_size: PAGE_SIZE, start_cursor: cursor },
      })) as ListPayload;
      items.push(...(payload.results ?? []));
      if (!payload.has_more || !payload.next_cursor || seen.has(payload.next_cursor)) return items;
      if (seen.size >= 200) throw tooManyPages();
      seen.add(payload.next_cursor);
      cursor = payload.next_cursor;
    }
  }

  private async paginatePost(path: string): Promise<any[]> {
    const items: any[] = [];
    let cursor: string | undefined;
    const seen = new Set<string>();
    for (;;) {
      const payload = (await this.send("POST", path, {
        context: "page",
        body: { page_size: PAGE_SIZE, ...(cursor ? { start_cursor: cursor } : {}) },
      })) as ListPayload;
      items.push(...(payload.results ?? []));
      if (!payload.has_more || !payload.next_cursor || seen.has(payload.next_cursor)) return items;
      if (seen.size >= 200) throw tooManyPages();
      seen.add(payload.next_cursor);
      cursor = payload.next_cursor;
    }
  }

  private async ensureIdentity(): Promise<Identity> {
    if (!this.identity) await this.identify();
    return this.identity as Identity;
  }

  private async send(
    method: "GET" | "POST",
    path: string,
    options: { context: ErrorContext; query?: Record<string, string | number | undefined>; body?: unknown },
  ): Promise<any> {
    const response = await this.request(method, path, options);
    return response.body;
  }

  private async request(
    method: "GET" | "POST",
    path: string,
    options: {
      context: ErrorContext;
      query?: Record<string, string | number | undefined>;
      body?: unknown;
    },
  ): Promise<{ headers: Record<string, string>; body: any }> {
    if (!this.token) {
      throw new FlowUsApiError(401, "unauthorized", explainFlowUsError(401, "unauthorized", "", options.context));
    }
    let attempt = 0;
    for (;;) {
      await this.budget.acquire();
      try {
        const headers: Record<string, string> = {
          Authorization: `Bearer ${this.token}`,
          Accept: "application/json",
        };
        let body: string | undefined;
        if (options.body !== undefined) {
          headers["Content-Type"] = "application/json";
          body = JSON.stringify(options.body);
        }
        const response = await this.http.request({
          method,
          url: buildApiUrl(path, options.query),
          headers,
          body,
        });
        const normalized = lowerCaseHeaders(response.headers);
        if (response.status === 429 || response.status === 503) {
          attempt += 1;
          if (attempt >= FLOWUS_RATE.maxAttempts) throw this.toError(response.status, response.body, normalized, options.context);
          const wait = retryDelayMs(normalized, attempt, this.clock.now());
          await this.clock.sleep(wait);
          continue;
        }
        if (response.status < 200 || response.status >= 300) {
          throw this.toError(response.status, response.body, normalized, options.context);
        }
        return { headers: normalized, body: parseJson(response.body) };
      } catch (error) {
        if (error instanceof FlowUsApiError) throw error;
        throw new FlowUsApiError(0, "network", explainFlowUsError(0, "network", "", options.context));
      } finally {
        this.budget.release();
      }
    }
  }

  private toError(status: number, body: string, headers: Record<string, string>, context: ErrorContext): FlowUsApiError {
    let code = "";
    let message = "";
    let requestId = headerValue(headers, "x-request-id") ?? "";
    try {
      const parsed = JSON.parse(body) as { code?: string; message?: string; request_id?: string };
      code = parsed.code ?? "";
      message = redactSecret(parsed.message ?? "", this.token);
      requestId = parsed.request_id || requestId;
    } catch {
      message = "";
    }
    let userMessage = explainFlowUsError(status, code, message, context);
    userMessage = redactSecret(userMessage, this.token);
    if (requestId && status !== 401) userMessage += `（请求 ${requestId}）`;
    return new FlowUsApiError(status, code, userMessage, requestId || undefined);
  }
}

interface ListPayload {
  results?: any[];
  has_more?: boolean;
  next_cursor?: string | null;
}

function tooManyPages(): FlowUsApiError {
  return new FlowUsApiError(400, "validation_error", "这一层的分页超过 200 页，已停止这一支，以免漏掉后面的页面。");
}

function normalizeToken(token: string): string {
  const trimmed = token.trim();
  return trimmed.toLowerCase().startsWith("bearer ") ? trimmed.slice(7).trim() : trimmed;
}

function parseJson(body: string): any {
  if (!body.trim()) return {};
  try {
    return JSON.parse(body);
  } catch {
    throw new FlowUsApiError(200, "invalid_response", "FlowUs 返回了无法解析的内容。");
  }
}

function asRecord(value: unknown): Record<string, any> {
  return value && typeof value === "object" ? (value as Record<string, any>) : {};
}

function asBoolMap(value: unknown): Record<string, boolean> | undefined {
  if (!value || typeof value !== "object") return undefined;
  const out: Record<string, boolean> = {};
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    if (typeof item === "boolean") out[key] = item;
  }
  return out;
}

function lowerCaseHeaders(headers: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers ?? {})) out[key.toLowerCase()] = String(value);
  return out;
}

function headerValue(headers: Record<string, string>, name: string): string | undefined {
  const value = headers[name.toLowerCase()];
  return value?.trim() || undefined;
}

function dedupe(nodes: FlowNode[]): FlowNode[] {
  const seen = new Set<string>();
  const out: FlowNode[] = [];
  for (const node of nodes) {
    if (!node.id || seen.has(node.id)) continue;
    seen.add(node.id);
    out.push(node);
  }
  return out;
}

function nodesFromList(page: ListPayload): FlowNode[] {
  return (page.results ?? []).map(listNodeToFlow).filter((node): node is FlowNode => node !== null);
}

function listNodeToFlow(raw: any): FlowNode | null {
  if (!raw || typeof raw.id !== "string") return null;
  return {
    id: raw.id,
    title: typeof raw.title === "string" && raw.title.trim() ? raw.title.trim() : "未命名",
    pageType: asPageType(raw.page_type),
    parentId: parentIdOf(raw.parent),
    url: typeof raw.url === "string" ? raw.url : "",
    lastEditedTime: typeof raw.last_edited_time === "string" ? raw.last_edited_time : "",
    hasChildren: raw.has_children === true,
    icon: iconEmoji(raw.icon),
    inTrash: raw.in_trash === true,
    isRecord: false,
  };
}

function pageObjectToNode(raw: any): FlowNode {
  const node = listNodeToFlow({
    ...raw,
    title: titleFromProperties(raw?.properties, ""),
    has_children: false,
  });
  if (!node) {
    throw new FlowUsApiError(200, "invalid_response", "FlowUs 返回的页面缺少 id。");
  }
  if (!node.title || node.title === "未命名") {
    node.title = titleFromProperties(raw?.properties, "未命名");
  }
  node.inTrash = raw?.in_trash === true;
  return node;
}

function asPageType(value: unknown): PageType {
  if (value === "folder" || value === "database" || value === "mind_map" || value === "page") return value;
  return "page";
}

function parentIdOf(parent: any): string | null {
  if (!parent || typeof parent !== "object") return null;
  if (parent.type === "page_id" && typeof parent.page_id === "string") return parent.page_id;
  if (parent.type === "database_id" && typeof parent.database_id === "string") return parent.database_id;
  return null;
}

function iconEmoji(icon: any): string | null {
  if (icon && icon.type === "emoji" && typeof icon.emoji === "string") return icon.emoji;
  return null;
}
