export type PageType = "page" | "folder" | "database" | "mind_map";

export type ResourceScope = "workspace" | "pages";

export type RemoteFileKind = "image" | "file" | "audio" | "video";

/** A downloadable FlowUs file, image, audio, or video. */
export interface RemoteFile {
  key: string;
  blockId: string | null;
  source: "block" | "markdown" | "property";
  /** Temporary FlowUs file. External URLs must not receive the API token. */
  internal: boolean;
  kind: RemoteFileKind;
  name: string;
  url: string;
  caption: string;
  contentType: string | null;
  size: number | null;
  /** URL strings and path identities used to rewrite markdown. */
  identities: string[];
  column?: string;
  /** Page that owns this file, when known. Used to refresh a signed CDN URL. */
  pageId?: string;
}

export interface MediaListing {
  files: RemoteFile[];
  truncated: boolean;
}

export interface FlowNode {
  id: string;
  title: string;
  pageType: PageType;
  parentId: string | null;
  url: string;
  lastEditedTime: string;
  hasChildren: boolean;
  icon: string | null;
  inTrash: boolean;
  isRecord: boolean;
  cells?: Record<string, string>;
  files?: RemoteFile[];
}

export interface DatabaseSnapshot {
  id: string;
  title: string;
  description: string;
  url: string;
  lastEditedTime: string;
  columns: string[];
  rows: Array<{ id: string; title: string; cells: Record<string, string>; node: FlowNode }>;
}

export interface Identity {
  botName: string;
  workspaceId: string;
  workspaceName: string;
  resourceScope: ResourceScope;
  useWorkspaceDirectory: boolean;
  scopes: string[];
  exportDisabled: boolean;
  planType: string;
  canReadPages: boolean;
  canReadBlocks: boolean;
  canReadDatabases: boolean;
}

export interface FlowUsSource {
  identify(): Promise<Identity>;
  listRoots(): Promise<FlowNode[]>;
  listChildren(parentId: string): Promise<FlowNode[]>;
  getNode(pageId: string): Promise<FlowNode>;
  readMarkdown(pageId: string): Promise<string>;
  readMindMap(pageId: string): Promise<string>;
  readDatabase(databaseId: string): Promise<DatabaseSnapshot>;
  /** Direct children that are image, file, audio, or video blocks. Block calls use the API budget. */
  listMedia?(pageId: string): Promise<MediaListing>;
  /** Re-read one block to obtain a fresh temporary URL. */
  refreshMedia?(blockId: string): Promise<RemoteFile | null>;
  /**
   * Download file bytes from a temporary or external URL.
   * This must not go through the FlowUs JSON rate budget.
   * authenticatedRetry sends the bearer token only after a 401/403, and only when the caller allows it.
   * size is the remote byte length when the API provided one. It sizes the download timeout and
   * rejects a body that arrived short. timeoutMs overrides that deadline when set.
   */
  download?(
    url: string,
    options?: { authenticatedRetry?: boolean; size?: number | null; timeoutMs?: number },
  ): Promise<Uint8Array>;
  /** Limits hit while listing. The engine surfaces these and the client clears them. */
  takeLimits?(): string[];
}

export interface StoredFile {
  path: string;
  content: string;
}

export interface NoteStore {
  list(destFolder: string): Promise<StoredFile[]>;
  write(path: string, content: string): Promise<void>;
  remove(path: string): Promise<void>;
  ensureFolder(path: string): Promise<void>;
  cleanupEmptyDirs(destFolder: string): Promise<void>;
  writeBinary(path: string, bytes: Uint8Array): Promise<void>;
  readBinary(path: string): Promise<Uint8Array | null>;
  exists(path: string): Promise<boolean>;
  /** Byte length of a vault file, without reading it. Missing files return null. */
  byteSize?(path: string): Promise<number | null>;
}

export interface SyncResult {
  created: number;
  updated: number;
  unchanged: number;
  skippedLocal: number;
  failed: number;
  errors: string[];
  /** Files actually written during this run. Reused attachments are not counted. */
  attachments: number;
  summary: string;
}
