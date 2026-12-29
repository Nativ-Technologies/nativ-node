import { afterEach, describe, expect, it, vi } from "vitest";

import {
  InsufficientCreditsError,
  Nativ,
  NativError,
  ServerError,
  ValidationError,
} from "../src/index.js";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

const client = (options = {}) =>
  new Nativ({ apiKey: "nativ_test", baseUrl: "https://api.test", ...options });

function answer(status: number, body: unknown) {
  return vi.fn(async () => new Response(
    typeof body === "string" ? body : JSON.stringify(body), { status },
  ));
}

/** Stand in for the API: translate a list of texts by adding "fr:". */
function translator() {
  return vi.fn(async (_url: string, init: { body: string }) => {
    const texts: string[] = JSON.parse(JSON.parse(init.body).text);
    return new Response(JSON.stringify({
      translated_text: JSON.stringify(texts.map((text) => `fr:${text}`)),
      metadata: { word_count: 9, cost: 100 },
      segment_details: texts.map((_, i) => ({
        tm_match: i === 0 ? { score: 90, match_type: "fuzzy" } : null,
      })),
    }));
  });
}

describe("related texts sent together", () => {
  it("go in one request", async () => {
    const fetch = translator();
    globalThis.fetch = fetch as never;
    const results = await client().translateBatch(["Sign up", "Log in"], "French", {
      sharedContext: true, context: "Login page", targetLanguageCode: "fr",
    });
    expect(results.map((r) => r.translatedText)).toEqual(["fr:Sign up", "fr:Log in"]);
    expect(results[0].tmMatch?.score).toBe(90);
    expect(results[1].tmMatch).toBeUndefined();
    expect(results.reduce((sum, r) => sum + r.metadata.cost, 0)).toBe(100);
    expect(fetch).toHaveBeenCalledTimes(1);
    const sent = JSON.parse(fetch.mock.calls[0][1].body);
    expect(sent).toMatchObject({ context: "Login page", language_code: "fr", language: "French" });
    expect(sent).not.toHaveProperty("sharedContext");
  });

  it("follow one glossary and one character limit", async () => {
    const fetch = translator();
    globalThis.fetch = fetch as never;
    const glossary = "term,translation\ndelivery,Versand";
    await client().translateBatch(["Save now", "Free delivery"], "German", {
      sharedContext: true, glossary, maxCharacters: 30,
    });
    const sent = JSON.parse(fetch.mock.calls[0][1].body);
    expect(sent).toMatchObject({ glossary, max_characters: 30 });
  });

  it("are split when the list is long, in order", async () => {
    const fetch = translator();
    globalThis.fetch = fetch as never;
    const texts = Array.from({ length: 1100 }, (_, n) => `Text ${n}`);
    const results = await client().translateBatch(texts, "French", { sharedContext: true });
    expect(results.map((r) => r.translatedText)).toEqual(texts.map((text) => `fr:${text}`));
    const sent = fetch.mock.calls.map(([, init]) => JSON.parse(init.body));
    expect(sent.map((body) => JSON.parse(body.text).length)).toEqual([500, 500, 100]);
    expect(sent.some((body) => "context_list" in body)).toBe(false);
  });

  it("stay within the text limit when they are long", async () => {
    const fetch = translator();
    globalThis.fetch = fetch as never;
    await client().translateBatch(Array(5).fill("x".repeat(20_000)), "French", { sharedContext: true });
    const sent = fetch.mock.calls.map(([, init]) => JSON.parse(init.body).text as string);
    expect(sent.map((text) => JSON.parse(text).length)).toEqual([2, 2, 1]);
    expect(Math.max(...sent.map((text) => text.length))).toBeLessThanOrEqual(50_000);
  });

  it("keep the note about each text", async () => {
    const fetch = translator();
    globalThis.fetch = fetch as never;
    const texts = Array.from({ length: 501 }, (_, n) => `Text ${n}`);
    const contextList = texts.map((_, n) => (n === 7 ? undefined : `screen${n}.title`));
    await client().translateBatch(texts, "French", { sharedContext: true, contextList });
    const sent = fetch.mock.calls.map(([, init]) => JSON.parse(init.body));
    const expected = contextList.map((note) => note ?? null);
    expect(sent.map((body) => body.context_list)).toEqual([expected.slice(0, 500), expected.slice(500)]);
    expect(sent[0]).not.toHaveProperty("contextList");
  });

  it("refuse notes that do not fit, before anything is paid", async () => {
    const fetch = translator();
    globalThis.fetch = fetch as never;
    await expect(client().translateBatch(["Open", "Save"], "French", { sharedContext: true, contextList: ["a", "b", "c"] }))
      .rejects.toThrow("3 notes for 2 texts");
    await expect(client().translateBatch(["Open"], "French", { contextList: ["door.state"] }))
      .rejects.toThrow("sharedContext: true");
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each(['["one"]', '["one", ""]', "not json", '["one", 2]'])(
    "never return an incomplete answer: %s",
    async (translated) => {
      globalThis.fetch = answer(200, { translated_text: translated, metadata: {} }) as never;
      await expect(
        client().translateBatch(["a", "b"], "French", { sharedContext: true }),
      ).rejects.toThrow("incomplete");
    },
  );
});

describe("errors", () => {
  const failure = async (promise: Promise<unknown>): Promise<NativError> => {
    try {
      await promise;
    } catch (error) {
      return error as NativError;
    }
    throw new Error("expected a failure");
  };

  it("say what to do next", async () => {
    globalThis.fetch = answer(402, { detail: "Insufficient credits" }) as never;
    const error = await failure(client().translate("Hello", "French"));
    expect(error).toBeInstanceOf(InsufficientCreditsError);
    expect(error.message).toBe("Insufficient credits");
    expect(error.hint).toContain("dashboard.usenativ.com");
    expect(error.statusCode).toBe(402);
  });

  it("name the field that was wrong", async () => {
    globalThis.fetch = answer(422, {
      detail: [{ loc: ["body", "language"], msg: "Field required", input: { text: "x" } }],
    }) as never;
    const error = await failure(client().translate("Hello", "French"));
    expect(error).toBeInstanceOf(ValidationError);
    expect(error.message).toBe("language: Field required");
  });

  it("are never empty, even for a gateway's error page", async () => {
    globalThis.fetch = answer(502, "<html>Bad gateway</html>") as never;
    const error = await failure(client().translate("Hello", "French"));
    expect(error).toBeInstanceOf(ServerError);
    expect(error.message).toBe("HTTP 502");
  });

  it("explain a timeout", async () => {
    globalThis.fetch = vi.fn((_url: string, init: { signal: AbortSignal }) =>
      new Promise((_resolve, reject) => {
        init.signal.addEventListener("abort", () => reject(init.signal.reason));
      }),
    ) as never;
    const error = await failure(client({ timeout: 5 }).translate("Hello", "French"));
    expect(error).toBeInstanceOf(NativError);
    expect(error.message).toContain("did not answer");
    expect(error.cause).toBeDefined();
  });

  it("pass network failures through", async () => {
    globalThis.fetch = vi.fn(async () => {
      throw new TypeError("fetch failed");
    }) as never;
    expect(await failure(client().translate("Hello", "French"))).toBeInstanceOf(TypeError);
  });
});
