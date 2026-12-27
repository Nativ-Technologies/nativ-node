import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Nativ } from "../src/client.js";
import type { FileInput } from "../src/index.js";

const client = new Nativ({ apiKey: "nativ_test_key_1234567890abcdef1234567890" });

describe("images", () => {
  const originalFetch = globalThis.fetch;
  let calls: { url: string; form: FormData }[];
  let answer: Record<string, unknown>;

  beforeEach(() => {
    calls = [];
    globalThis.fetch = vi.fn(async (url: unknown, init?: RequestInit) => {
      calls.push({ url: String(url), form: init?.body as FormData });
      return { status: 200, ok: true, json: async () => answer, text: async () => JSON.stringify(answer) };
    }) as unknown as typeof fetch;
  });
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("reads the pieces of text in an image", async () => {
    answer = { segments: [{ text: "20% off" }, { text: " " }, { text: "your first order" }] };
    expect(await client.extractTextSegments(Buffer.from("picture"))).toEqual(["20% off", "your first order"]);
    expect(calls[0].url).toMatch(/\/text\/extract-segments$/);
  });

  it("replaces the words in an image", async () => {
    answer = { images: [{ image_base64: "abc123" }], metadata: { cost: 1000, num_images: 1 } };
    const result = await client.localizeImage(
      Buffer.from("picture"),
      [{ original: "20% off", translated: "20 % de réduction" }],
      "fr-FR",
      { outputFormat: "webp", numImages: 2 },
    );
    expect(result).toEqual({ images: [{ imageBase64: "abc123" }], metadata: { cost: 1000, numImages: 1 } });
    const { url, form } = calls[0];
    expect(url).toMatch(/\/image\/localize$/);
    expect(JSON.parse(String(form.get("replacements")))).toEqual([{ original: "20% off", translated: "20 % de réduction" }]);
    expect(["language_code", "output_format", "num_images", "tool"].map((name) => form.get(name))).toEqual(["fr-FR", "webp", "2", "api"]);
  });

  it("asks for at least one replacement", async () => {
    await expect(client.localizeImage(Buffer.from("picture"), [], "fr-FR")).rejects.toThrow("replacements is empty");
    expect(calls).toHaveLength(0);
  });

  // Node keeps small Buffers in one shared block of memory. Sending the whole
  // block would add other data of the program to the file.
  it("sends only the file's own bytes", async () => {
    answer = { extracted_text: "" };
    Buffer.from("something else this program holds in memory");
    const path = join(await mkdtemp(join(tmpdir(), "nativ-")), "small.png");
    await writeFile(path, "a small picture");
    const small = Buffer.from("a small picture");
    const inputs: FileInput[] = [
      path,
      small,
      new Uint8Array(small),
      new Blob([small]),
      { data: small, filename: "small.png" },
    ];
    for (const input of inputs) {
      await client.extractText(input);
      const sent = calls.at(-1)!.form.get("file") as Blob;
      expect(await sent.text()).toBe("a small picture");
    }
  });
});
