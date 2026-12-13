<script setup lang="ts">
// Owner 12-13: turning chat translation on from the Chat window's settings bar shows the Settings notice (machine
// translation may not be exact, and where the lines are sent) as a card beside the window. It is no dialog: the match's
// keys and controller go on as before, and nothing in the window moves. Only keys pressed inside the card stay in it.
import { computed } from 'vue';
import { $t } from '../i18n';

/** The Chat window's place in the game view (the card's own parent): the card sits above it, or under it when there is no
 *  room above, always inside the view. */
const props = defineProps<{ anchor: { x: number; y: number; w: number; h: number }; view: { width: number; height: number } }>();
const emit = defineEmits<{ close: [] }>();
const ROOM_PX = 170;
const place = computed(() => {
  const a = props.anchor, v = props.view;
  const width = Math.min(Math.max(260, Math.min(a.w, 420)), v.width - 16);
  return {
    left: `${Math.max(8, Math.min(a.x, v.width - width - 8))}px`, width: `${width}px`,
    ...(a.y >= ROOM_PX ? { bottom: `${v.height - a.y + 6}px` } : { top: `${Math.max(8, Math.min(a.y + a.h + 6, v.height - ROOM_PX))}px` }),
  };
});
</script>

<template>
  <div class="chat-translate-note" :style="place" role="status" data-testid="chat-translate-note"
    @keydown.stop @keydown.esc.prevent="emit('close')">
    <p>{{ $t('chat.translation.accuracyBody') }} {{ $t('settings.info.chatTranslateNotice') }}</p>
    <button type="button" @click="emit('close')">{{ $t('chat.translation.accuracyOk') }}</button>
  </div>
</template>

<style scoped>
/* part of the game view, above its panels (Action Center 40, team setup 42, the chat itself 29 to 57) so Got it can always be
   reached; the Game Menu, Settings and every dialog stay above it */
.chat-translate-note { position: absolute; z-index: 59; box-sizing: border-box; display: flex; align-items: center; gap: 10px; padding: 8px 10px; border: 1px solid var(--ui-border); border-radius: 4px; background: var(--ui-surface-2); color: var(--ui-text); box-shadow: 0 6px 20px #000a; font: max(var(--ui-min-text-size, 12px), 0.75rem)/1.35 Arial, Helvetica, sans-serif; }
.chat-translate-note p { flex: 1; min-width: 0; max-height: 140px; margin: 0; overflow-y: auto; }
.chat-translate-note button { flex: none; padding: 4px 10px; border: 1px solid var(--ui-border); border-radius: 2px; background: var(--ui-surface); color: var(--ui-text); font: inherit; cursor: pointer; }
</style>
