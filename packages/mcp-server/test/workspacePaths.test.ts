import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, realpathSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  PathNotAllowedError,
  fileErrorMessage,
  workspaceRoot,
  resolveReadPath,
  resolveWritePath,
  resolveDirPath,
  isInside,
} from "../src/workspacePaths.ts";

function sandbox() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "lunge-ws-")));
  const root = join(base, "project");
  const outsideDir = join(base, "outside");
  mkdirSync(join(root, "hars"), { recursive: true });
  mkdirSync(outsideDir);
  writeFileSync(join(root, "hars", "ok.har"), JSON.stringify({ log: { entries: [] } }));
  writeFileSync(join(outsideDir, "secret.txt"), "root:x:0:0:root:/root:/bin/bash\n");
  return { base, root, outsideDir, cleanup: () => rmSync(base, { recursive: true, force: true }) };
}

test("accepts a relative path inside the workspace", () => {
  const s = sandbox();
  try {
    assert.equal(resolveReadPath("hars/ok.har", s.root), join(s.root, "hars", "ok.har"));
    assert.equal(resolveReadPath("./hars/../hars/ok.har", s.root), join(s.root, "hars", "ok.har"));
  } finally {
    s.cleanup();
  }
});

test("accepts an absolute path only when it is inside the workspace", () => {
  const s = sandbox();
  try {
    assert.equal(resolveReadPath(join(s.root, "hars", "ok.har"), s.root), join(s.root, "hars", "ok.har"));
  } finally {
    s.cleanup();
  }
});

test("rejects absolute paths outside the workspace", () => {
  const s = sandbox();
  try {
    assert.throws(() => resolveReadPath("/etc/passwd", s.root), PathNotAllowedError);
    assert.throws(() => resolveReadPath(join(s.outsideDir, "secret.txt"), s.root), PathNotAllowedError);
  } finally {
    s.cleanup();
  }
});

test("rejects ../ escapes", () => {
  const s = sandbox();
  try {
    for (const p of ["../outside/secret.txt", "hars/../../outside/secret.txt", "../../../../../../etc/passwd", ".."]) {
      assert.throws(() => resolveReadPath(p, s.root), PathNotAllowedError, p);
    }
  } finally {
    s.cleanup();
  }
});

test("does not mistake a sibling folder with the same prefix for the workspace", () => {
  const s = sandbox();
  try {
    mkdirSync(join(s.base, "project-evil"));
    writeFileSync(join(s.base, "project-evil", "x.har"), "{}");
    assert.throws(() => resolveReadPath("../project-evil/x.har", s.root), PathNotAllowedError);
    assert.throws(() => resolveReadPath(join(s.base, "project-evil", "x.har"), s.root), PathNotAllowedError);
  } finally {
    s.cleanup();
  }
});

test("rejects symlinks that lead outside the workspace", () => {
  const s = sandbox();
  try {
    symlinkSync(join(s.outsideDir, "secret.txt"), join(s.root, "link.har"));
    symlinkSync(s.outsideDir, join(s.root, "linkdir"));
    symlinkSync("/etc/passwd", join(s.root, "passwd.har"));
    assert.throws(() => resolveReadPath("link.har", s.root), PathNotAllowedError);
    assert.throws(() => resolveReadPath("linkdir/secret.txt", s.root), PathNotAllowedError);
    assert.throws(() => resolveReadPath("passwd.har", s.root), PathNotAllowedError);
  } finally {
    s.cleanup();
  }
});

test("follows symlinks that stay inside the workspace", () => {
  const s = sandbox();
  try {
    symlinkSync(join(s.root, "hars", "ok.har"), join(s.root, "alias.har"));
    assert.equal(resolveReadPath("alias.har", s.root), join(s.root, "hars", "ok.har"));
  } finally {
    s.cleanup();
  }
});

test("rejects empty paths and NUL bytes", () => {
  const s = sandbox();
  try {
    assert.throws(() => resolveReadPath("", s.root), PathNotAllowedError);
    assert.throws(() => resolveReadPath("hars/ok.har\0.txt", s.root), PathNotAllowedError);
  } finally {
    s.cleanup();
  }
});

test("a missing file gives a plain not-found message", () => {
  const s = sandbox();
  try {
    assert.throws(() => resolveReadPath("nope.har", s.root), /file not found: nope\.har/);
  } finally {
    s.cleanup();
  }
});

