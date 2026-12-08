import { FLOWUS_RATE, RequestBudget, retryDelayMs, systemClock, type Clock } from "../core/budget";
import type { DatabaseSnapshot, FlowNode, FlowUsSource, Identity, MediaListing, PageType, RemoteFile } from "../core/model";
import {
  cellsFromProperties,
  columnNames,
  mindMapToMarkdown,
  richTextToPlain,
  titleFromProperties,
} from "../core/render";
import { AttachmentDownloadError, filesFromProperties, mediaFromBlock } from "../core/attachments";
import { FlowUsApiError, explainFlowUsError, redactSecret, type ErrorContext } from "./errors";
import { buildApiUrl, type HttpClient } from "./http";
import { allowsWorkspaceDirectory, asResourceScope, readAccess } from "./scope";

const PAGE_SIZE = 100;
const SECTIONS = ["team", "shared", "private", "favorites"] as const;
/**
 * Safety stop for a cursor that never repeats. The API does not document a page-count cap;
 * clients follow `has_more` / `next_cursor`. 10_000 pages is 1,000,000 records at page_size 100.
 */
const MAX_LIST_PAGES = 10_000;
/** Nested toggles and columns. Write APIs document trees up to depth 32; reading allows more and then reports truncation. */
const MAX_BLOCK_DEPTH = 64;
/** Block-list calls for one page tree. The rate limiter paces these; this only stops a runaway walk. */
const MAX_BLOCK_LIST_CALLS = 5_000;

/**
 * Read-only FlowUs V2 client.
 * Write routes (POST /v2/pages, PATCH, DELETE, mutations, uploads) are intentionally absent.
 * POST /v2/databases/:id/query is a read query, not a mutation.
 * File bytes are read with GET from the temporary URL returned on a block. POST /v2/files/upload-url is never called.
 */
