import { currentPresentationSpeed } from '@fumbbl40k/ffb-pitch';

/** The cards, splashes and dice drawn in HTML fade on their own CSS clock. While a replay plays faster than normal, a
 *  finite CSS animation on the page runs at the same speed as the pitch, so a card that leaves sooner still plays its
 *  whole fade. Endless loops (a pulse, a spinner) keep their pace. Returns the uninstall. */
export function installReplayCssSpeed(): () => void {
  const onStart = (): void => {
    const speed = currentPresentationSpeed();
    if (speed === 1) return;
    // The whole page, not the one element that started: a staged card's later parts are still in their CSS delay.
    for (const animation of document.getAnimations?.() ?? []) {
      if (!('animationName' in animation) || animation.playbackRate !== 1) continue;
      if (animation.effect?.getComputedTiming().iterations === Infinity) continue;
      animation.playbackRate = speed;
    }
  };
  document.addEventListener('animationstart', onStart, true);
  return () => document.removeEventListener('animationstart', onStart, true);
}
