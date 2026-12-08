import { FlowUsApiError } from "../api/errors";
import type { InspectedNote } from "./frontmatter";
import { hashText } from "./hash";
import type { DatabaseSnapshot, FlowNode, FlowUsSource, NoteStore, RemoteFile, RemoteFileKind } from "./model";
import { dirnamePosix, isInsideDest, joinPosix, stemOf } from "./paths";
import { renderDatabase, richTextToPlain } from "./render";

const MEDIA_TYPES = new Set<RemoteFileKind>(["image", "file", "audio", "video"]);

export class AttachmentDownloadError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = "AttachmentDownloadError";
    this.status = status;
  }
}

export interface SavedFile {
  file: RemoteFile;
  vaultPath: string;
  ok: boolean;
  reason: string;
  keptPrevious: boolean;
  downloaded: boolean;
  warned?: boolean;
}

export interface AttachmentContext {
  source: FlowUsSource;
  store: NoteStore;
  dest: string;
  cache: Map<string, SavedFile>;
  names: Map<string, Set<string>>;
  onProgress?: (message: string) => void;
  downloaded: { count: number };
  /** One re-read of a page's markdown after a signed URL was rejected. */
  markdownRefresh?: Map<string, Promise<RemoteFile[]>>;
  /** One re-read of a page after a file-property URL was rejected. */
  refreshedNodes?: Map<string, Promise<FlowNode | null>>;
}

export function noteIsCurrent(
  existing: InspectedNote | undefined,
  node: FlowNode,
  path: string,
  options?: { ignoreAttachments?: boolean },
): boolean {
  return Boolean(
    existing &&
      existing.path === path &&
      (options?.ignoreAttachments || existing.attachmentsReady) &&
      node.lastEditedTime &&
      existing.remoteLastEdited === node.lastEditedTime,
  );
}

export function attachmentDir(notePath: string): string {
  return joinPosix(dirnamePosix(notePath), `${stemOf(notePath)} attachments`);
}

export function relativePosix(fromFile: string, toFile: string): string {
  const from = dirnamePosix(fromFile).split("/").filter(Boolean);
  const to = toFile.split("/").filter(Boolean);
  let index = 0;
  while (index < from.length && index < to.length && from[index] === to[index]) index += 1;
  const parts = [...Array(from.length - index).fill(".."), ...to.slice(index)];
  return parts.join("/") || ".";
}

export function buildAttachmentName(file: RemoteFile, used: Set<string>): string {
  const cleaned = sanitizeFileComponent(file.name);
  let { base, ext } = splitExt(cleaned);
  if (!ext) ext = extFromMime(file.contentType) || extFromUrl(file.url) || defaultExt(file.kind);
  base = base.replace(/\.+$/g, "") || "file";
  const id = shortId(file.key);
  let candidate = limitFileName(`${id}-${base}${ext}`);
  let suffix = 2;
  while (used.has(candidate.toLowerCase())) {
    candidate = limitFileName(`${id}-${base}-${suffix}${ext}`);
    suffix += 1;
    if (suffix > 100) break;
  }
  used.add(candidate.toLowerCase());
  return candidate;
}

export function mediaFromBlock(block: unknown): RemoteFile | null {
  if (!block || typeof block !== "object") return null;
  const record = block as Record<string, any>;
  if (record.in_trash === true) return null;
  const type = record.type;
  if (typeof type !== "string" || !MEDIA_TYPES.has(type as RemoteFileKind)) return null;
  if (typeof record.id !== "string" || !record.id) return null;
  const content = record[type];
  if (!content || typeof content !== "object") return null;
  const parsed = fileLike(content);
  if (!parsed) return null;
  const caption = richTextToPlain(content.caption).trim();
  let kind: RemoteFileKind = type === "file" ? "file" : (type as RemoteFileKind);
  if (content.display === "image" || content.display === "audio" || content.display === "video") kind = content.display;
  else if (kind === "file") kind = kindFromHint(parsed.contentType, parsed.ossName || parsed.url);
  const name = caption || nameFromOss(parsed.ossName) || nameFromUrl(parsed.url) || defaultLabel(kind);
  return {
    key: record.id,
    blockId: record.id,
    source: "block",
    internal: parsed.internal,
    kind,
    name,
    url: parsed.url,
    caption,
    contentType: parsed.contentType,
    size: parsed.size,
    identities: identitiesFor(parsed.url, parsed.ossName),
  };
}

