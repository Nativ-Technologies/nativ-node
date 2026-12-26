/**
 * Translate an app's locale files. This is what `npx nativ-sdk localize` runs.
 *
 * Reads JSON locale files (nested or flat keys), Flutter ARB files and Chrome
 * extension messages. Only strings missing from the target file are translated,
 * so running it again after adding a few strings pays for those strings alone.
 *
 * The `nativ` Python package has the same command. Keep the two in step: the
 * tests of both use the same cases.
 */

import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { basename, dirname, extname } from "node:path";

import { sharedRequests } from "./client.js";
import type { TranslateBatchOptions, Translation } from "./types.js";

type Path = (string | number)[];
type Json = unknown;

/** The part of the client this needs. */
export interface BatchTranslator {
  translateBatch(
    texts: string[],
    targetLanguage: string,
    options?: TranslateBatchOptions,
  ): Promise<Pick<Translation, "translatedText">[]>;
}

export interface LocalizeOptions {
  sourceCode?: string;
  /** Where to save, with `{lang}` for the language and `{name}` for the file name. */
  out?: string;
  context?: string;
  formality?: string;
  force?: boolean;
  dryRun?: boolean;
}

export interface FileResult {
  source: string;
  file: string;
  language: string;
  translated: number;
  kept: number;
  copied: number;
  requests: number;
  leftOut: { key: string; reason: string }[];
}

/** The files or options cannot be used. The message says how to fix it. */
export class LocalizeError extends Error {}

// ---------------------------------------------------------------------------
// Languages
// ---------------------------------------------------------------------------

const names = new Intl.DisplayNames(["en"], {
  type: "language", fallback: "none", languageDisplay: "standard",
} as Intl.DisplayNamesOptions);

function displayName(code: string): string | undefined {
  try {
    return names.of(code.replace(/_/g, "-")) ?? undefined;
  } catch {
    return undefined;
  }
}

/** `pt-BR` becomes `Portuguese (Brazil)`. */
export function languageName(code: string): string {
  const name = displayName(code);
  if (!name) {
    throw new LocalizeError(
      `'${code}' is not a language code this command knows. Use codes such as fr, de, ja or pt-BR.`,
    );
  }
  return name;
}

/** Accept `fr` or `French`, and return the code. */
export function languageCode(language: string): string {
  const wanted = language.trim();
  if (displayName(wanted)) return wanted;
  const letters = "abcdefghijklmnopqrstuvwxyz";
  for (const first of letters) {
    for (const second of letters) {
      if (displayName(first + second)?.toLowerCase() === wanted.toLowerCase()) return first + second;
    }
  }
  return wanted;
}

// ---------------------------------------------------------------------------
// Placeholders
// ---------------------------------------------------------------------------

