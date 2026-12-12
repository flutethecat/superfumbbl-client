<script setup lang="ts">
/**
 * Owner 10-12 / 12-10: an incoming chat line's translation (game/chatTranslate.ts). Renders nothing until the relay
 * answers, so only this small component repaints when a translation lands, never the chat pane around it.
 * `requestText` is the line's request text (chatTranslationRequestText) or null for a line that is never translated.
 * Variants: 'subline' (Text chat style, under the message), 'inline' (`(translation)` after it), 'bubble' (below the
 * bubble, outside its frame). Toasts render their own translation (ChatToast.vue, owner 12-11).
 * No whitespace between tags on purpose: the chat pane is a <pre>.
 */
import { computed } from 'vue';
import { chatTranslator } from '../game/chatTranslateSession';
import { chatTranslateLanguageName } from '../game/chatTranslate';
import { $t } from '../i18n';
import { localeRef } from '../i18n/state';
import { settings } from '../game/settings';

const props = withDefaults(defineProps<{
  requestText: string | null;
  variant?: 'subline' | 'inline' | 'bubble';
}>(), { variant: 'subline' });

const translation = computed(() => chatTranslator.get(props.requestText));
/** The translation is in the target language: screen readers pronounce it in that language (Sol r2). */
const lang = computed(() => settings.chatTranslateTarget || undefined);
const title = computed(() => {
  const lang = translation.value?.lang;
  return lang
    ? $t('chat.translation.fromLanguage', { language: chatTranslateLanguageName(lang, localeRef.value) })
    : $t('chat.translation.fromUnknown');
});
</script>

<template><span v-if="translation && variant === 'inline'" class="chat-translation chat-translation--inline" data-chat-translation :lang="lang" :title="title">{{ ' (' }}{{ translation.text }}{{ ')' }}</span><span v-else-if="translation" class="chat-translation" :class="`chat-translation--${variant}`" data-chat-translation :lang="lang" :title="title">{{ translation.text }}</span></template>

<style scoped>
.chat-translation {
  display: block;
  font-style: italic;
  opacity: 0.7;
  font-size: max(var(--ui-min-text-size, 12px), 0.9em); /* never under the minimum text size (Sol r1) */
  line-height: 1.3;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
.chat-translation--inline { display: inline; font-size: inherit; }
/* Text style: the chat pane is a <pre> and each line ends in a newline; a block here would leave an empty line after
   it, a full-width inline block does not */
.chat-translation--subline { display: inline-block; width: 100%; }
/* below the bubble, outside its frame: indented to the bubble's text, muted on the pane */
.chat-translation--bubble {
  flex: none;
  margin: 0.15em 0 0 0.9em;
  color: var(--ui-text, #f4f1e9);
  text-align: left;
}
/* high contrast lifts muted text to full strength: the translation too (Neon r1) */
:global(html.sf-high-contrast .chat-translation) { opacity: 1; } /* whole selector global (Sol r9) */
</style>