export function filesFromProperties(properties: unknown, pageId: string): RemoteFile[] {
  if (!properties || typeof properties !== "object") return [];
  const out: RemoteFile[] = [];
  for (const [column, value] of Object.entries(properties as Record<string, unknown>)) {
    if (!value || typeof value !== "object") continue;
    const record = value as Record<string, any>;
    if (record.type !== "files" || !Array.isArray(record.files)) continue;
    record.files.forEach((file: any, index: number) => {
      if (!file || typeof file !== "object") return;
      const internal = file.type !== "external";
      const url = typeof (internal ? file.file?.url : file.external?.url) === "string" ? (internal ? file.file.url : file.external.url) : "";
      if (!url.trim()) return;
      const contentType = typeof file.file?.content_type === "string" ? file.file.content_type : null;
      const size = typeof file.file?.size === "number" && Number.isFinite(file.file.size) ? file.file.size : null;
      const name = typeof file.name === "string" && file.name.trim() ? file.name.trim() : nameFromUrl(url) || "file";
      out.push({
        key: `${pageId}:${column}:${index}`,
        blockId: null,
        source: "property",
        internal,
        kind: kindFromHint(contentType, name),
        name,
        url,
        caption: name,
        contentType,
        size,
        identities: identitiesFor(url),
        column,
        pageId,
      });
    });
  }
  return out;
}

export async function materializePage(input: {
  ctx: AttachmentContext;
  node: FlowNode;
  notePath: string;
  body: string;
  previousManaged: string[];
  reuse: boolean;
  /** Record property tables already show file columns, so those files are not appended again. */
  tabular?: boolean;
}): Promise<{ body: string; warnings: string[]; managed: string[]; incomplete: boolean; truncated: boolean; entries: SavedFile[] }> {
  const collected = await collectPageFiles(input.ctx, input.node, input.body);
  const entries: SavedFile[] = [];
  for (const file of collected.files) {
    entries.push(
      await saveRemoteFile(input.ctx, file, input.notePath, {
        reuse: input.reuse,
        previousManaged: input.previousManaged,
      }),
    );
  }
  const placed = placeFilesInMarkdown(input.body, entries, input.notePath, { tabular: input.tabular });
  const warnings = collected.warnings.concat(warningsFor(input.node.title, entries));
  const incomplete = collected.incomplete || entries.some((entry) => !entry.ok);
  return {
    body: placed.body,
    warnings,
    managed: managedPaths(input.notePath, entries, input.ctx.dest),
    incomplete,
    truncated: collected.truncated,
    entries,
  };
}

export async function renderLinkedDatabase(input: {
  ctx: AttachmentContext;
  database: FlowNode;
  snapshot: DatabaseSnapshot;
  paths: Map<string, string>;
  existingById: Map<string, InspectedNote>;
  linkFor: (rowId: string, title: string) => string | null;
}): Promise<{ body: string; warnings: string[]; managed: string[]; incomplete: boolean }> {
  const warnings: string[] = [];
  let incomplete = false;
  const rows: Array<{ id: string; title: string; cells: Record<string, string> }> = [];
  const owned: SavedFile[] = [];
  for (const row of input.snapshot.rows) {
    const rowPath = input.paths.get(row.id);
    const hasRowNote = Boolean(rowPath && isInsideDest(rowPath, input.ctx.dest));
    const owner = hasRowNote && rowPath ? rowPath : input.paths.get(input.database.id) ?? "";
    const ownerExisting = input.existingById.get(hasRowNote ? row.id : input.database.id);
    const ownerNode = hasRowNote ? row.node : input.database;
    const reuse = Boolean(ownerExisting && (ownerExisting.locallyEdited || noteIsCurrent(ownerExisting, ownerNode, owner)));
    const entries: SavedFile[] = [];
    for (const file of row.node.files ?? []) {
      entries.push(
        await saveRemoteFile(input.ctx, file, owner, {
          reuse,
          previousManaged: ownerExisting?.managedFiles ?? [],
        }),
      );
    }
    if (entries.some((entry) => !entry.ok)) incomplete = true;
    warnings.push(...warningsFor(row.title, entries));
    if (!hasRowNote) owned.push(...entries);
    rows.push({
      id: row.id,
      title: row.title,
      cells: cellsWithFiles(row.cells, entries, input.paths.get(input.database.id) ?? owner),
    });
  }
  const databasePath = input.paths.get(input.database.id) ?? "";
  return {
    body: renderDatabase({
      title: input.database.title,
      description: input.snapshot.description,
      columns: input.snapshot.columns,
      rows,
      linkFor: input.linkFor,
    }),
    warnings,
    managed: managedPaths(databasePath, owned, input.ctx.dest),
    incomplete,
  };
}

