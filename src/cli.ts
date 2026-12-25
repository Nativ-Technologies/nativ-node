/** The `nativ` command: `npx nativ-sdk localize locales/en.json --to fr,de`. */

import { parseArgs } from "node:util";

import { Nativ } from "./client.js";
import { NativError } from "./errors.js";
import { languageCode, languageName, localizeFile } from "./localize.js";
import type { BatchTranslator, FileResult } from "./localize.js";
import { VERSION } from "./version.js";

const FORMALITY = ["very_informal", "informal", "neutral", "formal", "very_formal"];

const HELP = `usage: nativ localize FILE [FILE ...] --to LANGS [options]

Translate an app's locale files into other languages: JSON (nested or flat
keys), Flutter ARB and Chrome extension messages.

Only strings missing from each target file are translated, so running it again
after adding strings pays for the new ones alone. Keys, order and existing
translations are kept. A translation that breaks a placeholder such as {name}
or %s is left out and reported.

options:
  --to LANGS         languages to translate into, separated by commas (fr,de,pt-BR)
  --from LANG        source language (default: en)
  --out PATTERN      where to save, with {lang} for the language and {name} for the
                     file name (default: the source path with its language replaced)
  --context TEXT     what the app is, or how it should sound
  --formality LEVEL  ${FORMALITY.join(", ")}
  --force            translate every string again, replacing existing translations
  --dry-run          show what would be translated, without an API key or any cost
  --json             print a report as JSON
  --version          print the version

Set NATIV_API_KEY first. Create a key at
https://dashboard.usenativ.com/settings?tab=api-keys

examples:
  nativ localize locales/en.json --to fr,de,ja
  nativ localize locales/en/*.json --to pt-BR --dry-run
  nativ localize strings.json --to fr --out 'i18n/{lang}/{name}'

For single texts, images, audio and subtitles on the command line, use the Python
package: uvx nativ --help
`;

export interface CliContext {
  client?: () => BatchTranslator;
  out?: (line: string) => void;
  err?: (line: string) => void;
}

/** Run up to four jobs at a time, and keep the results in order. */
async function settle<T>(jobs: (() => Promise<T>)[]): Promise<PromiseSettledResult<T>[]> {
  const results: PromiseSettledResult<T>[] = new Array(jobs.length);
  let next = 0;
  async function worker(): Promise<void> {
    while (next < jobs.length) {
      const index = next++;
      [results[index]] = await Promise.allSettled([jobs[index]()]);
    }
  }
  await Promise.all(Array.from({ length: Math.min(4, jobs.length) }, worker));
  return results;
}

const explain = (error: unknown) => (error instanceof Error ? error.message : String(error));

export async function main(argv: string[], context: CliContext = {}): Promise<number> {
  const out = context.out ?? ((line) => console.log(line));
  const err = context.err ?? ((line) => console.error(line));

  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        to: { type: "string" }, from: { type: "string" }, out: { type: "string" },
        context: { type: "string" }, formality: { type: "string" },
        force: { type: "boolean" }, "dry-run": { type: "boolean" }, json: { type: "boolean" },
        help: { type: "boolean", short: "h" }, version: { type: "boolean" },
      },
    });
  } catch (error) {
    err(`Error: ${explain(error)}`);
    return 2;
  }
  const { values, positionals } = parsed;
  if (values.version) {
    out(`nativ ${VERSION}`);
    return 0;
  }
  const [command, ...files] = positionals;
  if (values.help || !command) {
    out(HELP);
    return 0;
  }
  if (command !== "localize") {
    err(`Error: '${command}' is not a command here. This one has localize. For the others, use: uvx nativ --help`);
    return 2;
  }
  if (files.length === 0 || !values.to) {
    err("Error: say which file, and which languages, for example: nativ localize locales/en.json --to fr,de");
    return 2;
  }
  if (values.formality && !FORMALITY.includes(values.formality)) {
    err(`Error: --formality is one of ${FORMALITY.join(", ")}`);
    return 2;
  }

  let client: BatchTranslator | undefined;
  let codes: string[];
  try {
    codes = values.to.split(",").filter((part) => part.trim()).map(languageCode);
    codes.forEach(languageName); // Stop before any paid work if a code is wrong.
    if (!values["dry-run"]) client = (context.client ?? (() => new Nativ()))();
  } catch (error) {
    err(`Error: ${explain(error)}`);
    return 1;
  }

  const jobs = files.flatMap((file) => codes.map((code) => ({ file, code })));
  const settled = await settle(jobs.map(({ file, code }) => () =>
    localizeFile(client, file, code, {
      sourceCode: languageCode(values.from ?? "en"), out: values.out, context: values.context,
      formality: values.formality, force: values.force, dryRun: values["dry-run"],
    }),
  ));

  const results: FileResult[] = settled.flatMap((job) => (job.status === "fulfilled" ? [job.value] : []));
  const leftOut = results.reduce((sum, result) => sum + result.leftOut.length, 0);
  if (values.json) {
    // The same field names as the Python command.
    out(JSON.stringify(results.map(({ leftOut: left_out, ...rest }) => ({ ...rest, left_out })), null, 2));
  } else {
    for (const result of results) {
      if (values["dry-run"]) {
        const requests = `${result.requests} paid request${result.requests === 1 ? "" : "s"}`;
        out(`${result.file}: ${result.translated} to translate, ${result.kept} kept, ${requests}`);
        continue;
      }
      out(`${result.file}: ${result.translated} translated, ${result.kept} kept`);
      for (const item of result.leftOut) out(`  left out ${item.key}: ${item.reason}`);
    }
  }
  if (leftOut) {
    err(`${leftOut} left out, so the app shows the source language there. Run the same command to try again.`);
  }
  const hints = new Set<string>();
  let failed = false;
  settled.forEach((job, index) => {
    if (job.status === "fulfilled") return;
    failed = true;
    err(`Error: ${jobs[index].file} to ${jobs[index].code}: ${explain(job.reason)}`);
    if (job.reason instanceof NativError && job.reason.hint) hints.add(job.reason.hint);
  });
  hints.forEach((hint) => err(hint));
  return failed || leftOut ? 1 : 0;
}
