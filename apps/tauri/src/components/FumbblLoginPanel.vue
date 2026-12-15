<script setup lang="ts">
// Owner 2026-12-13: log in on fumbbl.com. Used by the login window and the first-launch setup. Owner 12-14: the
// only FUMBBL login. An installer that cannot do it is told to update.
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { beginFumbblLogin, cancelFumbblLogin, codeOf, fumbblLoginErrorText, logOutOfFumbbl, refreshFumbblLogin } from '../game/fumbblLogin';
import { fumbblLogin } from '../game/fumbblLoginState';
import { $t } from '../i18n';

/** The Modern login window: League Manager buttons (its root carries .sf-lm). */
/** startToken: the login window's own Sign In request (owner 12-14, Settings); each new number starts the browser sign-in
 *  once. Only App.vue's login window passes it, so no other panel can take it. */
const props = defineProps<{ modern?: boolean; startToken?: number }>();
/** The request was taken (started, or nothing to start): App.vue clears it, so a remount never takes it again. */
const emit = defineEmits<{ startTaken: [] }>();
const btn = computed(() => (props.modern ? 'fumbbl-login-btn sf-btn' : 'fumbbl-login-btn plain'));

const waitingUrl = ref('');
const busy = ref(false);
const error = ref('');
const login = computed(() => fumbblLogin.login);

/** Only ever the system browser. openExternal's window.open fallback would load fumbbl.com inside the app, and its HSTS
 *  entry breaks the game sockets (fumbbl_home.rs). */
async function openPage(): Promise<void> {
  try {
    const { openUrl } = await import('@tauri-apps/plugin-opener');
    await openUrl(waitingUrl.value);
  } catch {
    error.value = fumbblLoginErrorText('browser');
  }
}

async function logIn(): Promise<void> {
  if (busy.value) return;
  busy.value = true;
  error.value = '';
  try {
    const { url, done } = await beginFumbblLogin();
    if (gone) { cancelFumbblLogin(); return; }
    waitingUrl.value = url;
    void openPage();
    error.value = (await done) ?? '';
  } catch (e) {
    error.value = fumbblLoginErrorText(codeOf(e));
  } finally {
    waitingUrl.value = '';
    busy.value = false;
  }
}
async function logOut(): Promise<void> {
  if (busy.value) return;
  busy.value = true;
  error.value = (await logOutOfFumbbl()) ?? '';
  busy.value = false;
}

// The button just pressed goes away with each step (log in, waiting, logged in), and the keyboard
// would be left on nothing, outside the dialog.
const panel = ref<HTMLElement | null>(null);
watch([login, waitingUrl, busy], () => {
  if (!document.activeElement || document.activeElement === document.body) panel.value?.querySelector<HTMLElement>('.fumbbl-login-btn')?.focus();
}, { flush: 'post' });

let gone = false;
// Sign In in Settings: start at once, as if the button here had been pressed (only when nobody is logged in). Taken
// after this window's status check, so an installer that cannot log in shows its text instead.
let ready = false;
let taken = 0;
function takeStartRequest(): void {
  const token = props.startToken ?? 0;
  if (!ready || gone || !token || token === taken) return;
  taken = token;
  emit('startTaken');
  if (fumbblLogin.supported && !fumbblLogin.login && !busy.value) void logIn();
}
watch(() => props.startToken, takeStartRequest);
onMounted(async () => {
  await refreshFumbblLogin();
  ready = true;
  takeStartRequest();
});
onBeforeUnmount(() => { gone = true; cancelFumbblLogin(); });
</script>

<template>
  <p v-if="!fumbblLogin.supported" role="status" data-testid="fumbbl-login-update">{{ $t('login.website.update') }}</p>
  <div v-else ref="panel" class="fumbbl-login" data-testid="fumbbl-login">
    <template v-if="waitingUrl">
      <p role="status">{{ $t('login.website.finishInBrowser') }}</p>
      <div class="fumbbl-login-row">
        <button type="button" :class="btn" @click="error = ''; openPage()">{{ $t('login.website.openAgain') }}</button>
        <button type="button" :class="btn" data-testid="fumbbl-login-cancel" @click="cancelFumbblLogin">{{ $t('login.website.cancel') }}</button>
      </div>
    </template>
    <template v-else-if="login">
      <p class="fumbbl-login-who">{{ $t('login.website.loggedInAs', { coach: login.coachName }) }}</p>
      <p v-if="login.kept === 'session'" class="hint">{{ $t('login.website.session') }}</p>
      <button type="button" :class="btn" data-testid="fumbbl-logout" :aria-disabled="busy || undefined" @click="logOut">{{ $t('login.website.logOut') }}</button>
      <p class="hint">{{ $t('login.website.disconnect') }}</p>
    </template>
    <button v-else type="button" :class="[btn, modern ? 'primary big' : 'main']" data-testid="fumbbl-login-button" :aria-disabled="busy || undefined" @click="logIn">{{ $t('login.website.logIn') }}</button>
    <p v-if="error" class="fumbbl-login-error" role="alert">{{ error }}</p>
  </div>
</template>

<style scoped>
.fumbbl-login { display: grid; gap: 10px; justify-items: start; }
.fumbbl-login p { margin: 0; }
.fumbbl-login-row { display: flex; flex-wrap: wrap; gap: 8px; }
.fumbbl-login-btn.plain {
  padding: 0.5rem 1rem; border: 1px solid var(--ui-border, #444); border-radius: 6px; cursor: pointer;
  background: rgba(255, 255, 255, 0.06); color: var(--ui-text, #eee); font: inherit; font-weight: 600;
}
.fumbbl-login-btn.plain:hover { border-color: var(--ui-primary); filter: brightness(1.15); }
.fumbbl-login-btn[aria-disabled] { opacity: 0.6; cursor: default; } /* not :disabled, which would drop the keyboard focus */
.fumbbl-login-btn.primary { width: 100%; }
.fumbbl-login-btn.main { width: 100%; background: var(--ui-primary); border-color: var(--ui-primary); color: var(--ui-text-on-primary, #fff); }
.fumbbl-login-error { color: #ff8d8d; }
.sf-lm .fumbbl-login-error { color: var(--ui-danger); }
</style>
