import type { ResourceScope } from "../core/model";

/**
 * Workspace directory endpoints are workspace-scoped tools.
 * A missing or unknown X-Resource-Scope must not enable them.
 * If the header and credential disagree, keep the tighter boundary.
 */
export function allowsWorkspaceDirectory(
  header: string | null | undefined,
  credentialScope: string | null | undefined,
): boolean {
  if (header !== "workspace") return false;
  if (credentialScope === "pages") return false;
  return true;
}

export function asResourceScope(value: string | null | undefined): ResourceScope {
  return value === "workspace" ? "workspace" : "pages";
}

export function readAccess(scopes: string[], capabilities: Record<string, boolean> | undefined): {
  pages: boolean;
  blocks: boolean;
  databases: boolean;
} {
  if (scopes.length > 0) {
    const granted = new Set(scopes);
    return {
      pages: granted.has("pages.read"),
      blocks: granted.has("blocks.read"),
      databases: granted.has("databases.read"),
    };
  }
  const cap = capabilities ?? {};
  const readContent = cap.readContent === true;
  return {
    pages: cap["pages.read"] === true || readContent,
    blocks: cap["blocks.read"] === true || readContent,
    databases: cap["databases.read"] === true || readContent,
  };
}
