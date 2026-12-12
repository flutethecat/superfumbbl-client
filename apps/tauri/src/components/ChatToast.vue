<script setup lang="ts">
import { computed } from 'vue';
import type { ChatToastRole } from '../game/chatAuthor';
import ChatEmojiText from './ChatEmojiText.vue';
import { chatTranslator } from '../game/chatTranslateSession';
import { chatTranslateLanguageName } from '../game/chatTranslate';
import { settings } from '../game/settings';
import { localeRef } from '../i18n/state';
import { $t } from '../i18n';

const props = withDefaults(defineProps<{
  sender?: string;
  text: string;
  role?: ChatToastRole;
  textSize?: number;
  /** Owner 12-10 (chat auto-translate): the line's request text, null = not translated. Owner 12-11: once the relay
   *  answers, the translation is the toast's main text and the original sits below it in italics. */
  translateText?: string | null;
}>(), {
  sender: '',
  role: 'neutral',
  textSize: 17,
  translateText: null,
});

defineEmits<{ open: [] }>();

const toastTextSize = computed(() => {
  const value = Number(props.textSize);
  return Number.isFinite(value) ? Math.round(Math.min(28, Math.max(12, value)) * 10) / 10 : 17;
});
const translation = computed(() => chatTranslator.get(props.translateText));
const translatedTitle = computed(() => {
  const lang = translation.value?.lang;
  return lang
    ? $t('chat.translation.fromLanguage', { language: chatTranslateLanguageName(lang, localeRef.value) })
    : $t('chat.translation.fromUnknown');
});
/** Owner 12-11: a small italic "Translated from X" in the toast's top-right corner whenever it shows a translation. */
const translatedBadge = computed(() => {
  const lang = translation.value?.lang;
  return lang
    ? $t('chat.translation.label', { language: chatTranslateLanguageName(lang, localeRef.value) })
    : $t('chat.translation.labelUnknown');
});
const accessibleLabel = computed(() => {
  const sender = props.sender.trim() || 'Chat';
  const translated = translation.value?.text; // read aloud first, the original after it
  return translated ? `${sender} (${translatedBadge.value}): ${translated} (${props.text})` : `${sender}: ${props.text}`;
});
</script>

<template>
  <button type="button" class="chat-toast" :class="`chat-toast--${role}`" :data-author-role="role"
    :data-text-size="toastTextSize" :style="{ '--chat-toast-text-size': `${toastTextSize}px` }"
    :aria-label="accessibleLabel" :title="$t('hud.chatToast.openChat')" @click="$emit('open')">
    <span v-if="translation" class="chat-toast-head"><span class="chat-toast-sender">{{ sender || $t('hud.chatToast.chat') }}</span><span class="chat-toast-badge" data-chat-translation-badge aria-hidden="true">{{ translatedBadge }}</span></span>
    <span v-else class="chat-toast-sender">{{ sender || $t('hud.chatToast.chat') }}</span>
    <template v-if="translation">
      <span class="chat-toast-text" data-chat-translation :lang="settings.chatTranslateTarget || undefined" :title="translatedTitle">{{ translation.text }}</span>
      <span class="chat-toast-original" data-chat-original :lang="translation.lang || undefined"><ChatEmojiText :text="text" /></span>
    </template>
    <span v-else class="chat-toast-text"><ChatEmojiText :text="text" /></span>
  </button>
</template>

