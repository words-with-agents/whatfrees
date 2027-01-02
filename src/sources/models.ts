// Local model stores. They are big and slow to download again, so every entry is `ask`.
import { access, readdir, readFile, stat } from "node:fs/promises";
import { join, sep } from "node:path";
import { defineSource, type Found, type Source, type SourceContext } from "../source.ts";
import type { Bytes } from "../schema.ts";
import {
  childDirs,
  envPaths,
  isRow,
  onPath,
  placeSource,
  removeTree,
  row,
  type Place,
} from "./places.ts";
import { limiter } from "./process.ts";

const OLLAMA_HOST = "registry.ollama.ai";

interface Layer {
  digest: string;
  size: number;
}

const isLayer = (value: unknown): value is Layer =>
  isRow(value) && typeof value.digest === "string" && typeof value.size === "number";

interface Model {
  name: string;
  manifest: string;
  layers: Layer[];
  mtime: Date;
}

function ollamaRoots(ctx: SourceContext): string[] {
  return [
    ...new Set([
      ...envPaths(ctx, "OLLAMA_MODELS"),
      join(ctx.home, ".ollama", "models"),
      ...(ctx.platform === "linux" ? ["/usr/share/ollama/.ollama/models"] : []),
    ]),
  ];
}

/** `registry.ollama.ai/library/llama3/8b` is `llama3:8b`; another namespace or host stays in the name. */
function modelName(parts: readonly string[]): string {
  const [host = "", namespace = "", model = "", tag = ""] = parts;
  const prefix = host === OLLAMA_HOST ? "" : `${host}/`;
  const owner = host === OLLAMA_HOST && namespace === "library" ? "" : `${namespace}/`;
  return `${prefix}${owner}${model}:${tag}`;
}

async function hasPath(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    // Absent or unreadable: no manifests under this root.
    return false;
  }
}

/** The models under `root/manifests`, each with the blobs its manifest names. */
async function readModels(root: string, signal: AbortSignal): Promise<Model[]> {
  const dir = join(root, "manifests");
  let manifests: { manifest: string; parts: string[] }[];
  try {
    manifests = (await readdir(dir, { recursive: true, withFileTypes: true }))
      .flatMap((entry) => {
        if (!entry.isFile()) return [];
        const manifest = join(entry.parentPath, entry.name);
        const parts = manifest.slice(dir.length + 1).split(sep);
        return parts.length === 4 ? [{ manifest, parts }] : [];
      })
      .sort((a, b) => (a.manifest < b.manifest ? -1 : a.manifest > b.manifest ? 1 : 0));
  } catch {
    // No manifests directory: no model was pulled into this root.
    return [];
  }
  const gate = limiter(32);
  const models = await Promise.all(
    manifests.map(({ manifest, parts }) =>
      gate(async (): Promise<Model | undefined> => {
        if (signal.aborted) return undefined;
        try {
          const [raw, info] = await Promise.all([readFile(manifest, "utf8"), stat(manifest)]);
          if (signal.aborted) return undefined;
          const body = row(JSON.parse(raw));
          const layers = [body.config, ...(Array.isArray(body.layers) ? body.layers : [])].filter(
            isLayer,
          );
          return {
            name: modelName(parts),
            manifest,
            layers,
            mtime: info.mtime,
          };
        } catch {
          // A manifest that isn't JSON isn't a model Ollama can run; deleting it frees nothing we can name.
          return undefined;
        }
      }),
    ),
  );
  return models.filter((model) => model !== undefined);
}

