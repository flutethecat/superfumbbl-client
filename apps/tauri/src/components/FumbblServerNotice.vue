<script setup lang="ts">
/** Stays at the FUMBBL play entry points while FUMBBL's game server runs a version this build may not play on
 *  (game/fumbblServerCheck.ts). The modal can be closed; this cannot. role="note", not "status": a status is an overlay
 *  to the FUMBBL.COM pane (fumbblHome OVERLAY_SELECTOR), and touching it would hide the site. */
import { fumbblUnapprovedVersion } from '../game/fumbblServerCheck';
import { lmRootClass } from '../game/lmTheme';
import { settings } from '../game/settings';
import { $t } from '../i18n';
</script>

<template>
  <p v-if="fumbblUnapprovedVersion" class="fumbbl-server-notice" :class="lmRootClass(settings.uiStyle)" role="note" data-testid="fumbbl-server-notice">{{ $t('play.fumbblServerNotice', { serverVersion: fumbblUnapprovedVersion }) }}</p>
</template>

<style scoped>
.fumbbl-server-notice {
  flex: none;
  margin: 0;
  padding: 8px 12px;
  color: var(--ui-text);
  font-size: max(var(--ui-min-text-size, 12px), 14px);
  line-height: 1.4;
  background: var(--ui-surface);
  border: 1px solid var(--ui-danger);
  border-left-width: 4px;
  border-radius: 4px;
}
</style>