const CODE =
  /(?<double>\{\{[^{}]*\}\})|(?<other>[$%]\{[^{}]*\}|\$t\([^)]*\)|\$[A-Za-z0-9_@]+\$|%\([A-Za-z_]\w*\)[sdif]|%(?:\d+\$)?[-+0#]*\d*(?:\.\d+)?(?:hh|ll|[hlLqjzt])?[sdiufFeEgGxXoc@])|(?<tag><\/?[A-Za-z][\w.-]*)(?:\s[^<>]*)?\/?>/g;

/** Names of `{arguments}`, including those inside ICU plural branches. */
function icuArguments(text: string): Set<string> {
  const found = new Set<string>();

  function message(at: number, inside: boolean): number {
    while (at < text.length) {
      if (text[at] === "{") at = argument(at + 1);
      else if (text[at] === "}" && inside) return at + 1;
      else at += 1;
    }
    return at;
  }

  function argument(at: number): number {
    const end = at + text.slice(at).search(/[,{}]/);
    if (end < at) return text.length;
    if (text[end] === "{") return end;
    const name = text.slice(at, end).trim();
    if (text[end] === "}") {
      found.add(`{${name}}`);
      return end + 1;
    }
    const kind = /^\s*(plural|selectordinal|select)\s*,/.exec(text.slice(end + 1));
    if (!kind) {
      found.add(`{${name}}`);
      const close = text.indexOf("}", end + 1);
      return close >= 0 ? close + 1 : text.length;
    }
    found.add(`{${name}, ${kind[1]}}`);
    at = end + 1 + kind[0].length;
    while (at < text.length && text[at] !== "}") {
      at = text[at] === "{" ? message(at + 1, true) : at + 1;
    }
    return at + 1;
  }

  message(0, false);
  return found;
}

/** Everything in a string that code reads: `{name}`, `%{name}`, `%s`, `<b>`. */
export function placeholders(text: string): Map<string, number> {
  const found = new Map<string, number>();
  for (const { groups = {} } of text.matchAll(CODE)) {
    if (groups.double) found.set(groups.double.replace(/\s/g, ""), 1);
    else if (groups.other) found.set(groups.other, (found.get(groups.other) ?? 0) + 1);
    else found.set(`${groups.tag}>`, 1);
  }
  for (const name of icuArguments(text.replace(CODE, " "))) found.set(name, 1);
  return found;
}

/** Why a translation cannot be used, or undefined when it can. */
export function placeholderProblem(source: string, translation: string): string | undefined {
  const before = placeholders(source);
  const after = placeholders(translation);
  const more = (a: Map<string, number>, b: Map<string, number>) =>
    [...a].filter(([name, count]) => count > (b.get(name) ?? 0)).map(([name]) => name).sort();
  const lost = more(before, after);
  const added = more(after, before);
  const parts = [];
  if (lost.length) parts.push(`the translation lost ${lost.join(", ")}`);
  if (added.length) parts.push(`the translation added ${added.join(", ")}`);
  return parts.join(" and ") || undefined;
}

function hasWords(text: string): boolean {
  const plain = text.replace(/https?:\/\/\S+|\S+@\S+\.\S+/g, " ").replace(/\{\w*\}/g, " ").replace(CODE, " ");
  return /\p{L}/u.test(plain);
}

// ---------------------------------------------------------------------------
// Files
// ---------------------------------------------------------------------------

const isObject = (node: Json): node is Record<string, Json> =>
  typeof node === "object" && node !== null && !Array.isArray(node);
const id = (path: Path) => JSON.stringify(path);
const isArb = (file: string) => extname(file) === ".arb";
const isChrome = (file: string) =>
  file.split(/[\\/]/).includes("_locales") && basename(file) === "messages.json";

/** Every string to translate, with its path, in file order. */
function* strings(node: Json, file: string, path: Path = []): Generator<[Path, string]> {
  if (typeof node === "string") {
    if (!isChrome(file) || (path.length === 2 && path[1] === "message")) yield [path, node];
  } else if (Array.isArray(node)) {
    for (const [index, value] of node.entries()) yield* strings(value, file, [...path, index]);
  } else if (isObject(node)) {
    for (const [name, value] of Object.entries(node)) {
      if (!(isArb(file) && name.startsWith("@"))) yield* strings(value, file, [...path, name]);
    }
  }
}

function at(node: Json, path: Path): Json {
  let current: any = node;
  for (const part of path) current = current?.[part];
  return current;
}

const LEFT_OUT = Symbol("left out");

/** The target file: the source's order, plus any extra keys already there. */
function build(source: Json, existing: Json, done: Map<string, string>, ours: Set<string>, path: Path = []): Json {
  if (Array.isArray(source)) {
    const old = Array.isArray(existing) ? existing : [];
    // A list cannot have a gap, so a string left out stays in the source language.
    return source.map((value, index) => {
      const item = build(value, old[index], done, ours, [...path, index]);
      return item === LEFT_OUT ? value : item;
    });
  }
  if (isObject(source)) {
    const old = isObject(existing) ? existing : {};
    const built: Record<string, Json> = {};
    for (const [name, value] of Object.entries(source)) {
      const item = build(value, old[name], done, ours, [...path, name]);
      if (item !== LEFT_OUT) built[name] = item;
    }
    for (const [name, value] of Object.entries(old)) if (!(name in source)) built[name] = value;
    return built;
  }
  if (ours.has(id(path))) return done.get(id(path)) ?? LEFT_OUT;
  return existing ?? source;
}

/** Where to save a language: `locales/en.json` becomes `locales/fr.json`. */
export function targetPath(source: string, sourceCode: string, code: string, out?: string): string {
  const underscore = isArb(source) || isChrome(source);
  if (out) {
    if (!out.includes("{lang}")) {
      throw new LocalizeError("--out needs {lang} in it, for example 'locales/{lang}.json'.");
    }
    return out
      .replaceAll("{lang}", underscore ? code.replace(/-/g, "_") : code)
      .replaceAll("{name}", basename(source));
  }
  const base = sourceCode.split(/[-_]/)[0].replace(/\W/g, "");
  const pattern = new RegExp(
    `(?<![A-Za-z0-9])${base}(?:[-_](?:[A-Z]{2}|[A-Z][a-z]{3}|us|gb))?(?![A-Za-z0-9])`, "g",
  );
  const last = [...source.matchAll(pattern)].pop();
  if (!last) {
    throw new LocalizeError(
      `Can't tell where to save the other languages, because '${source}' has no '${sourceCode}' ` +
        "in its path. Say where with --out, for example --out 'locales/{lang}.json'.",
    );
  }
  const written = underscore || last[0].includes("_") ? code.replace(/-/g, "_") : code;
  return source.slice(0, last.index) + written + source.slice(last.index! + last[0].length);
}

async function read(file: string): Promise<{ data: Json; text: string }> {
  if (![".json", ".arb"].includes(extname(file))) {
    throw new LocalizeError(
      `'${file}' is not a JSON or ARB file. For YAML and PO files, use the Nativ GitHub Action: ` +
        "https://github.com/Nativ-Technologies/nativ-github-action",
    );
  }
  let text: string;
  try {
    text = (await readFile(file, "utf8")).replace(/^\uFEFF/, "");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    throw new LocalizeError(`There is no file at '${file}'.`);
  }
  let data: Json;
  try {
    data = JSON.parse(text);
  } catch (error) {
    throw new LocalizeError(`'${file}' is not valid JSON: ${(error as Error).message}`);
  }
  if (!Array.isArray(data) && !isObject(data)) {
    throw new LocalizeError(`'${file}' has no keys to translate.`);
  }
  return { data, text };
}

function describe(context: string | undefined, paths: Path[]): string {
  const about =
    "These are interface strings from an app's locale file. Keep placeholders such as {name}, " +
    "%{name}, {{count}} and %s, HTML tags and ICU plural syntax exactly as they are. Their keys, in the " +
    `same order: ${paths.map((path) => path.join(".")).join(", ")}`;
  return context?.trim() ? `${context.trim()}\n${about}` : about;
}

/**
 * Translate one locale file into one language and save it.
 *
 * A translation that lost or invented a placeholder is left out instead of
 * saved, because it could break the app. Apps show the source language for a
 * missing string, and running the command again tries it again.
 */
export async function localizeFile(
  client: BatchTranslator | undefined,
  source: string,
  code: string,
  options: LocalizeOptions = {},
): Promise<FileResult> {
  const sourceCode = options.sourceCode ?? "en";
  const { data, text: sourceText } = await read(source);
  const file = targetPath(source, sourceCode, code, options.out);
  if (file === source) throw new LocalizeError(`'${code}' is the language of '${source}' itself.`);
  const existing = existsSync(file) ? (await read(file)).data : undefined;
  const result: FileResult = {
    source, file, language: code, translated: 0, kept: 0, copied: 0, requests: 0, leftOut: [],
  };

  const done = new Map<string, string>();
  const todo: [Path, string][] = [];
  const found = [...strings(data, source)];
  for (const [path, text] of found) {
    const old = at(existing, path);
    if (typeof old === "string" && old.trim() && !options.force) {
      done.set(id(path), old);
      result.kept += 1;
    } else if (!hasWords(text)) {
      done.set(id(path), text);
      result.copied += 1;
    } else {
      todo.push([path, text]);
    }
  }

  const groups = sharedRequests(todo.map(([, text]) => text));
  result.requests = groups.length;
  if (options.dryRun || !client) {
    result.translated = todo.length;
    return result;
  }

  async function save(): Promise<void> {
    let built = build(data, existing, done, new Set(found.map(([path]) => id(path))));
    if (isArb(source) && isObject(built)) {
      // Descriptions belong in the source file only.
      const old = isObject(existing) ? existing : {};
      const kept = Object.entries(built).filter(
        ([name]) => name !== "@@locale" && (!name.startsWith("@") || name in old),
      );
      built = { "@@locale": code.replace(/-/g, "_"), ...Object.fromEntries(kept) };
    }
    if (JSON.stringify(built) === JSON.stringify(existing)) return;
    await mkdir(dirname(file), { recursive: true });
    const indent = /\n([ \t]+)\S/.exec(sourceText)?.[1] ?? "  ";
    await writeFile(file, `${JSON.stringify(built, null, indent)}\n`);
  }

  let finished = false;
  let start = 0;
  try {
    for (const group of groups) {
      const part = todo.slice(start, start + group.length);
      start += group.length;
      const translations = await client.translateBatch(group, languageName(code), {
        targetLanguageCode: code,
        sourceLanguage: languageName(sourceCode),
        sourceLanguageCode: sourceCode,
        context: describe(options.context, part.map(([path]) => path)),
        formality: options.formality,
        sharedContext: true,
      });
      for (const [index, [path, text]] of part.entries()) {
        const { translatedText } = translations[index];
        const reason = placeholderProblem(text, translatedText);
        if (reason) {
          result.leftOut.push({ key: path.join("."), reason });
        } else {
          done.set(id(path), translatedText);
          result.translated += 1;
        }
      }
    }
    finished = true;
  } finally {
    // Keep work that is already paid for, even if a later request failed.
    if (finished || result.translated) await save();
  }
  return result;
}