/** What `ollama rm` frees per model: blobs no other model's manifest names, read from the manifests, so no blob is walked. */
async function ollamaModels(ctx: SourceContext): Promise<Found[]> {
  const roots = await Promise.all(ollamaRoots(ctx).map((root) => readModels(root, ctx.signal)));
  // Without every manifest, a shared layer can look exclusive to one model.
  if (ctx.signal.aborted) return [];
  const out: Found[] = [];
  for (const models of roots) {
    const users = new Map<string, number>();
    for (const model of models)
      for (const digest of new Set(model.layers.map((layer) => layer.digest)))
        users.set(digest, (users.get(digest) ?? 0) + 1);
    for (const model of models) {
      const unique = new Map(model.layers.map((layer) => [layer.digest, layer.size]));
      let frees = 0;
      let shared = 0;
      for (const [digest, size] of unique) {
        if (users.get(digest) === 1) frees += size;
        else shared += size;
      }
      const bytes: Bytes = { frees, apparent: frees + shared, shared, precision: "upper-bound" };
      out.push({
        key: model.manifest,
        what: `Ollama model ${model.name}`,
        path: model.manifest,
        bytes,
        verdict: "ask",
        evidence: [
          shared > 0
            ? "Some of its layers are shared with other models and stay until they go too."
            : "`ollama pull` downloads it again.",
          "Inspect this local manifest and verify the server uses this store before removing the model. The scan does not verify that mapping.",
        ],
        command: ["ls", "-l", "--", model.manifest],
        lastUsed: model.mtime,
      });
    }
  }
  return out;
}

export const ollama = defineSource({
  id: "ollama",
  description: "Models Ollama pulled, sized from their manifests.",
  platforms: ["linux", "darwin"],
  detect: async (ctx) =>
    (await Promise.all(ollamaRoots(ctx).map((root) => hasPath(join(root, "manifests"))))).some(
      Boolean,
    ),
  entries: ollamaModels,
});

function lmStudio(ctx: SourceContext): Place[] {
  const roots = [
    join(ctx.home, ".lmstudio", "models"),
    join(ctx.home, ".cache", "lm-studio", "models"),
  ];
  // Models sit at `<publisher>/<model>`.
  return roots.flatMap((root) =>
    childDirs(root).flatMap((publisher) =>
      childDirs(join(root, publisher)).map((model) => {
        const path = join(root, publisher, model);
        return {
          path,
          key: path,
          what: `LM Studio model ${publisher}/${model}`,
          verdict: "ask",
          command: removeTree(path),
          evidence: ["LM Studio downloads it again from Hugging Face."],
        } satisfies Place;
      }),
    ),
  );
}

function huggingFaceRoots(ctx: SourceContext): string[] {
  const [xdg] = envPaths(ctx, "XDG_CACHE_HOME");
  return [
    ...new Set([
      ...envPaths(ctx, "HF_HUB_CACHE", "HUGGINGFACE_HUB_CACHE"),
      ...envPaths(ctx, "HF_HOME").map((home) => join(home, "hub")),
      join(xdg ?? join(ctx.home, ".cache"), "huggingface", "hub"),
    ]),
  ];
}

const repoDir = /^(models|datasets|spaces)--(.+)$/;

function huggingFace(ctx: SourceContext): Place[] {
  const hasHf = onPath(ctx, "hf");
  return huggingFaceRoots(ctx).flatMap((root) =>
    childDirs(root, (name) => repoDir.test(name)).map((dir) => {
      // childDirs kept only the names repoDir matches.
      const [, kind = "", rest = ""] = repoDir.exec(dir) ?? [];
      const repo = `${kind.slice(0, -1)}/${rest.replaceAll("--", "/")}`;
      const path = join(root, dir);
      return {
        path,
        key: path,
        what: `Hugging Face ${repo}`,
        verdict: "ask",
        command: hasHf ? ["hf", "cache", "rm", "-y", repo, "--cache-dir", root] : removeTree(path),
        evidence: ["The library downloads it again the next time code loads it."],
      } satisfies Place;
    }),
  );
}

export function modelSources(): Source[] {
  return [
    ollama,
    placeSource({
      id: "lm-studio",
      description: "Models LM Studio downloaded.",
      places: lmStudio,
    }),
    placeSource({
      id: "huggingface",
      description: "Models and datasets in the Hugging Face hub cache.",
      places: huggingFace,
    }),
  ];
}