export function cellsWithFiles(cells: Record<string, string>, entries: SavedFile[], fromNote: string): Record<string, string> {
  const next = { ...cells };
  const grouped = new Map<string, SavedFile[]>();
  for (const entry of entries) {
    if (!entry.file.column) continue;
    const list = grouped.get(entry.file.column) ?? [];
    list.push(entry);
    grouped.set(entry.file.column, list);
  }
  for (const [column, list] of grouped) {
    next[column] = list.map((entry) => attachmentMarkdown(entry, fromNote, false)).join(", ");
  }
  return next;
}

export function placeFilesInMarkdown(
  markdown: string,
  entries: SavedFile[],
  fromNote: string,
  options?: { tabular?: boolean },
): { body: string; used: Set<string> } {
  const used = new Set<string>();
  const rewritten = rewriteOutsideCode(markdown, (text) => replaceInText(text, entries, fromNote, used));
  return { body: appendUnplaced(rewritten, entries, fromNote, used, options?.tabular === true), used };
}

export async function relocateManagedFiles(
  store: NoteStore,
  fromNote: string,
  toNote: string,
  body: string,
  managed: string[],
  dest: string,
): Promise<{ body: string; managed: string[] }> {
  const fromDir = attachmentDir(fromNote);
  const toDir = attachmentDir(toNote);
  if (fromDir === toDir) return { body, managed };
  const next: string[] = [];
  for (const oldPath of managed) {
    if (!isInsideAttachmentDir(oldPath, fromNote, dest)) continue;
    const bytes = await store.readBinary(oldPath);
    const name = oldPath.slice(fromDir.length + 1);
    const newPath = joinPosix(toDir, name);
    if (!isInsideDest(newPath, dest) || !newPath.startsWith(`${toDir}/`)) continue;
    if (bytes) {
      await store.writeBinary(newPath, bytes);
      next.push(newPath);
    }
    await store.remove(oldPath);
  }
  const oldPrefix = `${relativePosix(fromNote, fromDir)}/`;
  const newPrefix = `${relativePosix(toNote, toDir)}/`;
  const rewritten = oldPrefix !== "./" && oldPrefix !== newPrefix ? body.split(oldPrefix).join(newPrefix) : body;
  return { body: rewritten, managed: next };
}

export async function removeStaleAttachments(
  store: NoteStore,
  previous: string[],
  next: string[],
  notePaths: string[],
  dest: string,
): Promise<void> {
  const keep = new Set(next);
  for (const old of previous) {
    if (keep.has(old) || old.toLowerCase().endsWith(".md")) continue;
    if (!notePaths.some((note) => note && isInsideAttachmentDir(old, note, dest))) continue;
    await store.remove(old);
  }
}

async function collectPageFiles(
  ctx: AttachmentContext,
  node: FlowNode,
  markdown: string,
): Promise<{ files: RemoteFile[]; warnings: string[]; incomplete: boolean; truncated: boolean }> {
  const files: RemoteFile[] = [];
  const warnings: string[] = [];
  let incomplete = false;
  let truncated = false;
  const scan = (node.pageType === "page" || node.pageType === "folder") && ctx.source.listMedia;
  if (scan && ctx.source.listMedia) {
    try {
      const listed = await ctx.source.listMedia(node.id);
      for (const file of listed.files) files.push(file);
      if (listed.truncated) {
        truncated = true;
        incomplete = true;
        warnings.push(`「${node.title}」的附件没有列全，这次不会把它标成已完成，下次同步会继续。`);
      }
    } catch (error) {
      if (isFatalApi(error)) throw error;
      incomplete = true;
      const detail = error instanceof FlowUsApiError ? error.message : "请稍后重试";
      warnings.push(`未能读取「${node.title}」的附件列表（${detail}）。正文已保留。`);
    }
  }
  for (const candidate of markdownFileCandidates(markdown)) {
    candidate.pageId = node.id;
    pushUnique(files, candidate);
  }
  for (const file of node.files ?? []) {
    if (!file.pageId) file.pageId = node.id;
    pushUnique(files, file);
  }
  for (const file of files) {
    if (!file.pageId) file.pageId = node.id;
  }
  return { files, warnings, incomplete, truncated };
}

function pushUnique(files: RemoteFile[], candidate: RemoteFile): void {
  const match = files.find((file) => sameMedia(file, candidate));
  if (!match) {
    files.push(candidate);
    return;
  }
  if (!match.blockId && candidate.blockId) match.blockId = candidate.blockId;
  if ((match.size == null || match.size <= 0) && candidate.size != null && candidate.size > 0) match.size = candidate.size;
  if (!match.contentType && candidate.contentType) match.contentType = candidate.contentType;
  if (!match.pageId && candidate.pageId) match.pageId = candidate.pageId;
  match.identities = [...new Set([...match.identities, ...candidate.identities, candidate.url])];
}

