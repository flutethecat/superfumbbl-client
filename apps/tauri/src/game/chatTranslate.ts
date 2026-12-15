// Owner 10-12 (chat auto-translate), rebuilt 12-11 on order-66 per spec-translate-hosting-2026-12-10.md §10.4e.
//
// Incoming chat lines from the OTHER people in the match the coach plays or watches live are sent to the Super FUMBBL relay
// (https://translate.superfumbbl.com, LibreTranslate behind it) and the translation is shown under the line.
//
// Rules this module keeps (owner 12-10 grilling):
//  - the log entries are never touched: translations live in a small store beside the chat, keyed by message text;
//  - only while the local coach is IN a match as a coach or, since owner 12-14, spectating a live game (never replays);
//    the store is emptied and late answers are dropped when that match ends or the coach leaves it (`setMatch`);
//  - the request carries the message text only: no author name, no coach header, nothing about the local coach;
//  - in memory only, at most 2,000 lines; never on disk, in settings, bug reports or logs;
//  - nothing waits on it; failures are silent (one dev-log line per run, never chat text) and pause sending 60 s.

import { reactive } from 'vue';
import { CHAT_URL_RUN, renderChatEmoji } from './chatEmoji';
import { chatLineParts } from './chatLine';
import { looksLikeCommand } from './chatCommands';

/** Owner 10-12: where the translation renders in the Text chat style. 'subline' = a smaller muted line under the
 *  message (default); 'inline' = `original (translation)`. */
export type ChatTranslationLayout = 'subline' | 'inline';
export const CHAT_TRANSLATION_LAYOUT: ChatTranslationLayout = 'subline';

export const CHAT_TRANSLATE_ENDPOINT = 'https://translate.superfumbbl.com/api/translate';

/** The languages the Super FUMBBL server has models for (compose LT_LOAD_ONLY). */
export const CHAT_TRANSLATE_LANGUAGES = ['en', 'bg', 'de', 'es', 'fr', 'ga', 'it', 'nl', 'pl', 'ru', 'uk', 'zh'] as const;
export type ChatTranslateLanguage = (typeof CHAT_TRANSLATE_LANGUAGES)[number];

export interface ChatTranslation {
  text: string;
  /** Detected source language (lower-case ISO 639-1), '' when the relay did not say. */
  lang: string;
}

/** Settings migration: '' (off) or one of the server's languages; anything else is off. */
export function normalizeChatTranslateTarget(value: unknown): '' | ChatTranslateLanguage {
  if (typeof value !== 'string') return '';
  const v = value.trim().toLowerCase();
  return (CHAT_TRANSLATE_LANGUAGES as readonly string[]).includes(v) ? (v as ChatTranslateLanguage) : '';
}

/** The app locale's language part, matched to a server language ('zh-Hans' -> 'zh', 'en-GB' -> 'en'). */
function localeLanguage(uiLocale: string): string {
  return uiLocale.split('-')[0]!.toLowerCase();
}

/** A language's name in the UI language (Intl.DisplayNames), the code when the runtime cannot name it. */
export function chatTranslateLanguageName(code: string, uiLocale: string): string {
  try {
    const name = new Intl.DisplayNames([uiLocale, 'en'], { type: 'language' }).of(code);
    if (name && name.toLowerCase() !== code.toLowerCase()) return name.charAt(0).toLocaleUpperCase(uiLocale) + name.slice(1);
  } catch { /* old runtime: the code */ }
  return code;
}

/** The picker list: the app's own language first (when the server has it), the rest by name in the UI language. */
export function chatTranslatePickerLanguages(uiLocale: string): { code: ChatTranslateLanguage; name: string }[] {
  const own = localeLanguage(uiLocale);
  const all = CHAT_TRANSLATE_LANGUAGES.map((code) => ({ code, name: chatTranslateLanguageName(code, uiLocale) }));
  const first = all.filter((l) => l.code === own);
  const rest = all.filter((l) => l.code !== own).sort((a, b) => a.name.localeCompare(b.name, uiLocale));
  return [...first, ...rest];
}

/** Any `:shortcode:` token, known to the emoji list or not (Sol r2: `:trollface:`, `:flag-fr:`). */
const SHORTCODE = /(?<![\p{L}\p{N}_]):[A-Za-z0-9_+-]{2,40}:(?![\p{L}\p{N}_])/gu; // not inside "12:30:45" (Neon r1)

/** Top-level domains that mark a bare word as a host: the common generic ones and the countries our coaches play from
 *  (owner 12-11: a short list). Anything else after a dot is prose: "merci.desole", "bien.joue" are translated. */
