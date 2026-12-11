/**
 * Path confinement for the import tools (`import_har`, `import_openapi`).
 *
 * Every file path an MCP client passes to an importer is resolved against an allowed
 * import directory and rejected if it points outside it, including through `..`
 * segments, absolute paths elsewhere on disk, or symlinks whose target is outside.
 *
 * The directory is the server's working directory by default and can be set with the
 * LUNGE_IMPORT_DIR environment variable when the server is launched. It is deliberately
 * not settable through a tool call, so a client cannot widen it at runtime.
 */
import { realpathSync, existsSync } from "node:fs";
import { resolve, relative, isAbsolute, dirname, basename, extname, sep } from "node:path";

export const IMPORT_DIR_ENV = "LUNGE_IMPORT_DIR";

/** Raised when a supplied path is outside the allowed import directory or otherwise invalid. */
export class ImportPathError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ImportPathError";
  }
}

/** The allowed import directory, canonicalised (symlinks resolved). */
export function importRoot(env: NodeJS.ProcessEnv = process.env, cwd: string = process.cwd()): string {
  const configured = env[IMPORT_DIR_ENV]?.trim();
  const root = resolve(cwd, configured || ".");
  try {
    return realpathSync(root);
  } catch {
    throw new ImportPathError(`import directory does not exist: ${root} (set ${IMPORT_DIR_ENV} to an existing directory)`);
  }
}

function isInside(root: string, target: string): boolean {
  const rel = relative(root, target);
  if (rel === "") return true;
  return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

function checkInput(input: string): void {
  if (typeof input !== "string" || input.trim() === "") throw new ImportPathError("path must be a non-empty string");
  if (input.includes("\0")) throw new ImportPathError("path must not contain NUL bytes");
}

function outside(input: string, root: string): ImportPathError {
  return new ImportPathError(
    `path "${input}" is outside the allowed import directory ${root}. ` +
      `Use a path inside it, or start the server with ${IMPORT_DIR_ENV} set to the folder that holds your files.`,
  );
}

/**
 * Resolve a path the importer will read. Relative paths are taken relative to the import
 * directory; absolute paths are accepted only when they already point inside it.
 * Returns the canonical (symlink-free) path, which is what the caller must read.
 */
export function resolveImportReadPath(input: string, root: string = importRoot()): string {
  checkInput(input);
  const candidate = resolve(root, input);
  if (!isInside(root, candidate)) throw outside(input, root);
  let real: string;
  try {
    real = realpathSync(candidate);
  } catch {
    throw new ImportPathError(`file not found: ${input}`);
  }
  // A symlink inside the directory may point anywhere; check where it really lands.
  if (!isInside(root, real)) throw outside(input, root);
  return real;
}

const OUT_EXTENSIONS = new Set([".json", ".yaml", ".yml"]);

/**
 * Resolve a path the importer will write (`out`). It must be inside the import directory,
 * end in .json/.yaml/.yml, sit in an existing folder, and, if a file is already there,
 * must not be a symlink that leads outside.
 */
export function resolveImportWritePath(input: string, root: string = importRoot()): string {
  checkInput(input);
  const candidate = resolve(root, input);
  if (!isInside(root, candidate)) throw outside(input, root);
  if (!OUT_EXTENSIONS.has(extname(candidate).toLowerCase())) {
    throw new ImportPathError(`out must end in .json, .yaml or .yml: ${input}`);
  }
  let parent: string;
  try {
    parent = realpathSync(dirname(candidate));
  } catch {
    throw new ImportPathError(`folder does not exist for out: ${input}`);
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
 * Turn an importer failure into a message that is safe to return to the client.
 * Parser errors from JSON.parse and the YAML parser quote the start of the input, so their
 * text is never passed through; file system errors are reduced to their kind.
 */
export function importErrorMessage(e: unknown): string {
  if (e instanceof ImportPathError) return e.message;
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