async function saveRemoteFile(
  ctx: AttachmentContext,
  file: RemoteFile,
  ownerPath: string,
  options: { reuse: boolean; previousManaged: string[] },
): Promise<SavedFile> {
  const cached = ctx.cache.get(file.key);
  if (cached) return cached;
  const used = ctx.names.get(ownerPath) ?? new Set<string>();
  ctx.names.set(ownerPath, used);
  const previousPath = matchingManagedPath(file, options.previousManaged);
  let vaultPath: string;
  if (
    previousPath &&
    isInsideDest(previousPath, ctx.dest) &&
    isInsideAttachmentDir(previousPath, ownerPath, ctx.dest)
  ) {
    vaultPath = previousPath;
    const baseName = previousPath.split("/").pop() ?? "";
    if (baseName) used.add(baseName.toLowerCase());
  } else {
    vaultPath = joinPosix(attachmentDir(ownerPath), buildAttachmentName(file, used));
  }
  const fail = (reason: string, keptPrevious: boolean): SavedFile => {
    const saved = { file, vaultPath, ok: false, reason, keptPrevious, downloaded: false };
    ctx.cache.set(file.key, saved);
    return saved;
  };
  if (!isInsideDest(vaultPath, ctx.dest) || !isInsideAttachmentDir(vaultPath, ownerPath, ctx.dest)) {
    return fail("路径超出同步目录", false);
  }
  const onDisk = await ctx.store.exists(vaultPath);
  const listed = options.previousManaged.includes(vaultPath);
  if (onDisk && (listed || options.reuse)) {
    const localSize = ctx.store.byteSize ? await ctx.store.byteSize(vaultPath) : null;
    if (localCopyIsComplete(localSize, file.size, listed, options.reuse)) {
      const saved = { file, vaultPath, ok: true, reason: "", keptPrevious: false, downloaded: false };
      ctx.cache.set(file.key, saved);
      return saved;
    }
  }
  const kept = onDisk && (listed || options.reuse);
  if (!ctx.source.download) return fail("无法下载附件", kept);
  try {
    ctx.onProgress?.(`正在下载附件：${file.caption || file.name}`);
    const bytes = await downloadWithRefresh(ctx, file);
    if (typeof file.size === "number" && Number.isFinite(file.size) && file.size >= 0 && bytes.byteLength !== file.size) {
      return fail("下载不完整", kept);
    }
    await ctx.store.writeBinary(vaultPath, bytes);
    ctx.downloaded.count += 1;
    const saved = { file, vaultPath, ok: true, reason: "", keptPrevious: false, downloaded: true };
    ctx.cache.set(file.key, saved);
    return saved;
  } catch (error) {
    if (isFatalApi(error)) throw error;
    return fail(reasonOf(error), kept);
  }
}

function localCopyIsComplete(localSize: number | null, remoteSize: number | null, listed: boolean, reuse: boolean): boolean {
  // An unchanged note keeps the files already next to it, including when the API sent no size.
  if (reuse && localSize !== 0 && (remoteSize == null || localSize == null || localSize === remoteSize)) return true;
  // An incomplete page is retried in full. Skip a managed file when its byte length matches,
  // or when the API gave no length and the copy on disk is non-empty.
  if (!listed || localSize == null) return false;
  if (remoteSize == null) return localSize > 0;
  return localSize === remoteSize && (localSize > 0 || remoteSize === 0);
}

async function downloadWithRefresh(ctx: AttachmentContext, file: RemoteFile): Promise<Uint8Array> {
  const download = ctx.source.download;
  if (!download) throw new AttachmentDownloadError(0, "无法下载附件");
  const pull = (url: string, internal: boolean, size: number | null) =>
    download.call(ctx.source, url, { authenticatedRetry: internal, size });
  try {
    return await pull(file.url, file.internal, file.size);
  } catch (error) {
    if (!(error instanceof AttachmentDownloadError) || !shouldRefreshLink(error)) throw error;
    const refreshed = await refreshDownloadUrl(ctx, file, error);
    if (!refreshed) throw error;
    return pull(file.url, file.internal, file.size);
  }
}

function shouldRefreshLink(error: AttachmentDownloadError): boolean {
  return error.status === 401 || error.status === 403 || error.status === 404;
}

async function refreshDownloadUrl(ctx: AttachmentContext, file: RemoteFile, error: AttachmentDownloadError): Promise<boolean> {
  if (file.blockId && ctx.source.refreshMedia) {
    try {
      const fresh = await ctx.source.refreshMedia(file.blockId);
      if (fresh?.url && fresh.url !== file.url) {
        applyFresh(file, fresh);
        return true;
      }
    } catch (refreshError) {
      if (isFatalApi(refreshError)) throw refreshError;
    }
  }
  if ((error.status !== 401 && error.status !== 403) || !file.internal || !file.pageId) return false;
  if (await freshMarkdownUrl(ctx, file)) return true;
  return freshPropertyUrl(ctx, file);
}

