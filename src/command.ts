// Every command whatfrees prints is built here from an argv, quoted for a POSIX shell and checked
// against a list of known verbs, so a path with spaces, quotes or `$(...)` can't become a second command.
import { isAbsolute, normalize } from "node:path";

/** A command as its words, verb first. */
export type Argv = readonly [string, ...string[]];

const bare = /^[\w@%+=:,./-]+$/;

/** Quotes one word for a POSIX shell: bare when it is plain, otherwise in single quotes. */
export function quote(word: string): string {
  return bare.test(word) ? word : `'${word.replaceAll("'", `'\\''`)}'`;
}

const prunable = ["builder", "image", "container", "volume"] as const;
const dockerCleanup = [
  "builder prune -a",
  "builder prune -a -f",
  "image prune -f",
  "image rm <name>",
  "container prune",
  "volume rm <name>",
];

/**
 * The commands whatfrees may print. `<path>` is an absolute, normalized path other than `/`;
 * `<target>` is a `<path>` that every `<target>` in the command repeats; `<name>` is one word that
 * isn't an option; `<size>` is a whole number of GiB, such as `8G`; `&&` joins two commands and is
 * the one word printed unquoted. Each command a chain joins is in the list on its own too.
 */
export const ALLOWED_COMMANDS: readonly string[] = [
  "rm -rf -- <path>",
  "git -C <path> worktree remove <path>",
  "git -C <path> worktree remove --force <path>",
  "git -C <path> worktree prune",
  "pnpm store prune",
  "pnpm store prune --store-dir <path>",
  "pnpm store path",
  "npm cache clean --force",
  "npm cache clean --force --cache <path>",
  "yarn cache clean",
  "bun pm cache rm",
  "uv cache prune",
  "uv cache clean",
  "uv cache clean --cache-dir <path>",
  "pip cache purge",
  "go clean -cache",
  "go clean -modcache",
  "env GOCACHE=<path> go clean -cache",
  "env GOMODCACHE=<path> go clean -modcache",
  "brew cleanup --prune=all",
  "npx playwright uninstall --all",
  ...["docker", "podman"].flatMap((tool) => [
    ...prunable.flatMap((what) => [`${tool} ${what} prune -f`, `${tool} ${what} prune -a -f`]),
    `${tool} image rm <name>`,
    `${tool} volume rm <name>`,
  ]),
  ...["--host <name>", "--config <path> --context <name>"].flatMap((endpoint) =>
    dockerCleanup.map((command) => `docker ${endpoint} ${command}`),
  ),
  "cargo cache --autoclean",
  "hf cache rm -y <name>",
  "hf cache rm -y <name> --cache-dir <path>",
  "xcrun simctl delete unavailable",
  "xcrun simctl delete <uuid>",
  "sdkmanager --uninstall <name>",
  "sdkmanager --uninstall <name> --sdk_root=<path>",
  "avdmanager delete avd -n <name>",
  "env ANDROID_AVD_HOME=<path> avdmanager delete avd -n <name>",
  "ollama rm <name>",
  "env CCACHE_DIR=<path> ccache -C",
  "make -C <path> clean",
  "ls -l -- <path>",
  "whatfrees check <path>",
  "whatfrees check --require=safe <path>",
  "whatfrees check --require=orphan <path>",
  "whatfrees check --require=safe <target> && git -C <path> worktree remove <target>",
  "whatfrees check --require=safe <target> && rm -rf -- <target>",
  "whatfrees check --require=orphan <target> && rm -rf -- <target>",
  "zstd -q --rm -- <path>",
  "sudo install -m 644 -- <path> /etc/tmpfiles.d/00-whatfrees-tmp.conf",
  "sudo systemd-tmpfiles --clean --prefix=/tmp",
  "sudo install -m 644 -- <path> /etc/tmpfiles.d/00-whatfrees-tmp.conf && sudo systemd-tmpfiles --clean --prefix=/tmp",
  "sudo swapoff <path>",
  "sudo rm -f -- <path>",
  "sudo fallocate -l <size> <path>",
  "sudo chmod 600 <path>",
  "sudo mkswap <path>",
  "sudo swapon <path>",
  [
    "sudo swapoff <target>",
    "sudo rm -f -- <target>",
    "sudo fallocate -l <size> <target>",
    "sudo chmod 600 <target>",
    "sudo mkswap <target>",
    "sudo swapon <target>",
  ].join(" && "),
];

// A chain may only join commands whatfrees would print on their own.
for (const chain of ALLOWED_COMMANDS.filter((pattern) => pattern.includes(" && ")))
  for (const part of chain.replaceAll("<target>", "<path>").split(" && "))
    if (!ALLOWED_COMMANDS.includes(part))
      throw new Error(`"${part}" in "${chain}" isn't an allowed command of its own.`);

/** The allowed commands by verb and length, so a command is checked against a few, not all. */
const patterns = Map.groupBy(
  ALLOWED_COMMANDS.map((pattern) => pattern.split(" ")),
  (words) => `${words[0]} ${words.length}`,
);

function fits(token: string, word: string): boolean {
  if (token === "<target>") return fits("<path>", word);
  if (token.endsWith("=<path>")) {
    const prefix = token.slice(0, -"<path>".length);
    return word.startsWith(prefix) && fits("<path>", word.slice(prefix.length));
  }
  if (token === "<path>")
    return isAbsolute(word) && normalize(word) === word && word !== "/" && !word.endsWith("/");
  if (token === "<name>") return word !== "" && !word.startsWith("-");
  if (token === "<size>") return /^[1-9]\d*G$/.test(word);
  if (token === "<uuid>") return /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(word);
  return token === word;
}

function matching(argv: readonly string[]): string[] | undefined {
  return patterns
    .get(`${argv[0]} ${argv.length}`)
    ?.find(
      (pattern) =>
        pattern.every((token, i) => fits(token, argv[i]!)) &&
        new Set(argv.filter((_, i) => pattern[i] === "<target>")).size <= 1,
    );
}

/** Whether `argv` matches one of `ALLOWED_COMMANDS`. */
export function isAllowed(argv: readonly string[]): boolean {
  return matching(argv) !== undefined;
}

/** The shell line for `argv`; throws when the command isn't in `ALLOWED_COMMANDS`. */
export function shellCommand(argv: Argv): string {
  const pattern = matching(argv);
  if (pattern === undefined)
    throw new Error(`whatfrees doesn't print this command: ${argv.join(" ")}`);
  return argv.map((word, i) => (pattern[i] === "&&" ? word : quote(word))).join(" ");
}
