import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";

import { main } from "../src/cli.js";
import { InsufficientCreditsError } from "../src/index.js";
import { languageCode, languageName, localizeFile, placeholderProblem, targetPath } from "../src/localize.js";

// The Python package has the same command and the same cases: tests/test_localize.py.

/** Answers with `[text]`, or with a scripted translation. */
class FakeNativ {
  calls: { texts: string[]; language: string; options: any }[] = [];
  constructor(private answers: Record<string, string> = {}, private failAfter = Infinity) {}
  async translateBatch(texts: string[], language: string, options: any = {}) {
    if (this.calls.length >= this.failAfter) {
      throw new InsufficientCreditsError("Insufficient credits", { statusCode: 402 });
    }
    this.calls.push({ texts, language, options });
    return texts.map((text) => ({ translatedText: this.answers[text] ?? `[${text}]` }));
  }
}

let root: string;
const at = (name: string) => join(root, name);
const text = (name: string) => readFile(at(name), "utf8");
const read = async (name: string) => JSON.parse(await text(name));
async function write(name: string, data: unknown, indent: number | string = 2) {
  await mkdir(dirname(at(name)), { recursive: true });
  await writeFile(at(name), JSON.stringify(data, null, indent));
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "nativ-"));
});

describe("localizeFile", () => {
  it("keeps keys, order and other values", async () => {
    await write("locales/en.json", {
      home: { title: "Welcome, {name}!", steps: ["Sign up", "Invite people"] },
      "cart.items": "Items", price: "{amount}", version: 2, beta: true, link: "https://a.b/c",
    }, 4);
    const client = new FakeNativ();
    const result = await localizeFile(client, at("locales/en.json"), "pt-BR", { context: "A shop" });
    const saved = await read("locales/pt-BR.json");
    expect(saved).toEqual({
      home: { title: "[Welcome, {name}!]", steps: ["[Sign up]", "[Invite people]"] },
      "cart.items": "[Items]", price: "{amount}", version: 2, beta: true, link: "https://a.b/c",
    });
    expect(Object.keys(saved)).toEqual(["home", "cart.items", "price", "version", "beta", "link"]);
    expect(await text("locales/pt-BR.json")).toContain('\n    "home"');
    expect(result).toMatchObject({ translated: 4, kept: 0, copied: 2, requests: 1 });
    const [{ language, options }] = client.calls;
    expect(language).toBe("Portuguese (Brazil)");
    expect(options).toMatchObject({ targetLanguageCode: "pt-BR", sharedContext: true });
    expect(options.context).toMatch(/^A shop\nThese are interface strings/);
    expect(options.contextList).toEqual(["home.title", "home.steps.0", "home.steps.1", "cart.items"]);
  });

  it("only pays for new strings when it runs again", async () => {
    await write("locales/en.json", { a: "One", b: { c: "Two", d: "New" } });
    await write("locales/fr.json", { b: { c: "Deux", mine: "Garder" }, a: "Un", old: "Vieux" });
    const client = new FakeNativ();
    const result = await localizeFile(client, at("locales/en.json"), "fr");
    expect(client.calls[0].texts).toEqual(["New"]);
    expect(result.kept).toBe(2);
    expect(await read("locales/fr.json")).toEqual({
      a: "Un", b: { c: "Deux", d: "[New]", mine: "Garder" }, old: "Vieux",
    });
    const before = await text("locales/fr.json");
    expect((await localizeFile(client, at("locales/en.json"), "fr")).requests).toBe(0);
    expect(client.calls).toHaveLength(1);
    expect(await text("locales/fr.json")).toBe(before);
    await localizeFile(client, at("locales/en.json"), "fr", { force: true });
    expect(client.calls[1].texts).toEqual(["One", "Two", "New"]);
  });

  it("leaves out broken placeholders", async () => {
    await write("locales/en.json", { ok: "Hi {name}", bad: "Hello {name}", list: ["%d left"] });
    const client = new FakeNativ({ "Hello {name}": "Bonjour {nom}", "%d left": "reste" });
    const result = await localizeFile(client, at("locales/en.json"), "fr");
    expect(await read("locales/fr.json")).toEqual({ ok: "[Hi {name}]", list: ["%d left"] });
    expect(result.leftOut.map((item) => item.key)).toEqual(["bad", "list.0"]);
    expect(result.leftOut[0].reason).toContain("lost {name}");
  });

  it("saves paid work when credits run out", async () => {
    await write("locales/en.json", Object.fromEntries(Array.from({ length: 510 }, (_, n) => [`k${n}`, `Text ${n}`])));
    await expect(localizeFile(new FakeNativ({}, 1), at("locales/en.json"), "fr")).rejects.toThrow("Insufficient");
    expect(Object.keys(await read("locales/fr.json"))).toHaveLength(500);
    const client = new FakeNativ();
    await localizeFile(client, at("locales/en.json"), "fr");
    const last = Array.from({ length: 10 }, (_, n) => 500 + n);
    expect(client.calls[0].texts).toEqual(last.map((n) => `Text ${n}`));
    expect(client.calls[0].options.contextList).toEqual(last.map((n) => `k${n}`));
    expect(Object.keys(await read("locales/fr.json"))).toHaveLength(510);
  });

  it("reads Flutter and Chrome extension files", async () => {
    await write("l10n/app_en.arb", { "@@locale": "en", hi: "Hi", "@hi": { description: "A greeting" } });
    const client = new FakeNativ();
    await localizeFile(client, at("l10n/app_en.arb"), "pt-BR");
    expect(await read("l10n/app_pt_BR.arb")).toEqual({ "@@locale": "pt_BR", hi: "[Hi]" });
    await write("ext/_locales/en/messages.json", { name: { message: "My app $V$", description: "Title" } });
    await localizeFile(client, at("ext/_locales/en/messages.json"), "fr");
    expect(client.calls[1].texts).toEqual(["My app $V$"]);
    expect(await read("ext/_locales/fr/messages.json")).toEqual({
      name: { message: "[My app $V$]", description: "Title" },
    });
  });
});

