import { afterAll, describe, expect, spyOn, test } from "bun:test";
import * as childProcess from "node:child_process";
import {
  chmodSync,
  existsSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { listReceipts, loadReceipt, writeReceipt } from "../src/receipts";
import type { MetricReceipt } from "../src/types";
import { parseMetricReceipt } from "../src/validation";

const directories: string[] = [];

afterAll(async () => {
  await Promise.all(
    directories.map((directory) => rm(directory, { recursive: true })),
  );
});

function fixture(): MetricReceipt {
  return {
    receiptVersion: 1,
    receiptId: "a".repeat(64),
    post: { shareUrn: "urn:li:share:123" },
    window: { kind: "lifetime" },
    metrics: { impressions: 10, linkClicks: undefined },
    provider: { name: "linkedin-dashboard", estimated: true },
    observedAt: "2026-07-25T10:00:00.000Z",
    provenance: { source: "fixture" },
    warnings: [],
  };
}

async function makeRestrictedBin(options: {
  includeSync: boolean;
}): Promise<string> {
  const binDirectory = await mkdtemp(join(tmpdir(), "li-metrics-bin-"));
  directories.push(binDirectory);
  if (options.includeSync) {
    const syncPath = join(binDirectory, "sync");
    writeFileSync(syncPath, "#!/bin/sh\nexit 0\n");
    chmodSync(syncPath, 0o755);
  }
  return binDirectory;
}

function receiptFilenames(directory: string): string[] {
  return readdirSync(directory).filter((name) => name.endsWith(".json"));
}

function tempFilenames(directory: string): string[] {
  return readdirSync(directory).filter((name) => name.startsWith(".receipt-"));
}

/**
 * This host has /bin/sync and /bin/ln, so PATH alone cannot simulate NixOS.
 * Reject absolute command paths so bare PATH lookup (and rename fallback) is forced.
 */
async function withPortableBinaries<T>(
  binDirectory: string,
  run: () => Promise<T>,
): Promise<T> {
  const previousPath = process.env.PATH;
  process.env.PATH = binDirectory;
  const original = childProcess.execFileSync.bind(childProcess);
  const spy = spyOn(childProcess, "execFileSync").mockImplementation(((
    file: string,
    args?: readonly string[] | null,
    options?: object,
  ) => {
    if (String(file).includes("/") || String(file).includes("\\")) {
      const error = new Error(`spawn ${file} ENOENT`) as NodeJS.ErrnoException;
      error.code = "ENOENT";
      throw error;
    }
    return original(file, args as string[], options as never);
  }) as typeof childProcess.execFileSync);

  try {
    return await run();
  } finally {
    spy.mockRestore();
    process.env.PATH = previousPath;
  }
}

describe("receipt storage", () => {
  test("writes idempotently and lists only validated receipts", async () => {
    const directory = await mkdtemp(join(tmpdir(), "li-metrics-receipts-"));
    directories.push(directory);
    const receipt = fixture();
    const first = await writeReceipt(receipt, directory);
    const second = await writeReceipt(receipt, directory);
    const listed = await listReceipts(directory);

    expect(second).toBe(first);
    expect(listed).toHaveLength(1);
    expect(listed[0]?.receipt.receiptId).toBe(receipt.receiptId);
    expect("linkClicks" in (listed[0]?.receipt.metrics ?? {})).toBe(false);
  });

  test("rejects malformed receipts before reconciliation", () => {
    expect(() => parseMetricReceipt({})).toThrow("Unsupported receipt version");
  });

  test("rejects oversized receipt files before JSON parsing", async () => {
    const directory = await mkdtemp(join(tmpdir(), "li-metrics-receipts-"));
    directories.push(directory);
    const path = join(directory, "oversized.json");
    await Bun.write(path, new Uint8Array(5 * 1024 * 1024 + 1));

    await expect(loadReceipt(path)).rejects.toThrow(
      "Receipt exceeds size limit",
    );
  });
});

describe("receipt storage without /bin/ln", () => {
  test("writes via PATH sync and rename fallback when ln is absent", async () => {
    const binDirectory = await makeRestrictedBin({ includeSync: true });
    const directory = await mkdtemp(join(tmpdir(), "li-metrics-receipts-"));
    directories.push(directory);
    const receipt = fixture();

    const path = await withPortableBinaries(binDirectory, () =>
      writeReceipt(receipt, directory),
    );

    expect(existsSync(path)).toBe(true);
    expect(parseMetricReceipt(JSON.parse(readFileSync(path, "utf8")))).toEqual(
      parseMetricReceipt(receipt),
    );
    expect(receiptFilenames(directory)).toEqual([
      path.slice(directory.length + 1),
    ]);
    expect(tempFilenames(directory)).toEqual([]);
    const audit = readFileSync(join(directory, "audit.jsonl"), "utf8")
      .trim()
      .split("\n");
    expect(audit).toHaveLength(1);
    expect(JSON.parse(audit[0] ?? "{}")).toMatchObject({
      action: "receipt.capture",
      path,
      receiptId: receipt.receiptId,
    });
  });

  test("duplicate writes stay idempotent on rename fallback", async () => {
    const binDirectory = await makeRestrictedBin({ includeSync: true });
    const directory = await mkdtemp(join(tmpdir(), "li-metrics-receipts-"));
    directories.push(directory);
    const receipt = fixture();

    const { first, second, before } = await withPortableBinaries(
      binDirectory,
      async () => {
        const firstPath = await writeReceipt(receipt, directory);
        const content = readFileSync(firstPath, "utf8");
        const secondPath = await writeReceipt(receipt, directory);
        return { first: firstPath, second: secondPath, before: content };
      },
    );

    expect(second).toBe(first);
    expect(readFileSync(first, "utf8")).toBe(before);
    expect(receiptFilenames(directory)).toHaveLength(1);
    const audit = readFileSync(join(directory, "audit.jsonl"), "utf8")
      .trim()
      .split("\n");
    expect(audit).toHaveLength(2);
  });

  test("missing sync is best-effort and does not fail the write", async () => {
    const withSync = await makeRestrictedBin({ includeSync: true });
    const withoutSync = await makeRestrictedBin({ includeSync: false });

    for (const binDirectory of [withSync, withoutSync]) {
      const directory = await mkdtemp(join(tmpdir(), "li-metrics-receipts-"));
      directories.push(directory);
      const path = await withPortableBinaries(binDirectory, () =>
        writeReceipt(fixture(), directory),
      );
      expect(existsSync(path)).toBe(true);
      expect(tempFilenames(directory)).toEqual([]);
    }
  });
});