const HOST_TLDS = 'com|org|net|edu|gov|mil|int|info|biz|io|gg|tv|me|co|app|dev|xyz|online|site|club|games|eu|uk|de|fr|es|it|nl|be|pl|ru|ua|bg|ie|pt|se|no|dk|fi|is|at|ch|cz|sk|hu|ro|gr|tr|ca|us|au|nz|br|ar|mx|cl|jp|cn|kr|tw|hk|sg|in|za';

/** A host anywhere in the text, with an optional port: "fumbbl.com", "fumbbl.com:443", "10.0.0.1:8080",
 *  "[fe80::abcd]:8080", punycode "xn--e1afmkfd.xn--p1ai" (Sol r2-r6). Removed wherever it stands for the link-only
 *  rule, so no wrapping punctuation ("<fumbbl.com>", "fumbbl.com—", "fumbbl.com,fumbbl.org") can make a link-only line
 *  look like words. A name.tld host needs a listed (or punycode) top-level domain. */
const HOST_SOURCE =
  String.raw`\[[0-9A-Fa-f:.]+\](?::\d{1,5})?|(?:\d{1,3}\.){3}\d{1,3}(?!\.[\p{L}\p{M}\p{N}-])(?::\d{1,5})?` +
  // a label is letters (with combining marks), digits, hyphens; the ending must close the word: not followed by more
  // letters ("fumbbl.community"), a hyphenated word ("foo.co-op") or another label ("oui.ca.va"), but a trailing
  // hyphen or dot is punctuation ("fumbbl.com-", "fumbbl.com.") (Sol r9, Neon r3)
  // ...and a contraction is not cut ("c'est.ca"), Neon r4
  String.raw`|(?<![\p{L}\p{M}\p{N}-]|\p{L}['’]|[\p{L}\p{M}\p{N}]\.)(?:[\p{L}\p{M}\p{N}-]+\.)+(?:xn--[A-Za-z0-9-]+|(?:${HOST_TLDS}))(?![\p{L}\p{M}\p{N}]|-[\p{L}\p{M}\p{N}]|\.[\p{L}\p{M}\p{N}])(?::\d{1,5})?`;
const HOST_RUN = new RegExp(HOST_SOURCE, 'giu');
const HOST_WHOLE = new RegExp(`^(?:${HOST_SOURCE})$`, 'iu');

/** A run the emoji renderer's link rule found: a real link, unless it is a bare word.word with no real domain ending
 *  ("merci.desole?" reads as a link to it, owner 12-11). */
/** The link rule's runs that are links by their start: scheme://, the colon schemes it knows, or www. */
const LINK_START = /^(?:[a-z][a-z0-9+.-]*:\/\/|(?:mailto|tel|sms|geo|magnet):|www\.)/i;

