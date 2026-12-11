/**
 * Path confinement for every tool that reads or writes files on the host:
 * import_har, import_openapi, run_collection, list_collections, save_request and save_collection.
 *
 * Every file path an MCP client passes is resolved against the workspace directory and rejected
 * if it points outside it, including through `..` segments, absolute paths elsewhere on disk, or
 * symlinks whose target is outside.
 *
 * The workspace is the server's working directory by default and can be set with the
 * LUNGE_WORKSPACE_DIR environment variable when the server is launched. It is deliberately
 * not settable through a tool call, so a client cannot widen it at runtime.
 */
import { realpathSync, existsSync, statSync } from "node:fs";
import { resolve, relative, isAbsolute, dirname, basename, extname, sep } from "node:path";

export const WORKSPACE_DIR_ENV = "LUNGE_WORKSPACE_DIR";
export const COLLECTION_EXTENSIONS: readonly string[] = [".json", ".yaml", ".yml"];

/** Raised when a supplied path is outside the workspace directory or otherwise invalid. */
export class PathNotAllowedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PathNotAllowedError";
  }
}

/** The workspace directory, canonicalised (symlinks resolved). */
export function workspaceRoot(env: NodeJS.ProcessEnv = process.env, cwd: string = process.cwd()): string {
  const configured = env[WORKSPACE_DIR_ENV]?.trim();
  const root = resolve(cwd, configured || ".");
  try {
    return realpathSync(root);
  } catch {
    throw new PathNotAllowedError(`workspace directory does not exist: ${root} (set ${WORKSPACE_DIR_ENV} to an existing directory)`);
  }
}

/** True when `target` is `root` itself or somewhere below it. Both must already be absolute. */
export function isInside(root: string, target: string): boolean {
  const rel = relative(root, target);
  if (rel === "") return true;
  return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

function checkInput(input: string): void {
  if (typeof input !== "string" || input.trim() === "") throw new PathNotAllowedError("path must be a non-empty string");
  if (input.includes("\0")) throw new PathNotAllowedError("path must not contain NUL bytes");
}

function outside(input: string, root: string): PathNotAllowedError {
  return new PathNotAllowedError(
    `path "${input}" is outside the workspace directory ${root}. ` +
      `Use a path inside it, or start the server with ${WORKSPACE_DIR_ENV} set to the folder that holds your files.`,
  );
}

/** Lexical check, then the canonical path of an existing entry, which must also be inside. */
function resolveExisting(input: string, root: string, kind: string): string {
  checkInput(input);
  const candidate = resolve(root, input);
  if (!isInside(root, candidate)) throw outside(input, root);
  let real: string;
  try {
    real = realpathSync(candidate);
  } catch {
    throw new PathNotAllowedError(`${kind} not found: ${input}`);
  }
  // A symlink inside the workspace may point anywhere; check where it really lands.
  if (!isInside(root, real)) throw outside(input, root);
  return real;
}

/**
 * Resolve a file the server will read. Relative paths are taken relative to the workspace;
 * absolute paths are accepted only when they already point inside it.
 * Returns the canonical (symlink-free) path, which is what the caller must read.
 */
export function resolveReadPath(input: string, root: string = workspaceRoot()): string {
  return resolveExisting(input, root, "file");
}

/** Resolve a directory the server will scan. */
export function resolveDirPath(input: string, root: string = workspaceRoot()): string {
  const real = resolveExisting(input, root, "directory");
  if (!statSync(real).isDirectory()) throw new PathNotAllowedError(`not a directory: ${input}`);
  return real;
}

/**
 * Resolve a file the server will write. It must be inside the workspace, end in one of
 * `extensions`, sit in an existing folder, and, if a file is already there, must not be a
 * symlink that leads outside.
 */
export function resolveWritePath(
  input: string,
  root: string = workspaceRoot(),
  extensions: readonly string[] = COLLECTION_EXTENSIONS,
): string {
  checkInput(input);
  const candidate = resolve(root, input);
  if (!isInside(root, candidate)) throw outside(input, root);
  if (!extensions.includes(extname(candidate).toLowerCase())) {
    throw new PathNotAllowedError(`file must end in ${extensions.join(", ")}: ${input}`);
  }
  let parent: string;
  try {
    parent = realpathSync(dirname(candidate));
  } catch {
    throw new PathNotAllowedError(`folder does not exist: ${input}`);
  }
  if (!isInside(root, parent)) throw outside(input, root);
  if (existsSync(candidate)) {
    const real = realpathSync(candidate);
    if (!isInside(root, real)) throw outside(input, root);
    return real;
  }
  return resolve(parent, basename(candidate));
}

/**
 * Turn a file read/parse failure into a message that is safe to return to the client.
 * Parser errors from JSON.parse and the YAML parser quote the start of the input, so their
 * text is never passed through; file system errors are reduced to their kind.
 */
export function fileErrorMessage(e: unknown): string {
  if (e instanceof PathNotAllowedError) return e.message;
  const err = e as { code?: unknown; name?: unknown } | null;
  const code = err && typeof err.code === "string" ? err.code : undefined;
  if (code === "ENOENT") return "file not found";
  if (code === "EACCES" || code === "EPERM") return "permission denied";
  if (code === "EISDIR") return "path is a directory, not a file";
  if (e instanceof SyntaxError) return "file is not valid JSON";
  const name = err && typeof err.name === "string" ? err.name : "";
  if (name.startsWith("YAML")) return "file is not valid YAML";
  return "could not read or parse the file";
}