export class FlowUsClient implements FlowUsSource {
  private readonly http: HttpClient;
  private readonly token: string;
  private readonly budget: RequestBudget;
  private readonly clock: Clock;
  private identity: Identity | null = null;
  private limits: string[] = [];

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
    if (records.truncated) {
      this.noteLimit(`多维表「${title}」的记录没有列全。已经取到的记录会写入，其余的下次同步继续。`);
    }
    for (const record of records.items) {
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

  async listMedia(pageId: string): Promise<MediaListing> {
    const files: RemoteFile[] = [];
    const seen = new Set<string>();
    const budget = { calls: 0 };
    let truncated = false;
    const walk = async (id: string, depth: number): Promise<void> => {
      if (truncated || seen.has(id)) return;
      if (depth > MAX_BLOCK_DEPTH) {
        truncated = true;
        return;
      }
      seen.add(id);
      const page = await this.listChildBlocks(id, budget);
      if (page.truncated) truncated = true;
      for (const block of page.blocks) {
        if (truncated) return;
        if (!block || block.in_trash === true) continue;
        const media = mediaFromBlock(block);
        if (media) {
          media.pageId = pageId;
          files.push(media);
        }
        const type = typeof block.type === "string" ? block.type : "";
        if (block.has_children === true && typeof block.id === "string" && !SKIP_BLOCK_WALK.has(type) && !MEDIA_BLOCK_TYPES.has(type)) {
          await walk(block.id, depth + 1);
        }
      }
    };
    await walk(pageId, 0);
    return { files, truncated };
  }

  takeLimits(): string[] {
    const pending = this.limits;
    this.limits = [];
    return pending;
  }

  async refreshMedia(blockId: string): Promise<RemoteFile | null> {
    const block = await this.send("GET", `/v2/blocks/${encodeURIComponent(blockId)}`, { context: "page" });
    return mediaFromBlock(block);
  }

  /**
   * Download a temporary file URL. Unauthenticated first; bearer is sent only after 401/403
   * and only when the caller marks the URL as an internal FlowUs file.
   * CDN bytes do not consume the JSON API budget.
   */
  async download(
    url: string,
    options?: { authenticatedRetry?: boolean; size?: number | null; timeoutMs?: number },
  ): Promise<Uint8Array> {
    const timeout = resolveDownloadTimeout(options);
    const first = await this.fetchBytes(url, {}, timeout);
    if (isHttpOk(first.status)) return acceptedDownload(first, options?.size);
    if ((first.status === 401 || first.status === 403) && options?.authenticatedRetry && this.token) {
      const second = await this.fetchBytes(url, { Authorization: `Bearer ${this.token}` }, timeout);
      if (isHttpOk(second.status)) return acceptedDownload(second, options?.size);
      throw new AttachmentDownloadError(second.status, "附件下载失败");
    }
    throw new AttachmentDownloadError(first.status, "附件下载失败");
  }

  private async listChildBlocks(id: string, budget: { calls: number }): Promise<{ blocks: any[]; truncated: boolean }> {
    const items: any[] = [];
    let cursor: string | undefined;
    const seen = new Set<string>();
    let truncated = false;
    for (;;) {
      if (budget.calls >= MAX_BLOCK_LIST_CALLS) {
        truncated = true;
        break;
      }
      budget.calls += 1;
      const payload = (await this.send("GET", `/v2/blocks/${encodeURIComponent(id)}/children`, {
        context: "page",
        query: { page_size: PAGE_SIZE, start_cursor: cursor },
      })) as ListPayload;
      items.push(...(payload.results ?? []));
      const next = typeof payload.next_cursor === "string" ? payload.next_cursor : "";
      if (!payload.has_more || !next || seen.has(next)) break;
      seen.add(next);
      cursor = next;
    }
    return { blocks: items, truncated };
  }

  private async fetchBytes(
    url: string,
    headers: Record<string, string>,
    timeoutMs: number,
  ): Promise<{ status: number; headers: Record<string, string>; bytes: Uint8Array }> {
    const controller = new AbortController();
    try {
      const result = await withTimeout(this.readBytes(url, headers, controller.signal), timeoutMs, () => controller.abort());
      if (controller.signal.aborted) {
        return { status: 499, headers: {}, bytes: new Uint8Array() };
      }
      return result;
    } catch (error) {
      controller.abort();
      if (error instanceof AttachmentDownloadError) throw error;
      throw new AttachmentDownloadError(0, "附件下载失败");
    }
  }

  private async readBytes(
    url: string,
    headers: Record<string, string>,
    signal?: AbortSignal,
  ): Promise<{ status: number; headers: Record<string, string>; bytes: Uint8Array }> {
    if (signal?.aborted) return { status: 499, headers: {}, bytes: new Uint8Array() };
    if (this.http.requestBinary) {
      const response = await this.http.requestBinary({ method: "GET", url, headers, signal });
      if (signal?.aborted) return { status: 499, headers: {}, bytes: new Uint8Array() };
      return { status: response.status, headers: lowerCaseHeaders(response.headers), bytes: response.bytes };
    }
    const response = await this.http.request({ method: "GET", url, headers });
    if (signal?.aborted) return { status: 499, headers: {}, bytes: new Uint8Array() };
    return {
      status: response.status,
      headers: lowerCaseHeaders(response.headers),
      bytes: new TextEncoder().encode(response.body),
    };
  }

  private async listWorkspaceRoots(): Promise<FlowNode[]> {
    const directory = await this.send("GET", "/v2/workspace/pages", {
      context: "page",
      query: { page_size: PAGE_SIZE },
    });
    const collected: FlowNode[] = [];
    for (const section of SECTIONS) {
      const first = directory[section] as ListPayload | undefined;
      if (!first || !Array.isArray(first.results)) continue;
      const batch = await appendPages(first, (cursor) => {
        return this.send("GET", `/v2/workspace/pages/${section}`, {
          context: "page",
          query: { page_size: PAGE_SIZE, start_cursor: cursor },
        }) as Promise<ListPayload>;
      }, MAX_LIST_PAGES);
      collected.push(...nodesFromList({ results: batch.items }));
      if (batch.truncated) {
        this.noteLimit(`侧边栏分区「${section}」的页面没有列全。已经取到的页面会同步，其余的下次继续。`);
      }
    }
    return dedupe(collected);
  }

  private async listPages(parentId: string | undefined): Promise<FlowNode[]> {
    const batch = await this.paginateGet("/v2/pages", parentId ? { parent_id: parentId } : {});
    if (batch.truncated) {
      this.noteLimit("有一层子页面没有列全。已经取到的页面会同步，其余的下次继续。");
    }
    return dedupe(batch.items.map(listNodeToFlow).filter((node): node is FlowNode => node !== null));
  }

  private async paginateGet(
    path: string,
    query: Record<string, string | number | undefined>,
  ): Promise<{ items: any[]; truncated: boolean }> {
    return collectPaged(async (cursor) => {
      return (await this.send("GET", path, {
        context: "page",
        query: { ...query, page_size: PAGE_SIZE, start_cursor: cursor },
      })) as ListPayload;
    }, MAX_LIST_PAGES);
  }

  private async paginatePost(path: string): Promise<{ items: any[]; truncated: boolean }> {
    return collectPaged(async (cursor) => {
      return (await this.send("POST", path, {
        context: "page",
        body: { page_size: PAGE_SIZE, ...(cursor ? { start_cursor: cursor } : {}) },
      })) as ListPayload;
    }, MAX_LIST_PAGES);
  }

  private noteLimit(message: string): void {
    if (!this.limits.includes(message)) this.limits.push(message);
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
  const files = filesFromProperties(raw?.properties, node.id);
  if (files.length) node.files = files;
  return node;
}

const MEDIA_BLOCK_TYPES = new Set(["image", "file", "audio", "video"]);
/** Child pages are separate notes. Folder blocks are containers of files on this page, so they are walked. */
const SKIP_BLOCK_WALK = new Set(["child_page", "child_database", "child_mind_map", "link_to_page", "link_page"]);

function isHttpOk(status: number): boolean {
  return status >= 200 && status < 300;
}

/**
 * How long one file download may run.
 * 512 KiB/s is a comfortable direct link and is optimistic through a local proxy.
 * Known sizes are paced at 128 KiB/s, plus a minute of slack, with a 3 hour ceiling.
 * Unknown sizes (markdown links often have none) get 2 hours. A non-positive size
 * uses that same unknown budget rather than the 60 second floor.
 */
export function downloadTimeoutMs(size: number | null | undefined): number {
  const cap = 3 * 60 * 60_000;
  const unknown = 2 * 60 * 60_000;
  if (size == null || !Number.isFinite(size) || size <= 0) return unknown;
  const estimate = Math.ceil(size / (128 * 1024)) * 1000 + 60_000;
  return Math.min(cap, Math.max(60_000, estimate));
}

function resolveDownloadTimeout(options?: { size?: number | null; timeoutMs?: number }): number {
  const override = options?.timeoutMs;
  if (typeof override === "number" && Number.isFinite(override) && override > 0) return override;
  return downloadTimeoutMs(options?.size);
}

/**
 * A 2xx status is not enough. A proxy can close the stream after requestUrl has
 * already buffered a short body. Prefer the API file size. When the API did not
 * send one, require Content-Length, unless the bytes were decoded from a compressed body.
 */
export function acceptedDownload(
  response: { status: number; headers: Record<string, string>; bytes: Uint8Array },
  declaredSize: number | null | undefined,
): Uint8Array {
  if (response.status === 206) throw new AttachmentDownloadError(206, "下载不完整");
  const length = response.bytes.byteLength;
  if (typeof declaredSize === "number" && Number.isFinite(declaredSize) && declaredSize >= 0 && declaredSize !== length) {
    throw new AttachmentDownloadError(0, "下载不完整");
  }
  if (typeof declaredSize === "number" && Number.isFinite(declaredSize) && declaredSize >= 0) return response.bytes;
  const encoding = (response.headers["content-encoding"] ?? "").trim().toLowerCase();
  if (encoding && encoding !== "identity") return response.bytes;
  const contentLength = parseByteLength(response.headers["content-length"]);
  if (contentLength != null && contentLength !== length) throw new AttachmentDownloadError(0, "下载不完整");
  return response.bytes;
}

function parseByteLength(value: string | undefined): number | null {
  if (!value) return null;
  const match = /^\s*(\d+)/.exec(value);
  if (!match) return null;
  const parsed = Number(match[1]);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

export interface ListPayload {
  results?: any[];
  has_more?: boolean;
  next_cursor?: string | null;
}

/** Follow `has_more` / `next_cursor`. `maxPages` is how many pages to keep before reporting truncation. */
export async function collectPaged(
  load: (cursor: string | undefined) => Promise<ListPayload>,
  maxPages: number,
): Promise<{ items: any[]; truncated: boolean }> {
  const first = await load(undefined);
  return appendPages(first, (cursor) => load(cursor), maxPages);
}

export async function appendPages(
  first: ListPayload,
  fetchNext: (cursor: string) => Promise<ListPayload>,
  maxPages: number,
): Promise<{ items: any[]; truncated: boolean }> {
  const items: any[] = [];
  let page = first;
  const seen = new Set<string>();
  let fetched = 0;
  for (;;) {
    items.push(...(page.results ?? []));
    fetched += 1;
    const cursor = typeof page.next_cursor === "string" ? page.next_cursor : "";
    const more = Boolean(page.has_more && cursor && !seen.has(cursor));
    if (!more) return { items, truncated: false };
    if (fetched >= maxPages) return { items, truncated: true };
    seen.add(cursor);
    page = await fetchNext(cursor);
  }
}

function withTimeout<T>(work: Promise<T>, ms: number, onTimeout?: () => void): Promise<T> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (settle: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      settle();
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        onTimeout?.();
      } catch {
        // The timeout result still wins if abort itself throws.
      }
      const minutes = Math.max(1, Math.round(ms / 60_000));
      reject(new AttachmentDownloadError(0, `下载超时（已等待约 ${minutes} 分钟）`));
    }, ms);
    // Mark the race settled before abort runs, so a synchronous abort rejection
    // cannot replace the timeout or keep the buffered body on this promise.
    work.then(
      (value) => finish(() => resolve(value)),
      (error) => finish(() => reject(error)),
    );
  });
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
