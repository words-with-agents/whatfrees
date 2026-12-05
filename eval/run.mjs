import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const credentials = ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"].filter(
  (name) => process.env[name],
);
if (credentials.length === 0) throw new Error("Set ANTHROPIC_API_KEY or ANTHROPIC_AUTH_TOKEN.");

const root = fileURLToPath(new URL("..", import.meta.url));
const staging = mkdtempSync(join(tmpdir(), "whatfrees-eval-build-"));
try {
  const context = join(staging, "context");
  mkdirSync(join(context, "eval"), { recursive: true });
  mkdirSync(join(context, "node_modules"));
  for (const file of [
    "dist",
    "eval/fixture.mjs",
    "skills",
    "node_modules/readerly",
    "package.json",
  ])
    cpSync(join(root, file), join(context, file), { recursive: true, dereference: true });

  const imageId = join(staging, "image-id");
  execFileSync(
    "docker",
    ["build", "--load", "--iidfile", imageId, "--file", join(root, "eval/Dockerfile"), context],
    { stdio: "inherit" },
  );
  const noProxy = ["HTTP_PROXY", "HTTPS_PROXY", "FTP_PROXY", "ALL_PROXY", "NO_PROXY"].flatMap(
    (name) => ["--env", `${name}=`, "--env", `${name.toLowerCase()}=`],
  );
  execFileSync(
    "docker",
    [
      "run",
      "--rm",
      "--init",
      "--read-only",
      "--cap-drop=ALL",
      "--security-opt=no-new-privileges",
      "--tmpfs=/tmp:rw,noexec,nosuid,nodev,size=1g,mode=1777",
      ...noProxy,
      ...credentials.flatMap((name) => ["--env", name]),
      readFileSync(imageId, "utf8").trim(),
    ],
    { stdio: "inherit" },
  );
} finally {
  rmSync(staging, { recursive: true, force: true });
}
