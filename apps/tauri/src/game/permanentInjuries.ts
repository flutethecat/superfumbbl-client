/** Owner 11-28: "Can we add permanent injuries to this screen? Just the MV down/AV down icons, etc" - the post-game
 *  roster rows (the MVP nomination list and the Roster tab) show each player's permanent injuries as the stat-down
 *  icons. Server-derived: read from the player's `lastingInjuries` strings exactly as the server sends them
 *  ("Smashed Knee (-MA)", "Head Injury (-AV)", "Serious Injury (NI)"); a carried "Seriously Hurt (MNG)" is not
 *  permanent and is not shown. One entry per injury (two -AV = two icons), niggling first, then MA ST AG PA AV. */
import { ROSTER_INJURY_TEXT, ROSTER_INJURY_TITLE } from './rosterLevelArt';
import maUrl from '@fumbbl40k/ffb-pitch/assets/status/stat-down/mv.png';
import stUrl from '@fumbbl40k/ffb-pitch/assets/status/stat-down/st.png';
import agUrl from '@fumbbl40k/ffb-pitch/assets/status/stat-down/ag.png';
import paUrl from '@fumbbl40k/ffb-pitch/assets/status/stat-down/pa.png';
import avUrl from '@fumbbl40k/ffb-pitch/assets/status/stat-down/av.png';
import niUrl from '@fumbbl40k/ffb-pitch/assets/status/stat-down/ni.png';

export type PermanentInjuryKey = 'ni' | 'ma' | 'st' | 'ag' | 'pa' | 'av';
const ORDER: readonly PermanentInjuryKey[] = ['ni', 'ma', 'st', 'ag', 'pa', 'av'];
const ART: Record<PermanentInjuryKey, string> = { ni: niUrl, ma: maUrl, st: stUrl, ag: agUrl, pa: paUrl, av: avUrl };

/** The permanent injuries in a player's `lastingInjuries`, one key per injury, in display order. */
export function permanentInjuryKeys(lastingInjuries: readonly unknown[] | null | undefined): PermanentInjuryKey[] {
  const out: PermanentInjuryKey[] = [];
  for (const raw of lastingInjuries ?? []) {
    const text = String(raw);
    const stat = /\(-(MA|ST|AG|PA|AV)\)/.exec(text);
    if (stat) out.push(stat[1]!.toLowerCase() as PermanentInjuryKey);
    else if (/\(NI\)|niggl/i.test(text)) out.push('ni');
  }
  return out.sort((a, b) => ORDER.indexOf(a) - ORDER.indexOf(b));
}

export function permanentInjuryIconUrl(key: PermanentInjuryKey): string { return ART[key]; }
/** "-MA" / "NI": the markings-mode chip and the icon's alt text. */
export function permanentInjuryText(key: PermanentInjuryKey): string { return ROSTER_INJURY_TEXT[key]; }
/** "Lasting Injury (-MA)" / "Serious Injury (Niggling Injury)": the hover title. */
export function permanentInjuryTitle(key: PermanentInjuryKey): string { return ROSTER_INJURY_TITLE[key]; }
