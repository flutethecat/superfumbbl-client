/**
 * The roll behind an open `injuryModificationChoice` (FFB 3.7.0), from the server's ReportInjury only.
 *
 * StepHandleDropPlayerContext reports the armour roll (skipInjuryParts INJURY) and, for an injury question, the injury
 * roll (ARMOUR_AND_CAS) in the step result that raises the dialog, so they arrive in the dialog's own frame. A part it
 * has already reported is NOT sent again: the question after a declined one brings no report, and an injury question
 * after an armour question brings only the injury part. So the last reported parts are kept per defender.
 * Every ReportInjury carries its whole context, also the armour roll it leaves to its twin. An injury part therefore
 * brings its OWN armour line (none for a crowd push) and nothing is inherited from an earlier knockdown of the same
 * player: an exchange that ends on held armour or Stunned sends no closing report. A new block or foul, the closing
 * casualty report and the turn's end drop the kept roll.
 */
import type { GameJson } from '@fumbbl40k/ffb-protocol';
import { armourBreakTarget } from './reportFormatter';
import { luminance } from './theme';
import { armourModifierRows, injuryModifierRows, skipParts, type InjuryReportModifier } from './upstreamLog/injuryParts';

type Report = Readonly<Record<string, unknown>>;
/** The reports that last showed this defender's armour roll and injury roll. `open` = nothing after them belongs to
 *  another exchange: no injury, block or foul report on somebody else. */
export interface InjuryRollSoFar { defenderId: string; armour: Report | null; injury: Report | null; open?: boolean }

const dicePair = (value: unknown): [number, number] | null =>
  Array.isArray(value) && value.length === 2 && value.every((die) => Number.isInteger(die) && die >= 1 && die <= 6)
    ? [value[0] as number, value[1] as number] : null;

/** Fold one frame's reports into the kept rolls. A turn's end drops them all. */
export function noteInjuryRolls(rolls: Map<string, InjuryRollSoFar>, reports: readonly Report[]): void {
  for (const report of reports) {
    if (report.reportId === 'turnEnd') { rolls.clear(); continue; }
    const defenderId = typeof report.defenderId === 'string' ? report.defenderId : '';
    if (!defenderId) continue;
    const starts = report.reportId === 'block' || report.reportId === 'foul';
    if (!starts && report.reportId !== 'injury') continue;
    const skip = skipParts(report.skipInjuryParts);
    if (!starts && skip.armour && skip.injury && skip.cas) continue; // shows nothing
    // the server works through one exchange at a time: any roll kept for somebody else is a finished one from here on
    for (const [id, roll] of rolls) if (id !== defenderId && roll.open) rolls.set(id, { ...roll, open: false });
    if (starts) { rolls.delete(defenderId); continue; }
    if (!skip.cas) { rolls.delete(defenderId); continue; } // the casualty part is the exchange's last report: no question follows
    const showsInjury = !skip.injury && report.armorBroken === true && !!dicePair(report.injuryRoll);
    if (!skip.armour || showsInjury) {
      rolls.set(defenderId, { defenderId, armour: dicePair(report.armorRoll) ? report : null, injury: showsInjury ? report : null, open: true });
    }
  }
}

/**
 * The skills upstream/Live can offer alone for an armour / injury roll (skillbehaviour/bb2025: every behaviour that
 * registers a ChainableInjuryModification), by the side that owns them (ChainableInjuryModification.ownerSide). No other
 * server step raises a skillUse dialog for one of them. Left out: Old Pro and Crushing Blow, whose own card already
 * shows the armour dice. 'Dwarfen Scourge' is the BB2020 spelling: there step/bb2020/StepHandleDropPlayerContext reports
 * the roll and asks for the one modification the same way, naming the acting player.
 */
const OFFERED_ALONE: ReadonlyMap<string, 'attacker' | 'defender'> = new Map([
  ...['A Sneaky Pair', 'Claws', 'Dirty Player', 'Dwarven Scourge', 'Dwarfen Scourge', 'Krump and Smash', 'Lethal Flight', 'Lone Fouler', 'Master Assassin',
    'Mighty Blow', 'Ram', 'Savage Mauling', 'Slayer', 'Toxin Connoisseur'].map((name) => [name.toLowerCase(), 'attacker'] as const),
  ['dwarfen grit', 'defender'],
]);

/**
 * The roll a `skillUse` dialog is about, or null. A question with ONE option of ONE skill is not an
 * injuryModificationChoice: StepHandleDropPlayerContext.showDialog sends DialogSkillUseParameter(owner, skill, 0), which
 * names no defender. The owner is a party of the exchange, though: DecisionGroupService asks the attacker (the defender
 * for a self-inflicted chainsaw or vomit injury, reported without an attacker) or, for Dwarfen Grit, the defender.
 * Exactly one kept roll must name the owner in that role and it must be the exchange reported last; else no roll.
 */
export function skillUseInjuryRoll(rolls: ReadonlyMap<string, InjuryRollSoFar>, dialog: Report | null | undefined): InjuryRollSoFar | null {
  if (dialog?.dialogId !== 'skillUse' || dialog.minimumRoll !== 0 || typeof dialog.playerId !== 'string' || !dialog.playerId) return null;
  const side = OFFERED_ALONE.get(String(dialog.skill ?? '').toLowerCase());
  if (!side) return null;
  const mine = [...rolls.values()].filter((roll) => {
    const attackerId = (roll.injury ?? roll.armour)?.attackerId;
    return (side === 'defender' ? roll.defenderId : attackerId || roll.defenderId) === dialog.playerId;
  });
  return mine.length === 1 && mine[0]!.open ? mine[0]! : null;
}

