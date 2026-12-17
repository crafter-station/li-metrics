import { afterAll, describe, expect, spyOn, test } from "bun:test";
import { execFileSync } from "node:child_process";
import * as nodeFs from "node:fs";
import {
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  symlinkSync,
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

describe("receipt publication", () => {
  function alternate(impressions: number): MetricReceipt {
    const receipt = fixture();
    receipt.metrics = { impressions, linkClicks: undefined };
    return receipt;
  }

  const receiptNames = (directory: string): string[] =>
    readdirSync(directory).filter((name) => name.endsWith(".json"));
  const temporaryNames = (directory: string): string[] =>
    readdirSync(directory).filter((name) => name.startsWith(".receipt-"));

  test("keeps the first receipt and never replaces it", async () => {
    const directory = await mkdtemp(join(tmpdir(), "li-metrics-receipts-"));
    directories.push(directory);

    const first = await writeReceipt(alternate(10), directory);
    const second = await writeReceipt(alternate(20), directory);

    expect(second).toBe(first);
    expect(receiptNames(directory)).toEqual([
      first.slice(directory.length + 1),
    ]);
    const stored = parseMetricReceipt(JSON.parse(readFileSync(first, "utf8")));
    expect(stored.metrics.impressions).toBe(10);
    expect(temporaryNames(directory)).toEqual([]);
  });

  test("publishes one receipt when writers run concurrently", async () => {
    const directory = await mkdtemp(join(tmpdir(), "li-metrics-receipts-"));
    directories.push(directory);
    const receipt = fixture();
    const script = [
      `import { writeReceipt } from ${JSON.stringify(join(import.meta.dir, "../src/receipts.ts"))};`,
      `const path = await writeReceipt(JSON.parse(process.env.RECEIPT ?? "{}"), process.env.RECEIPT_DIR ?? "");`,
      `console.log(path);`,
    ].join("\n");

    const children = Array.from({ length: 6 }, () =>
      Bun.spawn(["bun", "-e", script], {
        env: {
          ...process.env,
          RECEIPT: JSON.stringify(receipt),
          RECEIPT_DIR: directory,
        },
        stdout: "pipe",
        stderr: "pipe",
      }),
    );
    const results = await Promise.all(
      children.map(async (child) => ({
        exitCode: await child.exited,
        stdout: await new Response(child.stdout).text(),
        stderr: await new Response(child.stderr).text(),
      })),
    );

    expect(results.map((result) => result.exitCode)).toEqual(
      Array.from({ length: 6 }, () => 0),
    );
    const paths = new Set(results.map((result) => result.stdout.trim()));
    expect(paths.size).toBe(1);
    const path = [...paths][0] ?? "";
    expect(path).toBe(await writeReceipt(receipt, directory));
    expect(receiptNames(directory)).toEqual([path.slice(directory.length + 1)]);
    expect(loadReceipt(path)).resolves.toMatchObject({
      receiptId: receipt.receiptId,
    });
    expect(temporaryNames(directory)).toEqual([]);
  });

  test("writes the receipt readable only by its owner", async () => {
    const directory = await mkdtemp(join(tmpdir(), "li-metrics-receipts-"));
    directories.push(directory);

    const path = await writeReceipt(fixture(), directory);

    expect(statSync(path).mode & 0o777).toBe(0o600);
  });

  test("surfaces a link error and leaves no temporary file", async () => {
    const directory = await mkdtemp(join(tmpdir(), "li-metrics-receipts-"));
    directories.push(directory);
    const spy = spyOn(nodeFs, "linkSync").mockImplementation(() => {
      throw Object.assign(new Error("link failed"), { code: "EPERM" });
    });

    try {
      await expect(writeReceipt(fixture(), directory)).rejects.toThrow(
        "link failed",
      );
    } finally {
      spy.mockRestore();
    }
    expect(temporaryNames(directory)).toEqual([]);
    expect(receiptNames(directory)).toEqual([]);
  });
});

describe("receipt name collisions", () => {
  const receiptNames = (directory: string): string[] =>
    readdirSync(directory).filter((name) => name.endsWith(".json"));
  const temporaryNames = (directory: string): string[] =>
    readdirSync(directory).filter((name) => name.startsWith(".receipt-"));
  const receiptPath = (directory: string, receipt: MetricReceipt): string =>
    join(
      directory,
      `${receipt.observedAt.replace(/[:.]/g, "-")}-${receipt.receiptId.slice(0, 12)}.json`,
    );

  test("does not treat a placeholder file as the published receipt", async () => {
    const directory = await mkdtemp(join(tmpdir(), "li-metrics-receipts-"));
    directories.push(directory);
    const receipt = fixture();
    mkdirSync(receiptPath(directory, receipt));

    await expect(writeReceipt(receipt, directory)).rejects.toThrow(
      "not a regular file",
    );
    expect(statSync(receiptPath(directory, receipt)).isDirectory()).toBe(true);
    expect(temporaryNames(directory)).toEqual([]);
  });

  test("rejects a different receipt that collides on the name", async () => {
    const directory = await mkdtemp(join(tmpdir(), "li-metrics-receipts-"));
    directories.push(directory);
    const first = fixture();
    const colliding: MetricReceipt = {
      ...fixture(),
      receiptId: `${"a".repeat(12)}${"b".repeat(52)}`,
    };
    expect(receiptPath(directory, colliding)).toBe(
      receiptPath(directory, first),
    );

    const path = await writeReceipt(first, directory);
    await expect(writeReceipt(colliding, directory)).rejects.toThrow(
      "refusing to replace it",
    );

    expect(loadReceipt(path)).resolves.toMatchObject({
      receiptId: first.receiptId,
    });
    expect(receiptNames(directory)).toHaveLength(1);
    expect(temporaryNames(directory)).toEqual([]);
    const audit = readFileSync(join(directory, "audit.jsonl"), "utf8")
      .trim()
      .split("\n");
    expect(audit).toHaveLength(1);
  });

  test("does not follow a symlink published in its place", async () => {
    const directory = await mkdtemp(join(tmpdir(), "li-metrics-receipts-"));
    directories.push(directory);
    const receipt = fixture();
    symlinkSync(
      join(directory, "elsewhere.json"),
      receiptPath(directory, receipt),
    );

    await expect(writeReceipt(receipt, directory)).rejects.toThrow(
      "not a regular file",
    );
    expect(temporaryNames(directory)).toEqual([]);
  });

  test("rejects a published receipt over the size limit", async () => {
    const directory = await mkdtemp(join(tmpdir(), "li-metrics-receipts-"));
    directories.push(directory);
    const receipt = fixture();
    writeFileSync(
      receiptPath(directory, receipt),
      "x".repeat(5 * 1024 * 1024 + 1),
    );

    await expect(writeReceipt(receipt, directory)).rejects.toThrow(
      "exceeds size limit",
    );
    expect(temporaryNames(directory)).toEqual([]);
  });

  test.skipIf(process.platform === "win32")(
    "rejects a FIFO in place without blocking",
    async () => {
      const directory = await mkdtemp(join(tmpdir(), "li-metrics-receipts-"));
      directories.push(directory);
      const receipt = fixture();
      const path = receiptPath(directory, receipt);
      execFileSync("mkfifo", [path]);

      const started = Date.now();
      await expect(writeReceipt(receipt, directory)).rejects.toThrow(
        "not a regular file",
      );
      // sin O_NONBLOCK el open de un FIFO sin escritor esperaría para siempre
      expect(Date.now() - started).toBeLessThan(2000);
      expect(statSync(path).isFIFO()).toBe(true);
      expect(temporaryNames(directory)).toEqual([]);
    },
  );
});
