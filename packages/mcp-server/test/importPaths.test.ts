import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, realpathSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ImportPathError,
  importErrorMessage,
  importRoot,
  resolveImportReadPath,
  resolveImportWritePath,
} from "../src/importPaths.ts";

function sandbox() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "lunge-import-")));
  const root = join(base, "project");
  const outsideDir = join(base, "outside");
  mkdirSync(join(root, "hars"), { recursive: true });
  mkdirSync(outsideDir);
  writeFileSync(join(root, "hars", "ok.har"), JSON.stringify({ log: { entries: [] } }));
  writeFileSync(join(outsideDir, "secret.txt"), "root:x:0:0:root:/root:/bin/bash\n");
  return { base, root, outsideDir, cleanup: () => rmSync(base, { recursive: true, force: true }) };
}

test("accepts a relative path inside the import directory", () => {
  const s = sandbox();
  try {
    assert.equal(resolveImportReadPath("hars/ok.har", s.root), join(s.root, "hars", "ok.har"));
    assert.equal(resolveImportReadPath("./hars/../hars/ok.har", s.root), join(s.root, "hars", "ok.har"));
  } finally {
    s.cleanup();
  }
});

test("accepts an absolute path only when it is inside the import directory", () => {
  const s = sandbox();
  try {
    assert.equal(resolveImportReadPath(join(s.root, "hars", "ok.har"), s.root), join(s.root, "hars", "ok.har"));
  } finally {
    s.cleanup();
  }
});

test("rejects absolute paths outside the import directory", () => {
  const s = sandbox();
  try {
    assert.throws(() => resolveImportReadPath("/etc/passwd", s.root), ImportPathError);
    assert.throws(() => resolveImportReadPath(join(s.outsideDir, "secret.txt"), s.root), ImportPathError);
  } finally {
    s.cleanup();
  }
});

test("rejects ../ escapes", () => {
  const s = sandbox();
  try {
    for (const p of ["../outside/secret.txt", "hars/../../outside/secret.txt", "../../../../../../etc/passwd", ".."]) {
      assert.throws(() => resolveImportReadPath(p, s.root), ImportPathError, p);
    }
  } finally {
    s.cleanup();
  }
});

test("does not mistake a sibling folder with the same prefix for the import directory", () => {
  const s = sandbox();
  try {
    mkdirSync(join(s.base, "project-evil"));
    writeFileSync(join(s.base, "project-evil", "x.har"), "{}");
    assert.throws(() => resolveImportReadPath("../project-evil/x.har", s.root), ImportPathError);
    assert.throws(() => resolveImportReadPath(join(s.base, "project-evil", "x.har"), s.root), ImportPathError);
  } finally {
    s.cleanup();
  }
});

test("rejects symlinks that lead outside the import directory", () => {
  const s = sandbox();
  try {
    symlinkSync(join(s.outsideDir, "secret.txt"), join(s.root, "link.har"));
    symlinkSync(s.outsideDir, join(s.root, "linkdir"));
    symlinkSync("/etc/passwd", join(s.root, "passwd.har"));
    assert.throws(() => resolveImportReadPath("link.har", s.root), ImportPathError);
    assert.throws(() => resolveImportReadPath("linkdir/secret.txt", s.root), ImportPathError);
    assert.throws(() => resolveImportReadPath("passwd.har", s.root), ImportPathError);
  } finally {
    s.cleanup();
  }
});

test("follows symlinks that stay inside the import directory", () => {
  const s = sandbox();
  try {
    symlinkSync(join(s.root, "hars", "ok.har"), join(s.root, "alias.har"));
    assert.equal(resolveImportReadPath("alias.har", s.root), join(s.root, "hars", "ok.har"));
  } finally {
    s.cleanup();
  }
});

test("rejects empty paths and NUL bytes", () => {
  const s = sandbox();
  try {
    assert.throws(() => resolveImportReadPath("", s.root), ImportPathError);
    assert.throws(() => resolveImportReadPath("hars/ok.har\0.txt", s.root), ImportPathError);
  } finally {
    s.cleanup();
  }
});

test("a missing file gives a plain not-found message", () => {
  const s = sandbox();
  try {
    assert.throws(() => resolveImportReadPath("nope.har", s.root), /file not found: nope\.har/);
  } finally {
    s.cleanup();
  }
});

test("out must stay inside the import directory, use a collection extension, and not follow a symlink out", () => {
  const s = sandbox();
  try {
    assert.equal(resolveImportWritePath("cols/../out.yaml", s.root), join(s.root, "out.yaml"));
    assert.throws(() => resolveImportWritePath("../outside/out.yaml", s.root), ImportPathError);
    assert.throws(() => resolveImportWritePath("/tmp/out.yaml", s.root), ImportPathError);
    assert.throws(() => resolveImportWritePath("out.sh", s.root), ImportPathError);
    assert.throws(() => resolveImportWritePath("missing-dir/out.json", s.root), ImportPathError);
    symlinkSync(join(s.outsideDir, "target.json"), join(s.root, "trap.json"));
    writeFileSync(join(s.outsideDir, "target.json"), "{}");
    assert.throws(() => resolveImportWritePath("trap.json", s.root), ImportPathError);
    symlinkSync(s.outsideDir, join(s.root, "outlink"));
    assert.throws(() => resolveImportWritePath("outlink/new.yaml", s.root), ImportPathError);
  } finally {
    s.cleanup();
  }
});

test("import directory defaults to the working directory and can be set with LUNGE_IMPORT_DIR", () => {
  const s = sandbox();
  try {
    assert.equal(importRoot({}, s.root), s.root);
    assert.equal(importRoot({ LUNGE_IMPORT_DIR: "hars" }, s.root), join(s.root, "hars"));
    assert.equal(importRoot({ LUNGE_IMPORT_DIR: s.outsideDir }, s.root), s.outsideDir);
    assert.throws(() => importRoot({ LUNGE_IMPORT_DIR: "does-not-exist" }, s.root), ImportPathError);
  } finally {
    s.cleanup();
  }
});

test("error messages never echo file contents", () => {
  const s = sandbox();
  try {
    const secret = readFileSync(join(s.outsideDir, "secret.txt"), "utf8");
    let parseError: unknown;
    try {
      JSON.parse(secret);
    } catch (e) {
      parseError = e;
    }
    // The raw JSON.parse message is exactly what 1.3.2 returned to the client.
    assert.match(String((parseError as Error).message), /root:x/);
    const msg = importErrorMessage(parseError);
    assert.equal(msg, "file is not valid JSON");
    assert.doesNotMatch(msg, /root/);

    const yamlLike = Object.assign(new Error('Nested mappings are not allowed: "root:x:0:0"'), { name: "YAMLParseError" });
    assert.equal(importErrorMessage(yamlLike), "file is not valid YAML");
    assert.equal(importErrorMessage(Object.assign(new Error("ENOENT: no such file or directory, open '/etc/x'"), { code: "ENOENT" })), "file not found");
    assert.equal(importErrorMessage(Object.assign(new Error("EACCES: open '/root/x'"), { code: "EACCES" })), "permission denied");
    assert.equal(importErrorMessage(new Error("something with /etc/shadow contents")), "could not read or parse the file");
  } finally {
    s.cleanup();
  }
});