export interface InjuryRollLine {
  dice: [number, number];
  rolled: number;
  /** The modifiers the report lists, in its order; `value` 0 = a rule without a number (Claws, Thick Skull ...) or a size
   *  this client does not know; `counted` = the name already says how many (`2 Offensive Assists`). */
  modifiers: { name: string; value: number; counted?: true }[];
  /** Dice + modifiers; null when the size of any listed modifier is not known. */
  total: number | null;
}
export type InjuryRollOutcome = 'stunned' | 'knockedOut' | 'casualty' | 'reserves';
/** The PlayerState base the report states: 0x04 stunned, 0x05 KO, 0x06 to 0x08 casualty, 0x09 reserves (crowd push). */
function outcomeOf(injury: unknown): InjuryRollOutcome | null {
  const base = typeof injury === 'number' ? injury & 0xff : 0;
  return base === 0x04 ? 'stunned' : base === 0x05 ? 'knockedOut' : base >= 0x06 && base <= 0x08 ? 'casualty' : base === 0x09 ? 'reserves' : null;
}
export interface InjuryRollPanel {
  armour: (InjuryRollLine & { target: number | null; broken: boolean }) | null;
  injury: (InjuryRollLine & { outcome: InjuryRollOutcome | null }) | null;
}

function line(dice: [number, number], rows: readonly InjuryReportModifier<{ kind: string; foulAssist?: boolean }>[]): InjuryRollLine {
  const rolled = dice[0] + dice[1];
  return {
    dice, rolled,
    modifiers: rows.map(({ name, value, row }) => ({ name, value, ...(row?.foulAssist ? { counted: true as const } : {}) })),
    total: rows.every((modifier) => modifier.known) ? rows.reduce((sum, modifier) => sum + modifier.value, rolled) : null,
  };
}

/** The panel beside the card, or null: no report for the dialog's defender, or none that shows a roll. */
export function injuryRollPanel(
  roll: InjuryRollSoFar | null | undefined, offer: { defenderId: string | null; title: string }, game: GameJson | null,
): InjuryRollPanel | null {
  if (!roll || !offer.defenderId || roll.defenderId !== offer.defenderId) return null;
  const armourDice = dicePair(roll.armour?.armorRoll);
  const injuryDice = offer.title === 'Modify Armour' ? null : dicePair(roll.injury?.injuryRoll);
  const armour = roll.armour && armourDice ? {
    ...line(armourDice, armourModifierRows(roll.armour, game)),
    target: armourBreakTarget(game, roll.defenderId, roll.armour.armorModifiers), broken: roll.armour.armorBroken === true,
  } : null;
  let injury: InjuryRollPanel['injury'] = null;
  if (roll.injury && injuryDice) {
    injury = { ...line(injuryDice, injuryModifierRows(roll.injury, game)), outcome: outcomeOf(roll.injury.injury) };
  }
  return armour || injury ? { armour, injury } : null;
}

/** Median face luminance of the two neutral D6 sets: `black` = white face with dark pips (the log's), `brushed-metal` =
 *  dark face with light pips. */
const DIE_FACES = [['black', 0.89], ['brushed-metal', 0.044]] as const;
/** The D6 set whose face contrasts more with the panel's own background, whatever die style the coach picked.
 *  `background` = a computed CSS color; none that can be read counts as dark, like the default look. */
export function rollPanelDieFace(background: string): (typeof DIE_FACES)[number][0] {
  const srgb = background.startsWith('color(srgb');
  const [r, g, b, alpha = 1] = (background.match(/[\d.]+(?:e-?\d+)?/g) ?? []).map(Number);
  if (r === undefined || g === undefined || b === undefined || alpha === 0) return 'black';
  const on = luminance(`#${[r, g, b].map((c) => Math.round(Math.min(255, srgb ? c * 255 : c)).toString(16).padStart(2, '0')).join('')}`);
  const contrast = (face: number) => (Math.max(face, on) + 0.05) / (Math.min(face, on) + 0.05);
  return contrast(DIE_FACES[0][1]) >= contrast(DIE_FACES[1][1]) ? 'black' : 'brushed-metal';
}

export interface PanelRect { left: number; top: number; right: number; bottom: number }
const GAP = 8;
const overlaps = (a: PanelRect, b: PanelRect): boolean => a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;

/** Where the panel goes: above the card, else right, left or below it - the first spot inside `bounds` that leaves the
 *  injured player's square free, else the first inside `bounds`. Null when none fits: the panel stays hidden, it never
 *  shares a pixel with the card and its answers. */
export function injuryRollPanelSpot(card: PanelRect, size: { width: number; height: number }, bounds: PanelRect, square: PanelRect | null): { left: number; top: number } | null {
  const clampX = (x: number) => Math.max(bounds.left, Math.min(x, bounds.right - size.width));
  const clampY = (y: number) => Math.max(bounds.top, Math.min(y, bounds.bottom - size.height));
  const midX = clampX((card.left + card.right - size.width) / 2);
  const midY = clampY((card.top + card.bottom - size.height) / 2);
  const spots = [
    { left: midX, top: card.top - GAP - size.height },
    { left: card.right + GAP, top: midY },
    { left: card.left - GAP - size.width, top: midY },
    { left: midX, top: card.bottom + GAP },
  ];
  const box = (s: { left: number; top: number }): PanelRect => ({ ...s, right: s.left + size.width, bottom: s.top + size.height });
  const fitting = spots.filter((s) => {
    const b = box(s);
    return b.left >= bounds.left && b.top >= bounds.top && b.right <= bounds.right && b.bottom <= bounds.bottom;
  });
  return fitting.find((s) => !square || !overlaps(box(s), square)) ?? fitting[0] ?? null;
}
