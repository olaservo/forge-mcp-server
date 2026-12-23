import { createServer } from "node:net";
import { delimiter } from "node:path";
import { bridgeJar as defaultBridgeJar, forgeJar, versionMismatch } from "./forge-paths.js";

/** Where the seat's bridge and the host find the jars they run. */
export interface JarOptions {
  jar?: string;
  bridgeJar?: string;
  cwd?: string;
}

/** The two jars of a Java process and the folder it runs in. */
export interface Jars {
  jar: string;
  bridgeJar: string;
  /** The folder that holds `res/`: `cwd`, or FORGE_HOME. */
  cwd: string;
  /** Why the two jars do not go together, when they do not. */
  mismatch?: string;
}

/** The jars as the options or the environment name them, or undefined when one is not found. */
export function findJars(opts: JarOptions): Jars | undefined {
  const jar = opts.jar ?? forgeJar();
  const bridgeJar = opts.bridgeJar ?? defaultBridgeJar();
  if (!jar || !bridgeJar) return undefined;
  return { jar, bridgeJar, cwd: opts.cwd ?? process.env.FORGE_HOME ?? process.cwd(), mismatch: versionMismatch(jar, bridgeJar) };
}

/** The `java` arguments that run the class `main` of the bridge jar, before the class's own. */
export function javaArgs(jars: Jars, main: string, jvm: string[] = ["-Xmx2048m"]): string[] {
  return [
    "-Djava.awt.headless=true",
    "-Dfile.encoding=UTF-8",
    "-Dio.netty.tryReflectionSetAccessible=true",
    ...jvm,
    "-cp",
    [jars.bridgeJar, jars.jar].join(delimiter),
    main,
  ];
}

/** A loopback port that is free now. */
export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      probe.close(() => (address && typeof address === "object" ? resolve(address.port) : reject(new Error("no free port"))));
    });
  });
}

/** Writes a Java process's output to this process's standard error, each chunk after `[name]`. */
export function logAs(name: string): (chunk: Buffer) => void {
  return (chunk) => void process.stderr.write(`[${name}] ${chunk}`);
}