function isLinkRun(run: string): boolean {
  // a scheme the link rule matches (scheme://, mailto: and the like) or www.; "word.word:30/x" is a host and port,
  // judged by its ending (Neon r4)
  if (LINK_START.test(run)) return true;
  return HOST_WHOLE.test(run.split(/[/?#]/u)[0]!);
}

/** Cut shortcodes out of text with no URL in it, leaving hosts whole (an IPv6 address has colon runs a shortcode
 *  pattern would eat). */
function stripShortcodes(text: string): string {
  let out = '';
  let from = 0;
  for (const m of text.matchAll(HOST_RUN)) {
    out += text.slice(from, m.index).replace(SHORTCODE, ' ') + m[0];
    from = m.index! + m[0].length;
  }
  return out + text.slice(from).replace(SHORTCODE, ' ');
}

/** The message with every `:shortcode:` cut out (the rendered original keeps them), links left whole, whitespace
 *  collapsed. */
export function chatTextForTranslation(message: string): string {
  const plain = renderChatEmoji(message).filter((s) => !s.emoji).map((s) => s.t).join(' ');
  let out = '';
  let from = 0;
  CHAT_URL_RUN.lastIndex = 0;
  for (let m = CHAT_URL_RUN.exec(plain); m; m = CHAT_URL_RUN.exec(plain)) {
    out += stripShortcodes(plain.slice(from, m.index)) + m[0];
    from = m.index + m[0].length;
  }
  out += stripShortcodes(plain.slice(from));
  return out.replace(/\s+/gu, ' ').trim();
}

const LETTER = /\p{L}/gu;

/**
 * Worth a request? Lines that are only emoji, numbers, punctuation or links carry nothing to translate, and a single
 * token under three letters ("gg", "ok", "k") is the same in every language at this table.
 */
export function shouldTranslateChatText(text: string): boolean {
  // the emoji renderer's link recognition (scheme, www., mailto:, host/path), then every bare host wherever it stands
  const stripped = text.replace(CHAT_URL_RUN, (run: string, ...rest: unknown[]) => {
    const at = rest[rest.length - 2] as number;
    // a run right after a contraction's apostrophe is the end of a word ("c'est.ca?"), not a link (Neon r4)
    const afterContraction = /\p{L}['’]$/u.test(text.slice(Math.max(0, at - 2), at)) && !LINK_START.test(run);
    return !afterContraction && isLinkRun(run) ? ' ' : run;
  }).replace(HOST_RUN, ' ');
  const letters = stripped.match(LETTER)?.length ?? 0;
  if (letters === 0) return false;
  const wordy = stripped.split(/\s+/u).filter((token) => /\p{L}/u.test(token));
  // Chinese / Japanese / Korean put whole words in one or two characters ("谢谢", "加油"): never too short (Neon r1)
  if (/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(stripped)) return true;
  return !(wordy.length <= 1 && letters < 3);
}

/** The chat entry fields the eligibility rule reads (a subset of the store's LogEntry). */
export interface TranslatableChatEntry {
  kind: string;
  text: string;
  side?: string | null;
  restored?: true;
  local?: unknown;
}

/**
 * The text to send for an incoming chat line, or null when the line is never sent: not a server chat line from a
 * named home / away coach or spectator, the local coach's own line, a line put back after a rejoin, a `Console:`
 * reply, a `/` command, or nothing translatable once shortcodes are cut out.
 */
export function chatTranslationRequestText(entry: TranslatableChatEntry, localCoaches: readonly string[]): string | null {
  if (entry.kind !== 'talk' || entry.restored || entry.local) return null;
  if (entry.side !== 'home' && entry.side !== 'away' && entry.side !== 'spectator') return null;
  const { name, rest } = chatLineParts(entry.text);
  const author = name.trim().toLowerCase();
  if (!author || author === '?' || author === 'console') return null;
  if (localCoaches.some((c) => c.trim().toLowerCase() === author)) return null;
  if (looksLikeCommand(rest.trim())) return null;
  const text = chatTextForTranslation(rest);
  return text && shouldTranslateChatText(text) ? text : null;
}

/** The game fields the end-of-match rule reads (GameJson subset). */
export interface ChatTranslateGameFacts {
  gameId?: unknown;
  finished?: unknown;
  turnMode?: unknown;
  dialogParameter?: unknown;
}

/**
 * Is the match over for translation (Sol r1)? The same signals as the end-game frame adapter (endGameFrame.ts): the
 * `finished` timestamp (or true), turn mode `endGame`, the game-statistics dialog; plus a concession or the final
 * presentation. The view latches the answer per game, so a dismissed concession notice never reopens it.
 */
export function chatTranslateGameOver(g: ChatTranslateGameFacts, extra: { conceded: boolean; finalPresentation: boolean }): boolean {
  const finished = g.finished === true || (typeof g.finished === 'string' && g.finished.length > 0);
  const dialogId = (g.dialogParameter as { dialogId?: unknown } | null | undefined)?.dialogId;
  return finished || String(g.turnMode ?? '') === 'endGame' || String(dialogId ?? '') === 'gameStatistics'
    || extra.conceded || extra.finalPresentation;
}

export type TranslateTransport = (input: string, init?: RequestInit) => Promise<Response>;

export interface ChatTranslatorOptions {
  /** Current target language; '' = off. Read when a line is offered AND when a batch is sent. */
  target: () => string;
  transport: TranslateTransport;
  endpoint?: string;
  /** Called once per run on the first failure, with no chat text in it. */
  onFirstError?: (detail: string) => void;
  debounceMs?: number;
  maxBatch?: number;
  limit?: number;
  pauseMs?: number;
  now?: () => number;
}

export const CHAT_TRANSLATE_DEBOUNCE_MS = 150;
/** One line per request (12-11 live check): given several lines with source "auto", LibreTranslate detects ONE
 *  language for the whole batch, so a German line next to a French one came back as "old Glück euch beiden". */
export const CHAT_TRANSLATE_MAX_BATCH = 1;
export const CHAT_TRANSLATE_LIMIT = 2000;
export const CHAT_TRANSLATE_PAUSE_MS = 60_000;

/** Stored outcome per (target, text): a translation, or null = nothing to show (already in the target language). */
type Outcome = ChatTranslation | null;

function pick<T>(value: T | T[] | null | undefined, index: number, batched: boolean): T | undefined {
  if (Array.isArray(value)) return value[index];
  if (value == null) return undefined;
  return batched && index > 0 ? undefined : value; // a single answer only describes a single question
}

const sameLanguage = (a: string, b: string) => !!a && !!b && a.toLowerCase().split('-')[0] === b.toLowerCase().split('-')[0];

export function createChatTranslator(options: ChatTranslatorOptions) {
  const endpoint = options.endpoint ?? CHAT_TRANSLATE_ENDPOINT;
  const debounceMs = options.debounceMs ?? CHAT_TRANSLATE_DEBOUNCE_MS;
  const maxBatch = options.maxBatch ?? CHAT_TRANSLATE_MAX_BATCH;
  const limit = options.limit ?? CHAT_TRANSLATE_LIMIT;
  const pauseMs = options.pauseMs ?? CHAT_TRANSLATE_PAUSE_MS;
  const now = options.now ?? (() => Date.now());
  /** Reactive per key: a row reading one key repaints when that key lands, no other row does. */
  const store = reactive(new Map<string, Outcome>());
  const inflight = new Set<string>();
  let pending: string[] = [];
  let timer: ReturnType<typeof setTimeout> | null = null;
  let errorLogged = false;
  let pausedUntil = 0;
  let match = '';
  /** Bumped on every match change: an answer for an older generation is dropped. */
  let generation = 0;

  const key = (target: string, text: string) => `${target}\u0000${text}`;

  function remember(k: string, value: Outcome): void {
    store.delete(k);
    store.set(k, value);
    while (store.size > limit) {
      const oldest = store.keys().next().value;
      if (oldest === undefined) break;
      store.delete(oldest);
    }
  }

  function fail(detail: string): void {
    pausedUntil = now() + pauseMs;
    if (errorLogged) return;
    errorLogged = true;
    options.onFirstError?.(detail);
  }

  /** The match the local coach is playing or watching live ('' = none). A change empties the store and drops answers on the way. */
  function setMatch(next: string): void {
    if (next === match) return;
    match = next;
    generation++;
    if (timer) { clearTimeout(timer); timer = null; }
    pending = [];
    inflight.clear();
    store.clear();
    pausedUntil = 0;
  }

  /** Offer a line's request text (from chatTranslationRequestText). Never blocks; the answer lands in the store. */
  function offer(text: string): void {
    const target = options.target();
    if (!match || !target || !text) return;
    const k = key(target, text);
    if (store.has(k) || inflight.has(k) || pending.includes(text)) return;
    if (now() < pausedUntil) return; // paused after a failure: drop, never queue chat behind the relay
    pending.push(text);
    if (pending.length >= maxBatch) { void flush(); return; }
    if (!timer) timer = setTimeout(() => { void flush(); }, debounceMs);
  }

  /** Requests on the wire, so flush() also waits for lines that were sent the moment they were offered. */
  const running = new Set<Promise<void>>();

  /** Send what is queued now (the debounce timer calls this). Resolves when every answer on the wire is stored. */
  async function flush(): Promise<void> {
    if (timer) { clearTimeout(timer); timer = null; }
    const target = options.target();
    const texts = pending.filter((t) => !store.has(key(target, t)) && !inflight.has(key(target, t)));
    pending = [];
    if (match && target && texts.length && now() >= pausedUntil) {
      for (let i = 0; i < texts.length; i += maxBatch) {
        const sent = send(texts.slice(i, i + maxBatch), target, generation);
        running.add(sent);
        void sent.finally(() => running.delete(sent));
      }
    }
    await Promise.all([...running]);
  }

  async function send(batch: string[], target: string, gen: number): Promise<void> {
    for (const text of batch) inflight.add(key(target, text));
    const current = () => gen === generation;
    const finish = (text: string, value: Outcome | undefined) => {
      if (!current()) return;
      inflight.delete(key(target, text));
      if (value !== undefined) remember(key(target, text), value);
    };
    const batched = batch.length > 1;
    try {
      const response = await options.transport(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ q: batched ? batch : batch[0], target, source: 'auto', format: 'text' }),
      });
      if (!current()) return;
      if (!response.ok) {
        fail(`translation service answered HTTP ${response.status}`);
        for (const text of batch) finish(text, undefined);
        return;
      }
      const body = await response.json() as {
        translatedText?: string | string[];
        detectedLanguage?: { language?: string } | { language?: string }[] | null;
        provider?: string;
      };
      batch.forEach((text, i) => {
        const translated = pick(body.translatedText, i, batched);
        const detected = pick(body.detectedLanguage, i, batched)?.language;
        const lang = typeof detected === 'string' ? detected.toLowerCase() : '';
        if (typeof translated !== 'string') { finish(text, undefined); return; }
        const same = body.provider === 'none' || sameLanguage(lang, target) || !translated.trim()
          || translated.trim().toLowerCase() === text.trim().toLowerCase();
        finish(text, same ? null : { text: translated.trim(), lang });
      });
    } catch (error) {
      if (!current()) return;
      fail(`translation service unreachable (${error instanceof Error ? error.name : 'error'})`);
      for (const text of batch) finish(text, undefined);
    }
  }

  return {
    setMatch,
    offer,
    flush,
    /** The translation to show for a line's request text, or null. Reactive (per key). */
    get(text: string | null | undefined): ChatTranslation | null {
      const target = options.target();
      if (!text || !target) return null;
      return store.get(key(target, text)) ?? null;
    },
    size: () => store.size,
  };
}

export type ChatTranslator = ReturnType<typeof createChatTranslator>;