function applyFresh(file: RemoteFile, fresh: RemoteFile): void {
  file.url = fresh.url;
  file.internal = fresh.internal;
  if (typeof fresh.size === "number" && Number.isFinite(fresh.size)) file.size = fresh.size;
  if (fresh.contentType) file.contentType = fresh.contentType;
  if (!file.blockId && fresh.blockId) file.blockId = fresh.blockId;
  file.identities = [...new Set([...file.identities, ...fresh.identities, fresh.url])];
}

async function freshMarkdownUrl(ctx: AttachmentContext, file: RemoteFile): Promise<boolean> {
  const pageId = file.pageId;
  if (!pageId) return false;
  const candidates = await cachedMarkdownCandidates(ctx, pageId);
  const match = candidates.find((candidate) => sameMedia(candidate, file) && candidate.url !== file.url);
  if (!match) return false;
  const previous = file.url;
  file.url = match.url;
  file.identities = [...new Set([...file.identities, previous, ...match.identities, match.url])];
  return true;
}

async function cachedMarkdownCandidates(ctx: AttachmentContext, pageId: string): Promise<RemoteFile[]> {
  const cache = ctx.markdownRefresh ?? (ctx.markdownRefresh = new Map<string, Promise<RemoteFile[]>>());
  let pending = cache.get(pageId);
  if (!pending) {
    pending = ctx.source
      .readMarkdown(pageId)
      .then((markdown) => markdownFileCandidates(markdown))
      .catch((error: unknown) => {
        if (isFatalApi(error)) throw error;
        return [];
      });
    cache.set(pageId, pending);
  }
  return pending;
}

async function freshPropertyUrl(ctx: AttachmentContext, file: RemoteFile): Promise<boolean> {
  if (file.source !== "property" || !file.pageId) return false;
  const cache = ctx.refreshedNodes ?? (ctx.refreshedNodes = new Map<string, Promise<FlowNode | null>>());
  let pending = cache.get(file.pageId);
  if (!pending) {
    pending = ctx.source
      .getNode(file.pageId)
      .then((node) => node)
      .catch((error: unknown) => {
        if (isFatalApi(error)) throw error;
        return null;
      });
    cache.set(file.pageId, pending);
  }
  const node = await pending;
  const match = node?.files?.find((candidate) => candidate.key === file.key || sameMedia(candidate, file));
  if (!match || match.url === file.url) return false;
  const previous = file.url;
  file.url = match.url;
  file.internal = match.internal;
  if (typeof match.size === "number" && Number.isFinite(match.size)) file.size = match.size;
  file.identities = [...new Set([...file.identities, previous, ...match.identities, match.url])];
  return true;
}

function warningsFor(title: string, entries: SavedFile[]): string[] {
  const warnings: string[] = [];
  for (const entry of entries) {
    if (entry.ok || entry.warned) continue;
    entry.warned = true;
    warnings.push(`「${title}」的附件「${sanitizeLabel(entry.file.caption || entry.file.name)}」下载失败：${entry.reason}。`);
  }
  return warnings;
}

function managedPaths(notePath: string, entries: SavedFile[], dest: string): string[] {
  return [
    ...new Set(
      entries
        .filter((entry) => (entry.ok || entry.keptPrevious) && isInsideAttachmentDir(entry.vaultPath, notePath, dest))
        .map((entry) => entry.vaultPath),
    ),
  ].sort();
}

function isInsideAttachmentDir(filePath: string, notePath: string, dest: string): boolean {
  if (!notePath || !isInsideDest(filePath, dest)) return false;
  const dir = attachmentDir(notePath);
  return filePath.startsWith(`${dir}/`);
}

function placeHolder(entry: SavedFile, fromNote: string, embed: boolean): string {
  return attachmentMarkdown(entry, fromNote, embed);
}

function attachmentMarkdown(entry: SavedFile, fromNote: string, embed: boolean): string {
  const label = sanitizeLabel(entry.file.caption || entry.file.name);
  const target = markdownDest(relativePosix(fromNote, entry.vaultPath));
  if (entry.ok && embed && entry.file.kind === "image") return `![${label}](${target})`;
  if (entry.ok || entry.keptPrevious) {
    const link = `[${label}](${target})`;
    if (entry.ok) return link;
    return `未能更新附件「${label}」（${entry.reason}），仍保留上次的文件：${link}。原链接：${entry.file.url}`;
  }
  return `未能下载附件「${label}」（${entry.reason}）。原链接：${entry.file.url}`;
}

