import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync } from "node:fs";

/** Reads a regular file without following a final symlink or blocking on a FIFO. */
export function readRegularFile(path: string): string {
  const expected = lstatSync(path);
  if (!expected.isFile()) throw new Error(`Not a regular file: ${path}`);
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const actual = fstatSync(fd);
    if (!actual.isFile() || actual.dev !== expected.dev || actual.ino !== expected.ino) {
      throw new Error(`File changed while opening: ${path}`);
    }
    return readFileSync(fd, "utf8");
  } finally {
    closeSync(fd);
  }
}

/** Identifies a missing file without conflating it with an unreadable one. */
export function isMissingFile(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}
