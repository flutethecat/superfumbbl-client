// Owner 10-26 (g1075, Gondra87): "Jordell's special rule worked but triggered a 'failed roll' result despite using the
// modifier ... Guards should drop when rerollmodifierchoice fires."
//
// Upstream master e7f9858a1: a picked optional modifier makes the SAME die pass and the server sends NO new roll report.
// Its only trace is ReportSkillUse(playerId, skill, used: true, skillUse):
//  - StepMoveDodge.commitModifierSkills: addDodgeModifier, or passDodgeWithoutModifiers (Swift As The Breeze);
//  - StepPickUp / StepCatchScatterThrowIn / StepIntercept / StepRightStuff / StepJumpUp: addAgilityModifier;
//  - StepJump: addAgilityModifier, or passJumpWithoutModifiers (Swift As The Breeze, spent by leap());
// a modifier option is only offered when it makes the die succeed (DodgeModifierSelectionService.findOptions, the
// agility selection services). Swift As The Breeze on a RUSH keeps the old skillUse dialog and reports
// passRushWithoutModifiers (bb2025 StepGoForIt, unchanged). Pure: no store state.

/** The movement roll kinds a guard / fence / plan can wait on (store PlanResolution). */
export type RescuedMovementRoll = 'dodge' | 'gfi' | 'pickup';

const RESCUE_KINDS: Readonly<Record<string, readonly RescuedMovementRoll[]>> = {
  addDodgeModifier: ['dodge'],
  passDodgeWithoutModifiers: ['dodge'],
  addAgilityModifier: ['pickup'],
  passJumpWithoutModifiers: [],
  passRushWithoutModifiers: ['gfi'],
};

/** Sol r1 #2: bb2025 StepJump.commitFreeModifierSkill (251-262) reports addAgilityModifier for a FREE jump skill accepted
 *  on its own skillUse dialog (asked only under the stalling condition). That is no proof of success: the selection
 *  service only checks that all remaining modifiers TOGETHER could succeed (JumpModifierSelectionService.canSucceed,
 *  78-87) and the step re-evaluates and may offer a further choice (StepJump 433-480). The free skills are the ones
 *  usable every turn (isFreeSkill: SkillUsageType.REGULAR, 90-92): Leap, Very Long Legs, Pogo (skill/bb2025). A
 *  reRollModifierChoice option never holds one (findOptions filters `!isFreeSkill`, 39-46). */
const FREE_JUMP_SKILLS = new Set(['leap', 'verylonglegs', 'pogo', 'pogostick']);

/** A used modifier skill that makes the player's failed roll pass (see the header). */
export function isModifierRescueReport(report: Readonly<Record<string, unknown>>): boolean {
  if (String(report.reportId ?? '') !== 'skillUse' || report.used !== true
    || typeof report.playerId !== 'string' || report.playerId === ''
    || !Object.prototype.hasOwnProperty.call(RESCUE_KINDS, String(report.skillUse ?? ''))) return false;
  const skill = String(report.skill ?? '').replace(/[^a-z]/gi, '').toLowerCase();
  // Sol r2 #3: passJumpWithoutModifiers is also Bounding Leap's PRE-roll declaration (canIgnoreJumpModifiers; bb2025
  // StepJump 298-309, bb2020 StepJump 176-185) - only Swift As The Breeze (canChooseToIgnoreJumpModifierAfterRoll,
  // spent after the roll in leap(): bb2025 StepJump 398-405) proves the jump passed.
  if (String(report.skillUse) === 'passJumpWithoutModifiers') return skill === 'swiftasthebreeze';
  return !(String(report.skillUse) === 'addAgilityModifier' && FREE_JUMP_SKILLS.has(skill));
}

/** The movement roll kinds the rescue settles ([] for a rescue that is not a movement roll, and for any other report). */
export function modifierRescueKinds(report: Readonly<Record<string, unknown>>): readonly RescuedMovementRoll[] {
  return isModifierRescueReport(report) ? RESCUE_KINDS[String(report.skillUse)]! : [];
}

/** Owner 12-07 (JLeav, FUMBBL g1971429): a successful Steady Footing roll saves a player whose Dodge / Rush failed for
 *  good (bb2025 StepMoveDodge.failDodge 323-353 and StepGoForIt hand over to STEADY_FOOTING; StepSteadyFooting 222-239
 *  then goes on with NEXT_STEP to END_MOVING, which carries on with the rest of the move stack, StepEndMoving 259-264).
 *  The player stays standing in the square he failed into and his move goes on, exactly as after a successful reroll.
 *  The report names no roll kind: the caller passes the kind of the player's own failed roll. */
export function isSteadyFootingSave(report: Readonly<Record<string, unknown>>): boolean {
  return String(report.reportId ?? '') === 'steadyFootingRoll' && report.successful === true
    && typeof report.playerId === 'string' && report.playerId !== '';
}

/** A report that makes the player's earlier failed movement roll stop counting as a failure: a used modifier skill
 *  (same die passes) or a successful Steady Footing roll (the failure stands, the fall does not happen). */
export function isFailedRollRescueReport(report: Readonly<Record<string, unknown>>): boolean {
  return isModifierRescueReport(report) || isSteadyFootingSave(report);
}

/** The failed movement roll a successful Steady Footing roll by `playerId` saves: a Dodge or a Rush (the two movement
 *  roll kinds whose failure falls the player). A failed Pick Up never falls the player, so it is never saved. */
export function steadyFootingRescuedRoll(
  report: Readonly<Record<string, unknown>>,
  playerId: string,
  failed: RescuedMovementRoll | 'trapdoor' | null,
): RescuedMovementRoll | null {
  if (!isSteadyFootingSave(report) || String(report.playerId) !== playerId) return null;
  return failed === 'dodge' || failed === 'gfi' ? failed : null;
}

export type ModifierPassRoll = 'dodge' | 'jump' | 'agility';

/** Owner 10-26: the splash for "Swift As The Breeze or Consummate Professional used to pass something" - only these two
 *  skills, only the named skillUse values; Break Tackle and every other modifier skill get none. */
export function modifierPassSplashCue(report: Readonly<Record<string, unknown>>): { playerId: string; skill: string; roll: ModifierPassRoll } | null {
  if (!isModifierRescueReport(report)) return null;
  const skill = String(report.skill ?? '');
  const key = skill.replace(/[^a-z]/gi, '').toLowerCase();
  const use = String(report.skillUse);
  const roll: ModifierPassRoll | null = key === 'swiftasthebreeze'
    ? (use === 'passDodgeWithoutModifiers' ? 'dodge' : use === 'passJumpWithoutModifiers' ? 'jump' : null)
    : key === 'consummateprofessional'
      ? (use === 'addDodgeModifier' ? 'dodge' : use === 'addAgilityModifier' ? 'agility' : null)
      : null;
  return roll ? { playerId: String(report.playerId), skill, roll } : null;
}