function appendUnplaced(markdown: string, entries: SavedFile[], fromNote: string, used: Set<string>, tabular: boolean): string {
  const pending = entries.filter((entry) => !used.has(entry.file.key) && !(tabular && entry.file.column));
  if (!pending.length) return markdown;
  const lines = ["", "## 附件", ""];
  for (const entry of pending) {
    used.add(entry.file.key);
    lines.push(placeHolder(entry, fromNote, true), "");
  }
  return `${markdown.replace(/\s*$/, "")}\n${lines.join("\n")}`;
}

function replaceInText(text: string, entries: SavedFile[], fromNote: string, used: Set<string>): string {
  const spans: Array<{ start: number; end: number; replacement: string }> = [];
  const consider = (start: number, end: number, url: string, embed: boolean, alt: string) => {
    const entry = entries.find((item) => urlMatches(url, item.file));
    if (!entry) return;
    used.add(entry.file.key);
    const replacement =
      entry.ok && embed && entry.file.kind === "image"
        ? `![${sanitizeLabel(alt || entry.file.caption || entry.file.name)}](${markdownDest(relativePosix(fromNote, entry.vaultPath))})`
        : attachmentMarkdown(entry, fromNote, embed);
    spans.push({ start, end, replacement });
  };
  for (const match of text.matchAll(/!\[([^\]]*)\]\(\s*<?(https?:\/\/[^)\s>]+)>?\s*\)/g)) {
    const index = match.index ?? 0;
    consider(index, index + match[0].length, match[2], true, match[1]);
  }
  for (const match of text.matchAll(/(?<!!)\[([^\]]*)\]\(\s*<?(https?:\/\/[^)\s>]+)>?\s*\)/g)) {
    const index = match.index ?? 0;
    consider(index, index + match[0].length, match[2], false, match[1]);
  }
  for (const match of text.matchAll(/<img\b[^>]*\bsrc=["'](https?:\/\/[^"']+)["'][^>]*>/gi)) {
    const index = match.index ?? 0;
    consider(index, index + match[0].length, match[1], true, "");
  }
  for (const match of text.matchAll(/<!--[\s\S]*?-->/g)) {
    const url = /https?:\/\/[^\s<>"')]+/.exec(match[0]);
    if (!url) continue;
    const index = match.index ?? 0;
    consider(index, index + match[0].length, url[0], true, "");
  }
  for (const match of text.matchAll(/https?:\/\/[^\s<>)\]]+/g)) {
    const index = match.index ?? 0;
    consider(index, index + match[0].length, match[0], false, "");
  }
  spans.sort((a, b) => a.start - b.start || b.end - a.end);
  const chosen: typeof spans = [];
  let cursor = -1;
  for (const span of spans) {
    if (span.start < cursor) continue;
    chosen.push(span);
    cursor = span.end;
  }
  let out = text;
  for (const span of chosen.sort((a, b) => b.start - a.start)) {
    out = `${out.slice(0, span.start)}${span.replacement}${out.slice(span.end)}`;
  }
  return out;
}

function rewriteOutsideCode(markdown: string, visit: (text: string) => string): string {
  const pattern = /```[\s\S]*?```/g;
  let out = "";
  let last = 0;
  for (const match of markdown.matchAll(pattern)) {
    const index = match.index ?? 0;
    out += visit(markdown.slice(last, index));
    out += match[0];
    last = index + match[0].length;
  }
  return out + visit(markdown.slice(last));
}

function markdownFileCandidates(markdown: string): RemoteFile[] {
  const found: RemoteFile[] = [];
  const seen = new Set<string>();
  const add = (url: string, asImage: boolean, caption: string) => {
    if (!isDownloadable(url, asImage)) return;
    const id = canonicalUrl(url) || url;
    if (seen.has(id)) return;
    seen.add(id);
    const name = nameFromUrl(url) || caption || (asImage ? "image" : "file");
    found.push({
      key: `md:${hashText(id).slice(0, 12)}`,
      blockId: null,
      source: "markdown",
      internal: hostAllowsAuth(url),
      kind: asImage ? "image" : kindFromHint(null, name),
      name,
      url,
      caption: caption || name,
      contentType: null,
      size: null,
      identities: identitiesFor(url),
    });
  };
  rewriteOutsideCode(markdown, (text) => {
    for (const match of text.matchAll(/!\[([^\]]*)\]\(\s*<?(https?:\/\/[^)\s>]+)>?\s*\)/g)) add(match[2], true, match[1].trim());
    for (const match of text.matchAll(/(?<!!)\[([^\]]*)\]\(\s*<?(https?:\/\/[^)\s>]+)>?\s*\)/g)) add(match[2], false, match[1].trim());
    for (const match of text.matchAll(/<!--([\s\S]*?)-->/g)) {
      const url = /https?:\/\/[^\s<>"')]+/.exec(match[1]);
      if (!url) continue;
      const imageLike = /image|audio|video|file|附件|图片|文件|音频|视频/i.test(match[1]);
      add(url[0], imageLike && !AUDIO_EXT.test(url[0]) && !VIDEO_EXT.test(url[0]), "");
    }
    return text;
  });
  return found;
}