it.each([
  ["Hi {name}", "Salut {name}", true],
  ["{n, plural, one {# item} other {# items by {user}}}",
    "{n, plural, one {# article} many {# articles} other {# articles de {user}}}", true],
  ["{n, plural, one {# item} other {# items}}", "{n} articles", false],
  ["%1$s of %2$s", "%2$s : %1$s", true],
  ["%s of %s", "%s", false],
  ["100% sure", "100 % sûr", true],
  ["{{ count }} left", "{{count}} restants", true],
  ['Read <a href="/en">terms</a>', 'Lire <a href="/fr">conditions</a>', true],
  ["Read <b>this</b>", "Lire ceci", false],
  ["Hi %{name}", "Bonjour %{name}", true],
  ["Hi %{name}", "Bonjour {name}", false],
  ["{percent}% off", "{percent} % de réduction", true],
])("placeholder rule: %s and %s", (source, translation, same) => {
  expect(placeholderProblem(source, translation) === undefined).toBe(same);
});

it.each([
  ["locales/en.json", "fr", "locales/fr.json"],
  ["locales/en/common.json", "pt-BR", "locales/pt-BR/common.json"],
  ["messages/en-US.json", "de", "messages/de.json"],
  ["res/en_US/a.json", "pt-BR", "res/pt_BR/a.json"],
  ["en-docs/en.json", "de", "en-docs/de.json"],
])("saves %s in %s as %s", (source, code, target) => {
  expect(targetPath(source, "en", code)).toBe(target);
});

it("knows languages by code and by name", () => {
  expect(["fr", "zh-Hant", "es-419", "pt_BR"].map(languageName)).toEqual([
    "French", "Chinese (Traditional)", "Spanish (Latin America)", "Portuguese (Brazil)",
  ]);
  expect(["French", "german", "ja", "pt-BR"].map(languageCode)).toEqual(["fr", "de", "ja", "pt-BR"]);
});

describe("the command", () => {
  async function run(argv: string[], client?: FakeNativ) {
    const shown = { out: "", err: "" };
    const code = await main(argv, {
      client: client && (() => client),
      out: (line) => { shown.out += `${line}\n`; }, err: (line) => { shown.err += `${line}\n`; },
    });
    return { code, ...shown };
  }

  it("shows the work first, then does it", async () => {
    await write("locales/en.json", { a: "One", b: "Two {x}" });
    const dry = await run(["localize", at("locales/en.json"), "--to", "fr,German", "--dry-run"]);
    expect(dry.code).toBe(0);
    expect(dry.out).toContain("de.json: 2 to translate, 0 kept, 1 paid request\n");
    expect(existsSync(at("locales/fr.json"))).toBe(false);
    const done = await run(["localize", at("locales/en.json"), "--to", "fr,de", "--json"], new FakeNativ({ "Two {x}": "Deux" }));
    expect(done.code).toBe(1);
    const report = JSON.parse(done.out);
    expect(report.map((item: any) => item.language)).toEqual(["fr", "de"]);
    expect(report[0].left_out[0].key).toBe("b");
    expect(done.err).toContain("try again");
    expect(await read("locales/de.json")).toEqual({ a: "[One]" });
  });

  it("explains mistakes before anything is paid for", async () => {
    await write("locales/en.json", { a: "One" });
    await write("strings.json", { a: "One" });
    const client = new FakeNativ();
    for (const [argv, words] of [
      [["localize", at("locales/en.json"), "--to", "fr,klingonese"], "klingonese"],
      [["localize", at("locales/en.yaml"), "--to", "fr"], "GitHub Action"],
      [["localize", at("locales/none.json"), "--to", "en-GB"], "no file"],
      [["localize", at("strings.json"), "--to", "fr"], "--out"],
      [["localize", at("locales/en.json")], "--to"],
      [["localize", at("locales/en.json"), "--to", "fr", "--formality", "posh"], "very_formal"],
      [["localize", at("locales/en.json"), "--too", "fr"], "--too"],
      [["translate", "Hello"], "uvx nativ"],
    ] as [string[], string][]) {
      const { code, err } = await run(argv, client);
      expect([argv.at(-1), code > 0, err.includes(words)]).toEqual([argv.at(-1), true, true]);
    }
    expect(client.calls).toEqual([]);
  });

  it("explains a missing key and running out of credits", async () => {
    await write("locales/en.json", { a: "One" });
    const key = process.env.NATIV_API_KEY;
    delete process.env.NATIV_API_KEY;
    expect((await run(["localize", at("locales/en.json"), "--to", "fr"])).err).toContain("NATIV_API_KEY");
    if (key) process.env.NATIV_API_KEY = key;
    const broke = await run(["localize", at("locales/en.json"), "--to", "fr"], new FakeNativ({}, 0));
    expect([broke.code, broke.err.includes("Add credits")]).toEqual([1, true]);
    expect(existsSync(at("locales/fr.json"))).toBe(false);
  });
});
