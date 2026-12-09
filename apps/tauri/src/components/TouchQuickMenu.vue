<script setup lang="ts">
// Touch mode quick menu (spec-touch-mode-2026-11-12 section 7; owner 11-14): the quick bar keeps its own buttons in
// touch mode and carries one more, the menu button (the view renders it as a quick-bar button so it wears the bar's
// skin). This is the list that button opens: the client functions that have a keyboard shortcut but no quick-bar
// button (flip pitch, enlarge log). It pops out above the menu button; the view places it and owns `open`.
// Every item runs the shortcut's own handler (the view passes them in).
import { computed } from 'vue';

export interface TouchQuickItem { id: string; label: string; active?: boolean }

const props = withDefaults(defineProps<{ items: TouchQuickItem[]; open: boolean; buttonPx?: number }>(), { buttonPx: 48 });
const emit = defineEmits<{ pick: [id: string]; close: [] }>();
function pick(id: string): void { emit('close'); emit('pick', id); }
const sizeStyle = computed(() => ({ '--tq-btn': `${Math.max(48, props.buttonPx)}px` }));
</script>

<template>
  <div class="touch-quick" :style="sizeStyle" data-testid="touch-quick-menu" @contextmenu.prevent>
    <div v-if="open" class="tq-panel" role="menu" data-testid="touch-quick-panel">
      <button v-for="item in items" :key="item.id" type="button" class="tq-item" role="menuitem" :data-quick-item="item.id"
        :data-active="item.active === undefined ? undefined : String(item.active)" @click="pick(item.id)">{{ item.label }}</button>
    </div>
  </div>
</template>

<style scoped>
/* The view sets left / right and bottom (above the menu button on the quick bar). */
.touch-quick { position: absolute; z-index: 60; /* above the pre-match phase panels (47) */ display: flex; flex-direction: column; }
.tq-item {
  min-width: var(--tq-btn); min-height: var(--tq-btn); padding: 0 14px;
  font: inherit; font-size: 15px; font-weight: 600; color: var(--sf-text, #f2f2f2);
  background: var(--sf-panel-bg, rgba(16, 20, 28, 0.92)); border: 1px solid var(--sf-panel-border, rgba(255, 255, 255, 0.22));
  border-radius: 10px; cursor: pointer; touch-action: manipulation; white-space: nowrap;
}
/* The view caps the root's height to the room it found; the list scrolls inside it when it is taller. */
.tq-panel { display: flex; flex-direction: column; gap: 6px; padding: 6px; border-radius: 12px; background: rgba(0, 0, 0, 0.35); max-height: inherit; box-sizing: border-box; overflow-y: auto; }
.tq-item { flex: none; }
.tq-item { text-align: left; }
.tq-item[data-active='true'] { border-color: var(--sf-accent, #2f8f4e); box-shadow: inset 0 0 0 2px var(--sf-accent, #2f8f4e); }
</style>
