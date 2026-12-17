/**
 * A read for something beside the main content: a panel, a banner, a list. Its failure must not reach
 * React: the app has no error page, so one failed panel would replace the whole page and stop the live
 * video. Undefined: the read failed, and that part shows less.
 */
export function optionalRead<T>(what: string, read: Promise<T>): Promise<T | undefined> {
  return read.catch((error: unknown) => {
    // Only the class is logged. A message can hold private data.
    console.error(`optional-read-failed: ${what}: ${error instanceof Error ? error.name : "unknown"}`);
    return undefined;
  });
}
