# Nativ Node.js and TypeScript SDK

Localize text, app strings, images, video and subtitles in your brand's voice, from Node.js. This is the official client for [Nativ](https://www.usenativ.com), an AI localization platform.

Every translation uses your workspace's translation memory, glossary, style guides and brand voice. Fully typed, no runtime dependencies, ESM and CommonJS.

## Installation

```bash
npm install nativ-sdk
```

The package is `nativ-sdk`. The npm package called `nativ` is an unrelated project.

Create an API key in the [Nativ dashboard](https://dashboard.usenativ.com/settings?tab=api-keys), under Settings, API Keys. Put it in `NATIV_API_KEY`, and keep it on your server: never ship it to a browser or a mobile app.

## Quick start

```typescript
import { Nativ } from "nativ-sdk";

const client = new Nativ({ apiKey: "nativ_..." }); // or set NATIV_API_KEY env var

// Translate text
const result = await client.translate("Launch your product globally", "French");
console.log(result.translatedText); // "Lancez votre produit à l'international"
console.log(result.tmMatch);        // TM match details (score, source, etc.)

// Translate related strings together
const results = await client.translateBatch(
  ["Sign up", "Log in", "Settings"],
  "German",
  { context: "Buttons in a mobile app", sharedContext: true },
);
for (const r of results) {
  console.log(r.translatedText);
}
```

`sharedContext: true` sends up to 500 texts in one request. Terms stay consistent, it is faster, and it costs less: together they cost as much as one text, 10 credits a word for the first 100 words, then 1 a word, and at least 100. Without it, each text is a request of its own. `glossary` and `maxCharacters` (for example 30 for ad headlines) apply to every text in the list.

Short texts can mean several things. `contextList` says what each one is, in the same order, for example `contextList: ["signup.button", "login.button", "menu.settings"]`.

## Localize an app

```bash
npx nativ-sdk localize locales/en.json --to fr,de,ja
# locales/fr.json: 42 translated, 0 kept
# locales/de.json: 42 translated, 0 kept
# locales/ja.json: 42 translated, 0 kept
```

This reads JSON locale files (nested or flat keys), Flutter ARB files and Chrome extension messages.

- **Only missing strings are translated.** Run it again after adding strings and you pay for the new ones alone. Existing translations and extra keys stay as they are.
- **Placeholders are checked.** A translation that loses `{name}`, `{{count}}`, `%s`, a tag or an ICU plural is left out and reported, because it could break the app. Run the command again to retry it.
- **Related strings go together**, up to 500 in one paid request, so terms stay consistent. The key of each string goes along, because "Open" can be a button or a state.
- **`--dry-run`** shows what would be translated. It needs no API key and costs nothing.

Add `--context "Banking app for teenagers"` to say what the app is, `--out "i18n/{lang}/{name}"` to choose where files go, and `--json` for a report that scripts and AI agents can read. For YAML and PO files, use the [GitHub Action](https://github.com/Nativ-Technologies/nativ-github-action).

If your library uses key suffixes for plurals (`item_one`, `item_other`), they are translated as they are. Add `_few` and `_many` yourself for languages that need them.

## Features

### Translation

```typescript
const result = await client.translate(
  "Welcome to our platform",
  "Spanish",
  {
    context: "SaaS onboarding email subject line",
    formality: "formal",
    backtranslate: true,
  },
);

console.log(result.translatedText);  // translated text
console.log(result.backtranslation); // back-translation for QA
console.log(result.rationale);       // AI explanation of translation choices
console.log(result.tmMatch?.score);  // TM match percentage
```

### OCR — extract text from images

```typescript
const result = await client.extractText("screenshot.png");
console.log(result.extractedText);
```

### Translate the words in an image

Read the words, translate them, and put them back in place. The rest of the design stays as it is.

```typescript
import { writeFile } from "node:fs/promises";

const words = await client.extractTextSegments("banner_en.png");
const lines = await client.translateBatch(words, "French", {
  context: "Words on a summer sale banner",
  sharedContext: true,
});

const result = await client.localizeImage(
  "banner_en.png",
  words.map((original, i) => ({ original, translated: lines[i].translatedText })),
  "fr-FR",
);
await writeFile("banner_fr.png", Buffer.from(result.images[0].imageBase64, "base64"));
```

Check `lines` before you make the image. The result is a flat image, not editable layers.

### Styled text from a reference image

`culturalizeImage` draws one short text in the style of a reference image.

```typescript
const result = await client.culturalizeImage(
  "banner_en.png",
  "Soldes d'été",
  "fr",
  { numImages: 3 },
);
for (const img of result.images) {
  // img.imageBase64 contains the generated image
}
```

### Cultural sensitivity inspection

```typescript
const result = await client.inspectImage("ad_creative.jpg");
console.log(result.verdict); // "SAFE" or "NOT SAFE"
for (const issue of result.affectedCountries) {
  console.log(`${issue.country}: ${issue.issue} → ${issue.suggestion}`);
}
```

### Audio, video, and subtitles

```typescript
const draft = await client.transcribeAudio("clip.mp4", {
  keepBackgroundMusic: true,
});
const voices = await client.listVoices({ languageCode: "fr" });
const dub = await client.synthesizeAudio({
  language: "French",
  languageCode: "fr",
  voiceId: voices.voices[0].id,
  segments: draft.segments.map((s) => ({
    text: s.text,
    start_ms: s.startMs,
    end_ms: s.endMs,
  })),
  videoId: draft.videoId,
  sourceDurationMs: draft.durationMs,
  stemId: draft.stemId,
  keepBackgroundMusic: true,
});

const cues = await client.parseSubtitle("captions.srt");
const localized = await client.localizeSubtitles(["fr", "de"], {
  subtitle: "captions.srt",
});
console.log(localized.languages[0].srtUtf8);
```

### Translation memory

```typescript
// Search
const matches = await client.searchTm("Sign up", {
  targetLanguageCode: "fr",
});
for (const m of matches) {
  console.log(`${m.score}% — ${m.sourceText} → ${m.targetText}`);
}

// Add entry
await client.addTmEntry(
  "Sign up",
  "S'inscrire",
  "en",
  "fr-FR",
  { name: "onboarding CTA" },
);

// List & filter
const entries = await client.listTmEntries({
  targetLanguageCode: "fr-FR",
  enabledOnly: true,
});
console.log(`${entries.total} entries`);

// Stats
const stats = await client.getTmStats();
console.log(`${stats.total} total, ${stats.enabled} enabled`);
```

### Languages

```typescript
const languages = await client.getLanguages();
for (const lang of languages) {
  console.log(`${lang.language} (${lang.languageCode}) — formality: ${lang.formality}`);
}
```

### Style guides & brand voice

```typescript
// List style guides
const guides = await client.getStyleGuides();
for (const g of guides) {
  console.log(`${g.title} — ${g.isEnabled ? "enabled" : "disabled"}`);
}

// Get brand voice prompt
const voice = await client.getBrandVoice();
console.log(voice.prompt);

// Create a style guide
await client.createStyleGuide(
  "Tone of Voice",
  "Always use active voice. Avoid jargon.",
);
```

## Error handling

Every error says what happened in `message`, and what to do next in `hint`.

```typescript
import { Nativ, NativError } from "nativ-sdk";

const client = new Nativ();

try {
  const result = await client.translate("Hello", "French");
} catch (error) {
  if (error instanceof NativError) {
    console.log(error.message, error.hint);
  }
}
```

All errors extend `NativError` and carry `hint`, `statusCode` and `body`.

| Error                      | HTTP | When                          |
|----------------------------|------|-------------------------------|
| `AuthenticationError`      | 401  | Invalid or missing API key    |
| `InsufficientCreditsError` | 402  | Not enough credits            |
| `ValidationError`          | 400, 422 | Bad request parameters    |
| `NotFoundError`            | 404  | Resource not found            |
| `RateLimitError`           | 429  | Too many requests             |
| `ServerError`              | 5xx  | Nativ API server error        |

## Configuration

```typescript
const client = new Nativ({
  apiKey: "nativ_...",            // or NATIV_API_KEY env var
  baseUrl: "https://...",        // or NATIV_API_URL env var (default: api.usenativ.com)
  timeout: 120_000,              // request timeout in ms (default: 2 minutes)
});
```

## Requirements

- Node.js 18+ (uses native `fetch`)
- Zero runtime dependencies

## For AI agents

- **[Nativ MCP server](https://www.usenativ.com/integrations/mcp/)**: use Nativ from Claude, ChatGPT, Grok Build and other AI apps.
- **[nativ-vercel-ai](https://www.npmjs.com/package/nativ-vercel-ai)**: tools for the Vercel AI SDK.
- **[nativ](https://pypi.org/project/nativ/)**: the Python SDK and command line tool.
- **[Coding agents](https://www.usenativ.com/integrations/coding-agents/)**: set up Claude Code, Codex, Grok Build (formerly Cursor), VS Code, Antigravity and more.

## License

MIT
