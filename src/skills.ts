import { type FSWatcher, watch } from "node:fs";
import { join, resolve } from "node:path";
import { type SkillCatalog, SkillCatalogError, type SkillFileEntry, type SkillFiles, SkillsExtension } from "@modelcontextprotocol/server/ext/skills";
import { nodeSkillFiles } from "@modelcontextprotocol/server/ext/skills/node";

/** The skills a server serves: the bundled ones and, with a personal folder, the ones in it. */
export interface Skills {
  catalog: SkillCatalog;
  /** Names of the skills served from the personal folder. */
  personal: () => string[];
  /**
   * Calls `listener` after a change in the personal folder changed what clients list. The catalog itself tells the
   * servers that are still connected. Servers made per request are closed by then, so their handler publishes it.
   * Returns a function that removes the listener.
   */
  onListChanged: (listener: () => void) => () => void;
  /** Stops watching the personal folder. */
  close: () => void;
}

export interface SkillFolders {
  /** The folder of bundled skills. */
  bundled: string;
  /** A folder of personal skills, each a folder with a `SKILL.md` in it, like the bundled ones. */
  personal?: string;
  /** Gets one line for each personal skill left out and for a personal folder that cannot be read. */
  log: (line: string) => void;
  /** How long after a change in the personal folder it is read again. */
  debounceMs?: number;
  /** How often a personal folder that is missing is looked for. */
  retryMs?: number;
  /** Reads a folder. Default: the SDK's folder adapter. */
  files?: (root: string) => SkillFiles;
}

/**
 * Loads the bundled skills and the personal folder's into one catalog, under `skill://forge/<name>/`. The SDK's
 * catalog takes one file adapter, so the two folders are merged behind one. A personal folder named like a bundled
 * skill is left out. The personal folder is watched, and a change in it reloads the catalog.
 *
 * The SDK's folder adapter refuses a path with `..` in it and reports a link as unsupported, and the catalog skips
 * a skill that holds one, so nothing outside the two folders is served.
 */
export async function loadSkillFolders({ bundled, personal, log, debounceMs = 300, retryMs = 5000, files: filesOf = nodeSkillFiles }: SkillFolders): Promise<Skills> {
  if (!personal) {
    const catalog = await SkillsExtension.load(filesOf(bundled), { prefix: "forge" });
    return { catalog, personal: () => [], onListChanged: () => () => {}, close: () => {} };
  }
  const dir = resolve(personal);
  const own = filesOf(bundled);
  const theirs = filesOf(dir);
  let bundledNames = new Set<string>();
  let personalNames = new Set<string>();
  let missing = false;
  /** Personal skills with a file that could not be read in this reading of the folder. */
  const skipped = new Set<string>();

  // A line is logged once for as long as each reading of the folder gives it again.
  let said = new Set<string>();
  let saidBefore = new Set<string>();
  const say = (line: string) => {
    if (!said.has(line) && !saidBefore.has(line)) log(line);
    said.add(line);
  };

  const top = (path: string) => path.split("/")[0] ?? "";
  const files: SkillFiles = {
    async list(path) {
      if (path !== "") {
        if (bundledNames.has(top(path))) return own.list(path);
        const entries = await theirs.list(path);
        // A personal skill is a folder directly in the personal folder, so its name is its folder's name.
        return path.includes("/") ? entries.filter((entry) => entry.name !== "SKILL.md") : entries;
      }
      const entries = await own.list("");
      bundledNames = new Set(entries.map((entry) => entry.name));
      let extra: SkillFileEntry[] = [];
      try {
        extra = await theirs.list("");
        missing = false;
      } catch (err) {
        missing = true;
        say(`skills: FORGE_SKILLS_DIR cannot be read, so only the bundled skills are served: ${(err as Error).message}`);
      }
      for (const entry of extra) {
        if (bundledNames.has(entry.name)) say(`skills: ${join(dir, entry.name)} is left out. ${entry.name} is a bundled skill, and a bundled skill cannot be replaced.`);
      }
      extra = extra.filter((entry) => !bundledNames.has(entry.name) && !skipped.has(entry.name));
      personalNames = new Set(extra.map((entry) => entry.name));
      return [...entries, ...extra];
    },
    read: (path) => (bundledNames.has(top(path)) ? own : theirs).read(path),
  };
  const onWarning = ({ path, message }: { path: string; message: string }) => say(`skills: ${personalNames.has(top(path)) ? join(dir, path) : path}: ${message}`);

  /** Reads the folders with `run`. A personal skill with a file that cannot be read is left out, and the rest are read again. */
  const readFolders = async <T>(run: () => Promise<T>): Promise<T> => {
    saidBefore = said;
    said = new Set();
    skipped.clear();
    for (;;) {
      try {
        return await run();
      } catch (err) {
        const problem = err instanceof SkillCatalogError ? err.problems[0] : undefined;
        const name = problem ? top(problem.path) : "";
        if (!problem || !personalNames.has(name)) throw err;
        skipped.add(name);
        say(`skills: ${join(dir, name)} is left out: ${problem.path} ${problem.message}`);
      }
    }
  };
  const catalog = await readFolders(() => SkillsExtension.load(files, { prefix: "forge", onWarning }));

  const listeners = new Set<() => void>();
  let watcher: FSWatcher | undefined;
  let debounce: NodeJS.Timeout | undefined;
  let retry: NodeJS.Timeout | undefined;
  let closed = false;
  let queue = Promise.resolve();
  const reload = () =>
    (queue = queue.then(async () => {
      if (closed) return;
      try {
        const changes = await readFolders(() => catalog.reload());
        if (changes.listChanged) for (const listener of listeners) listener();
      } catch (err) {
        say(`skills: ${dir} could not be read again, so the skills stay as they were: ${(err as Error).message}`);
      }
      // A watcher on a folder that has gone does not say when the folder comes back.
      if (missing && watcher) lookAgain();
    }));
  // Later events do not put the reading off. On Windows a watcher reports the removal of its folder without end.
  const changed = () => {
    debounce ??= setTimeout(() => {
      debounce = undefined;
      void reload();
    }, debounceMs);
  };
  const lookAgain = () => {
    watcher?.close();
    watcher = undefined;
    clearTimeout(retry);
    if (!closed) retry = setTimeout(() => startWatching(true), retryMs);
  };
  const startWatching = (again: boolean) => {
    try {
      watcher = watch(dir, { recursive: true }, changed);
    } catch {
      return lookAgain();
    }
    watcher.on("error", () => {
      lookAgain();
      changed();
    });
    if (again) changed();
  };
  startWatching(false);

  return {
    catalog,
    personal: () => catalog.entries.map((entry) => entry.frontmatter.name).filter((name) => personalNames.has(name)),
    onListChanged: (listener) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    close: () => {
      closed = true;
      clearTimeout(debounce);
      clearTimeout(retry);
      watcher?.close();
    },
  };
}