test("out must stay inside the workspace, use a collection extension, and not follow a symlink out", () => {
  const s = sandbox();
  try {
    assert.equal(resolveWritePath("cols/../out.yaml", s.root), join(s.root, "out.yaml"));
    assert.throws(() => resolveWritePath("../outside/out.yaml", s.root), PathNotAllowedError);
    assert.throws(() => resolveWritePath("/tmp/out.yaml", s.root), PathNotAllowedError);
    assert.throws(() => resolveWritePath("out.sh", s.root), PathNotAllowedError);
    assert.throws(() => resolveWritePath("missing-dir/out.json", s.root), PathNotAllowedError);
    symlinkSync(join(s.outsideDir, "target.json"), join(s.root, "trap.json"));
    writeFileSync(join(s.outsideDir, "target.json"), "{}");
    assert.throws(() => resolveWritePath("trap.json", s.root), PathNotAllowedError);
    symlinkSync(s.outsideDir, join(s.root, "outlink"));
    assert.throws(() => resolveWritePath("outlink/new.yaml", s.root), PathNotAllowedError);
  } finally {
    s.cleanup();
  }
});

test("workspace defaults to the working directory and can be set with LUNGE_WORKSPACE_DIR", () => {
  const s = sandbox();
  try {
    assert.equal(workspaceRoot({}, s.root), s.root);
    assert.equal(workspaceRoot({ LUNGE_WORKSPACE_DIR: "hars" }, s.root), join(s.root, "hars"));
    assert.equal(workspaceRoot({ LUNGE_WORKSPACE_DIR: s.outsideDir }, s.root), s.outsideDir);
    assert.throws(() => workspaceRoot({ LUNGE_WORKSPACE_DIR: "does-not-exist" }, s.root), PathNotAllowedError);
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
    const msg = fileErrorMessage(parseError);
    assert.equal(msg, "file is not valid JSON");
    assert.doesNotMatch(msg, /root/);

    const yamlLike = Object.assign(new Error('Nested mappings are not allowed: "root:x:0:0"'), { name: "YAMLParseError" });
    assert.equal(fileErrorMessage(yamlLike), "file is not valid YAML");
    assert.equal(fileErrorMessage(Object.assign(new Error("ENOENT: no such file or directory, open '/etc/x'"), { code: "ENOENT" })), "file not found");
    assert.equal(fileErrorMessage(Object.assign(new Error("EACCES: open '/root/x'"), { code: "EACCES" })), "permission denied");
    assert.equal(fileErrorMessage(new Error("something with /etc/shadow contents")), "could not read or parse the file");
  } finally {
    s.cleanup();
  }
});

test("directories to scan must be inside the workspace, including through symlinks", () => {
  const s = sandbox();
  try {
    assert.equal(resolveDirPath("hars", s.root), join(s.root, "hars"));
    assert.equal(resolveDirPath(".", s.root), s.root);
    assert.throws(() => resolveDirPath("..", s.root), PathNotAllowedError);
    assert.throws(() => resolveDirPath("/etc", s.root), PathNotAllowedError);
    symlinkSync(s.outsideDir, join(s.root, "linkdir"));
    assert.throws(() => resolveDirPath("linkdir", s.root), PathNotAllowedError);
    assert.throws(() => resolveDirPath("hars/ok.har", s.root), /not a directory/);
  } finally {
    s.cleanup();
  }
});

test("write paths can require another extension, such as .xml for JUnit reports", () => {
  const s = sandbox();
  try {
    assert.equal(resolveWritePath("report.xml", s.root, [".xml"]), join(s.root, "report.xml"));
    assert.throws(() => resolveWritePath("report.yaml", s.root, [".xml"]), PathNotAllowedError);
    assert.throws(() => resolveWritePath("../report.xml", s.root, [".xml"]), PathNotAllowedError);
  } finally {
    s.cleanup();
  }
});

test("isInside handles the root itself, children and look-alike siblings", () => {
  assert.equal(isInside("/a/project", "/a/project"), true);
  assert.equal(isInside("/a/project", "/a/project/x/y"), true);
  assert.equal(isInside("/a/project", "/a/project/..x"), true);
  assert.equal(isInside("/a/project", "/a/project-evil"), false);
  assert.equal(isInside("/a/project", "/a"), false);
});