function fileLike(content: Record<string, any>): { url: string; internal: boolean; contentType: string | null; size: number | null; ossName: string | null } | null {
  if (content.file && typeof content.file === "object" && typeof content.file.url === "string" && content.file.url) {
    return {
      url: content.file.url,
      internal: true,
      contentType: typeof content.file.content_type === "string" ? content.file.content_type : null,
      size: typeof content.file.size === "number" && Number.isFinite(content.file.size) ? content.file.size : null,
      ossName: typeof content.file.oss_name === "string" ? content.file.oss_name : null,
    };
  }
  if (content.external && typeof content.external.url === "string" && content.external.url) {
    return { url: content.external.url, internal: false, contentType: null, size: null, ossName: null };
  }
  return null;
}

function urlMatches(url: string, file: RemoteFile): boolean {
  if (file.identities.includes(url) || file.url === url) return true;
  const canonical = canonicalUrl(url);
  if (canonical && (file.identities.includes(canonical) || canonicalUrl(file.url) === canonical)) return true;
  const path = objectPath(url);
  if (!path) return false;
  if (objectPath(file.url) === path) return true;
  return file.identities.some((identity) => identity === path || objectPath(identity) === path);
}

function sameMedia(a: RemoteFile, b: RemoteFile): boolean {
  return a.key === b.key || urlMatches(a.url, b) || urlMatches(b.url, a);
}

function identitiesFor(url: string, ossName?: string | null): string[] {
  const ids = new Set<string>([url]);
  const canonical = canonicalUrl(url);
  if (canonical) ids.add(canonical);
  if (ossName && ossName.includes("/") && ossName.length > 8) ids.add(ossName);
  return [...ids];
}

function canonicalUrl(url: string): string | null {
  try {
    const parsed = new URL(url);
    return `${parsed.origin}${decodeURIComponent(parsed.pathname)}`;
  } catch {
    return null;
  }
}

/** Storage key shared by cdn.flowus.cn and cdn2.flowus.cn, ignoring the signed query. */
function objectPath(value: string): string | null {
  if (!value) return null;
  if (!/^https?:\/\//i.test(value)) return storageKey(safeDecode(value).replace(/^\/+/, ""));
  try {
    const parsed = new URL(value);
    if (!isCdnHost(parsed.hostname)) return null;
    return storageKey(safeDecode(parsed.pathname).replace(/^\/+/, ""));
  } catch {
    return null;
  }
}

function storageKey(path: string): string | null {
  if (path.length <= 8 || !path.includes("/")) return null;
  return path;
}

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function isCdnHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  if (host === "flowus.cn" || host === "allflow.cn" || host === "api.flowus.cn" || host === "api.allflow.cn") return false;
  return host.endsWith(".flowus.cn") || host.endsWith(".allflow.cn");
}

