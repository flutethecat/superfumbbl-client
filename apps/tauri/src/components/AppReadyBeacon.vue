<script setup lang="ts">
// Owner 11-13, review r3 finding 2: the operational shell's readiness beacon for the app-patch boot handshake
// (appPatchBoot.ts). Rendered inside App.vue's main-shell branch only (after the launch splash / licence / setup gates),
// in every layout and while a game is open. It reports ready after its own mount plus one rendered frame; nothing about
// it depends on where any control sits on screen.
import { onBeforeUnmount, onMounted, ref } from 'vue';

const ready = ref(false);
let frame = 0;
onMounted(() => {
  frame = requestAnimationFrame(() => { ready.value = true; });
});
onBeforeUnmount(() => { if (frame) cancelAnimationFrame(frame); });
</script>

<template>
  <span class="app-ready-beacon" data-testid="app-ready-beacon" :data-ready="ready ? 'true' : 'false'" aria-hidden="true"></span>
</template>

<style scoped>
.app-ready-beacon {
  position: absolute;
  width: 0;
  height: 0;
  overflow: hidden;
  pointer-events: none;
}
</style>
