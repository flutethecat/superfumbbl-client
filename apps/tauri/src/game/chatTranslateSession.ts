// Owner 12-10: the one chat translator of the running app (chatTranslate.ts holds the rules). The match view sets the
// match and offers lines; ChatTranslationLine reads the answers. Target = Settings > UI > Chat "Translate incoming
// chat to" ('' = Off).
import { fetch as tauriFetch } from '@tauri-apps/plugin-http';
import { createChatTranslator, type TranslateTransport } from './chatTranslate';
import { settings } from './settings';

const inTauri = typeof window !== 'undefined' && ('__TAURI_INTERNALS__' in window || '__TAURI__' in window);
/** The Tauri HTTP client on desktop (the relay is not the page origin), the browser fetch in the dev browser. */
const transport: TranslateTransport = (input, init) => (inTauri ? tauriFetch(input, init) : fetch(input, init));

export const chatTranslator = createChatTranslator({
  target: () => settings.chatTranslateTarget,
  transport,
  // never chat text: the status or the error's type only
  onFirstError: (detail) => { console.warn(`[chat-translate] ${detail}`); },
});