function isDownloadable(url: string, asImage: boolean): boolean {
  if (!/^https?:\/\//i.test(url)) return false;
  if (asImage || hostAllowsAuth(url)) return true;
  return FILE_EXT.test(pathnameOf(url));
}

function hostAllowsAuth(url: string): boolean {
  try {
    const host = new URL(url).hostname.toLowerCase();
    return host === "flowus.cn" || host.endsWith(".flowus.cn") || host === "allflow.cn" || host.endsWith(".allflow.cn");
  } catch {
    return false;
  }
}

function nameFromUrl(url: string): string {
  const base = pathnameOf(url).split("/").filter(Boolean).pop() ?? "";
  try {
    return decodeURIComponent(base);
  } catch {
    return base;
  }
}

function nameFromOss(ossName: string | null): string {
  if (!ossName) return "";
  return ossName.split("/").filter(Boolean).pop() ?? "";
}

function pathnameOf(url: string): string {
  try {
    return decodeURIComponent(new URL(url).pathname);
  } catch {
    return url.split("?")[0] ?? url;
  }
}

function kindFromHint(contentType: string | null, name: string): RemoteFileKind {
  const type = (contentType ?? "").toLowerCase();
  if (type.startsWith("image/")) return "image";
  if (type.startsWith("audio/")) return "audio";
  if (type.startsWith("video/")) return "video";
  const ext = extensionOf(name);
  if (IMAGE_EXT.test(ext)) return "image";
  if (AUDIO_EXT.test(ext)) return "audio";
  if (VIDEO_EXT.test(ext)) return "video";
  return "file";
}

function extFromMime(contentType: string | null): string {
  if (!contentType) return "";
  return MIME_EXT[contentType.toLowerCase()] ?? "";
}

function extFromUrl(url: string): string {
  const ext = extensionOf(pathnameOf(url));
  return FILE_EXT.test(ext) || IMAGE_EXT.test(ext) ? ext : "";
}

function extensionOf(name: string): string {
  const match = /(\.[A-Za-z0-9]{1,8})$/.exec(name.split("?")[0] ?? name);
  return match ? match[1].toLowerCase() : "";
}

function defaultExt(kind: RemoteFileKind): string {
  if (kind === "image") return ".png";
  if (kind === "audio") return ".mp3";
  if (kind === "video") return ".mp4";
  return ".bin";
}

function defaultLabel(kind: RemoteFileKind): string {
  if (kind === "image") return "图片";
  if (kind === "audio") return "音频";
  if (kind === "video") return "视频";
  return "文件";
}

function sanitizeLabel(value: string): string {
  const cleaned = value.replace(/[\[\]|<>]/g, "").replace(/\s+/g, " ").trim();
  return cleaned || "附件";
}

function markdownDest(relative: string): string {
  return `<${relative.replace(/[<>]/g, "")}>`;
}

function sanitizeFileComponent(name: string): string {
  const base = name.split(/[\\/]/).pop() ?? "";
  const cleaned = base
    .replace(/[\u0000-\u001f]/g, "")
    .replace(/[\\/:*?"<>|#^[\]%]/g, "-")
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^[-.]+|[-.]+$/g, "");
  return cleaned || "file";
}

function splitExt(filename: string): { base: string; ext: string } {
  const match = /^(.*?)(\.[A-Za-z0-9]{1,8})$/.exec(filename);
  if (!match) return { base: filename, ext: "" };
  return { base: match[1] || "file", ext: match[2].toLowerCase() };
}

function limitFileName(name: string): string {
  if (name.length <= 100) return name;
  const { base, ext } = splitExt(name);
  return `${base.slice(0, Math.max(1, 100 - ext.length))}${ext}`;
}

function shortId(key: string): string {
  const compact = key.toLowerCase().replace(/[^a-z0-9]/g, "");
  if (compact.length >= 8) return compact.slice(0, 8);
  return hashText(key).slice(0, 8);
}

function matchingManagedPath(file: RemoteFile, previous: string[]): string | null {
  const prefix = `${shortId(file.key)}-`;
  return (
    previous.find((path) => {
      const name = path.split("/").pop()?.toLowerCase() ?? "";
      return name.startsWith(prefix);
    }) ?? null
  );
}

function reasonOf(error: unknown): string {
  if (error instanceof AttachmentDownloadError) {
    if (error.status === 401 || error.status === 403) return "链接无效或已过期";
    if (error.status === 404) return "文件不存在";
    if (error.status === 206 || /不完整/.test(error.message)) return "下载不完整";
    if (error.status === 0 && /超时/.test(error.message)) return error.message;
    if (error.status === 0) return "网络失败或超时";
    return `下载失败（HTTP ${error.status}）`;
  }
  return "下载失败";
}

function isFatalApi(error: unknown): boolean {
  return error instanceof FlowUsApiError && (error.status === 401 || error.status === 429 || error.status === 503 || error.status === 0);
}

const IMAGE_EXT = /^\.(png|jpe?g|gif|webp|svg|bmp|tiff?|heic|heif|ico)$/i;
const AUDIO_EXT = /^\.(mp3|wav|ogg|m4a|aac|flac)$/i;
const VIDEO_EXT = /^\.(mp4|webm|mov|m4v|mkv)$/i;
const FILE_EXT = /\.(png|jpe?g|gif|webp|svg|bmp|tiff?|heic|pdf|zip|rar|gz|7z|docx?|xlsx?|pptx?|txt|csv|md|mp3|wav|ogg|m4a|mp4|webm|mov|json|xml)$/i;

const MIME_EXT: Record<string, string> = {
  "image/jpeg": ".jpg",
  "image/png": ".png",
  "image/gif": ".gif",
  "image/webp": ".webp",
  "image/svg+xml": ".svg",
  "image/bmp": ".bmp",
  "image/tiff": ".tif",
  "audio/mpeg": ".mp3",
  "audio/wav": ".wav",
  "audio/ogg": ".ogg",
  "video/mp4": ".mp4",
  "video/webm": ".webm",
  "video/quicktime": ".mov",
  "application/pdf": ".pdf",
  "application/zip": ".zip",
  "application/json": ".json",
  "text/plain": ".txt",
  "text/csv": ".csv",
  "text/markdown": ".md",
};