<style scoped>
.chat-toast.chat-toast--blue {
  --chat-deep: var(--seat-home-deep, #080c64);
  --chat-mid: var(--seat-home-mid, #003eb3);
  --chat-sheen: var(--seat-home-bright, #0058fe);
  --chat-border: var(--seat-home-text, #4a86fe);
  --chat-inner: #d9efff;
  --chat-name: #fff0cc;
  --chat-body: #f4f1e9;
  --chat-glow: var(--seat-home-bright, #0058fe);
}
.chat-toast.chat-toast--red {
  /* Keep Away unmistakably red without filling the toast with the sprite palette's
     brightest signal red. These are chat-only shades; pitch/HUD seat colors remain
     unchanged. */
  --chat-deep: #4b070b;
  --chat-mid: #851118;
  --chat-sheen: #b62c34;
  --chat-border: #d3545c;
  --chat-inner: #f3b8b5;
  --chat-name: #fff0cc;
  --chat-body: #f4f1e9;
  --chat-glow: #a6242c;
}
.chat-toast.chat-toast--green {
  --chat-deep: #041e12;
  --chat-mid: #0c4d2b;
  --chat-sheen: #1b7545;
  --chat-border: #7be4a0;
  --chat-inner: #d8ffe5;
  --chat-name: #fff0cc;
  --chat-body: #f4f1e9;
  --chat-glow: #2ac36a;
}
.chat-toast.chat-toast--neutral {
  --chat-deep: #11161d;
  --chat-mid: #29313c;
  --chat-sheen: #46515f;
  --chat-border: #b4c0ce;
  --chat-inner: #edf3f8;
  --chat-name: #fff0cc;
  --chat-body: #f4f1e9;
  --chat-glow: #77889e;
}

/* The host view still owns a neutral `.pitch-host.hud-chrome .chat-toast` skin for
   non-chat system notices. This deliberately higher-specificity root keeps an
   authored chat toast's full Final Fantasy seat frame from being flattened by
   that later host rule. */
button.chat-toast[data-author-role][data-author-role] {
  appearance: none;
  position: relative;
  isolation: isolate;
  width: max-content;
  min-width: min(240px, calc(100vw - 32px), var(--chat-toast-avail, 100vw));
  max-width: min(390px, calc(100vw - 32px), var(--chat-toast-avail, 100vw));
  box-sizing: border-box;
  border: 2px solid var(--chat-border);
  border-left-width: 5px;
  border-radius: 5px;
  padding: 9px 13px 10px;
  background:
    linear-gradient(150deg, rgb(255 255 255 / 0.13), transparent 34%),
    linear-gradient(180deg, var(--chat-sheen) 0, var(--chat-mid) 18%, var(--chat-deep) 100%);
  color: var(--chat-body);
  box-shadow:
    0 4px 0 #030507,
    0 8px 20px rgb(0 0 0 / 0.72),
    0 0 12px color-mix(in srgb, var(--chat-glow) 58%, transparent),
    inset 0 1px 0 rgb(255 255 255 / 0.42),
    inset 0 -2px 0 rgb(0 0 0 / 0.48);
  font: inherit;
  font-size: max(var(--ui-min-text-size, 12px), var(--chat-toast-text-size, 12px));
  text-align: left;
}
.chat-toast::before {
  content: '';
  position: absolute;
  inset: 2px;
  z-index: -1;
  border: 1px solid color-mix(in srgb, var(--chat-inner) 62%, transparent);
  border-radius: 2px;
  pointer-events: none;
}
.chat-toast:is(.chat-toast--blue, .chat-toast--red, .chat-toast--green, .chat-toast--neutral):hover {
  border-color: var(--chat-inner);
  filter: brightness(1.1);
}
.chat-toast:focus-visible {
  outline: 3px solid var(--chat-inner);
  outline-offset: 3px;
}
.chat-toast-sender {
  display: block;
  overflow-wrap: anywhere;
  color: var(--chat-name);
  font-weight: 900;
  letter-spacing: 0.045em;
  text-shadow: 0 1px 0 #000, 0 0 6px var(--chat-glow);
}
.chat-toast-text {
  display: -webkit-box;
  overflow: hidden;
  color: var(--chat-body);
  line-height: 1.35;
  text-overflow: ellipsis;
  overflow-wrap: anywhere;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 3;
}
/* owner 12-11: the "Translated from X" note, top right on the sender line */
.chat-toast-head {
  display: flex;
  align-self: stretch; /* the toast is a column flex box; a button may not stretch its rows (Neon r8) */
  width: 100%;
  align-items: baseline;
  justify-content: space-between;
  gap: 0.8em;
}
.chat-toast-head .chat-toast-sender { flex: 1 1 auto; min-width: 0; }
.chat-toast-badge {
  flex: 0 0 auto; /* the name gives way first; the note wraps only past 55% (Neon r8) */
  max-width: 55%;
  font-size: max(var(--ui-min-text-size, 12px), 0.7em);
  font-style: italic;
  font-weight: 400;
  letter-spacing: 0;
  line-height: 1.3;
  text-align: right; /* full strength: small italic text needs the toast's full contrast (Sol r14) */
  text-shadow: none;
  overflow-wrap: anywhere;
}
/* owner 12-11: a translated toast shows the original below the translation, in italics, muted */
.chat-toast-original {
  display: -webkit-box;
  overflow: hidden;
  margin-top: 0.2em;
  font-style: italic;
  opacity: 0.7;
  font-size: max(var(--ui-min-text-size, 12px), 0.9em);
  line-height: 1.3;
  text-overflow: ellipsis;
  overflow-wrap: anywhere;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 2;
}
:global(html.sf-high-contrast .chat-toast-original) { opacity: 1; }
/* emoji stay upright in the italic original (Neon r5) */
.chat-toast-original :deep(.chat-emoji) { font-style: normal; }
</style>
