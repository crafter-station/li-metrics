import { randomUUID } from "node:crypto";
import {
  appendFileSync,
  closeSync,
  constants,
  existsSync,
  fstatSync,
  fsyncSync,
  linkSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { MetricReceipt } from "./types";
import { parseMetricReceipt } from "./validation";

const maxReceiptBytes = 5 * 1024 * 1024;

export function defaultReceiptDirectory(): string {
  return join(homedir(), ".local", "share", "li-metrics", "receipts");
}

function hasCode(error: unknown, code: string): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as NodeJS.ErrnoException).code === code
  );
}

/** Reads at most `size` bytes from `descriptor`, the size `fstatSync` reported. */
function readBounded(descriptor: number, size: number): string {
  const buffer = Buffer.alloc(size);
  let read = 0;
  while (read < size) {
    const count = readSync(descriptor, buffer, read, size - read, read);
    if (count === 0) break;
    read += count;
  }
  return buffer.toString("utf8", 0, read);
}

/**
 * The receipt already published at `path` must be this same one: a regular
 * file (not a directory, not a symlink), within the receipt size limit, holding
 * the same full receipt id. Two receipts whose ids share the twelve characters
 * the name has would otherwise collide, and the first one would be reported as
 * a success. The file is opened once, without following symlinks, and checked
 * and read through that descriptor, so the path cannot change underneath.
 */
function assertPublishedReceipt(path: string, receipt: MetricReceipt): void {
  // Sin O_NOFOLLOW no se puede descartar un symlink: se falla en vez de abrir.
  const noFollow = (constants as { O_NOFOLLOW?: number }).O_NOFOLLOW;
  if (noFollow === undefined) {
    throw new Error(
      `This platform does not expose O_NOFOLLOW; refusing to verify the published receipt at ${path}`,
    );
  }
  let descriptor: number;
  try {
    // O_NONBLOCK so a FIFO published in place, which would otherwise wait for a
    // writer, opens at once and is rejected by the fstatSync check below.
    descriptor = openSync(
      path,
      constants.O_RDONLY | noFollow | constants.O_NONBLOCK,
    );
  } catch (error) {
    if (hasCode(error, "ELOOP")) {
      throw new Error(
        `Receipt path ${path} is not a regular file; a directory or symlink is in the way`,
      );
    }
    throw error;
  }
  try {
    const stats = fstatSync(descriptor);
    if (!stats.isFile()) {
      throw new Error(
        `Receipt path ${path} is not a regular file; a directory or symlink is in the way`,
      );
    }
    if (stats.size > maxReceiptBytes) {
      throw new Error(
        `Receipt at ${path} exceeds size limit of ${maxReceiptBytes} bytes`,
      );
    }
    let stored: MetricReceipt;
    try {
      stored = parseMetricReceipt(
        JSON.parse(readBounded(descriptor, stats.size)),
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(
        `Receipt path ${path} does not hold a readable receipt: ${message}`,
      );
    }
    if (stored.receiptId !== receipt.receiptId) {
      throw new Error(
        `Receipt path ${path} already holds receipt ${stored.receiptId}; refusing to replace it`,
      );
    }
  } finally {
    closeSync(descriptor);
  }
}

/** Removes the temporary file, if it is still there. */
function discardTemporary(path: string): void {
  try {
    unlinkSync(path);
  } catch (error) {
    if (!hasCode(error, "ENOENT")) {
      throw error;
    }
  }
}

export async function writeReceipt(
  receipt: MetricReceipt,
  directory: string,
): Promise<string> {
  parseMetricReceipt(receipt);
  const absoluteDirectory = resolve(directory);
  mkdirSync(absoluteDirectory, { recursive: true });
  const timestamp = receipt.observedAt.replace(/[:.]/g, "-");
  const path = join(
    absoluteDirectory,
    `${timestamp}-${receipt.receiptId.slice(0, 12)}.json`,
  );
  const temporaryPath = join(
    absoluteDirectory,
    `.receipt-${receipt.receiptId}-${process.pid}-${randomUUID()}.tmp`,
  );

  // The receipt goes to an exclusive temporary file, is flushed, and is then
  // published with a hard link: a link never replaces a receipt already there,
  // and no external binary is needed. A writer that loses the race keeps the
  // first receipt, but only once that receipt is checked to be the same one.
  let createdTemp = false;
  try {
    const descriptor = openSync(
      temporaryPath,
      constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY,
      0o600,
    );
    createdTemp = true;
    try {
      writeFileSync(descriptor, `${JSON.stringify(receipt)}\n`);
      fsyncSync(descriptor);
    } finally {
      closeSync(descriptor);
    }
    try {
      linkSync(temporaryPath, path);
    } catch (error) {
      if (!hasCode(error, "EEXIST")) {
        throw error;
      }
      assertPublishedReceipt(path, receipt);
    }
  } finally {
    if (createdTemp) {
      discardTemporary(temporaryPath);
    }
  }

  try {
    appendFileSync(
      join(absoluteDirectory, "audit.jsonl"),
      `${JSON.stringify({
        action: "receipt.capture",
        at: new Date().toISOString(),
        path,
        receiptId: receipt.receiptId,
      })}\n`,
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(
      `Receipt saved at ${path}, but audit append failed: ${message}`,
    );
  }
  return path;
}

export async function loadReceipt(path: string): Promise<MetricReceipt> {
  const absolutePath = resolve(path);
  const fileStat = statSync(absolutePath);
  if (fileStat.size > maxReceiptBytes) {
    throw new Error(`Receipt exceeds size limit of ${maxReceiptBytes} bytes`);
  }
  return parseMetricReceipt(JSON.parse(readFileSync(absolutePath, "utf8")));
}

export async function listReceipts(
  directory: string,
): Promise<Array<{ path: string; receipt: MetricReceipt }>> {
  const absoluteDirectory = resolve(directory);
  const receipts: Array<{ path: string; receipt: MetricReceipt }> = [];
  if (!existsSync(absoluteDirectory)) {
    return receipts;
  }
  const filenames = readdirSync(absoluteDirectory)
    .filter((name) => /^\d{4}-\d{2}-\d{2}T.*-[a-f0-9]{12}\.json$/.test(name))
    .sort();
  for (const filename of filenames) {
    const path = join(absoluteDirectory, filename);
    receipts.push({ path, receipt: await loadReceipt(path) });
  }
  return receipts;
}
