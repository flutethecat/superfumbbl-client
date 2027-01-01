// ORDER 66 — Phase A.2: the ACTION-MENU content (surface ③ of the wiring model).
//
// `availableActions()` is the pure companion to `deriveClientState()`: given the server-synced model and the
// selected player, it returns the actions the coach MAY declare in the current client state — the port of
// upstream's per-state action list + its availability checks (SelectLogicModule et al.). The UI never decides
// what's legal; it renders this list and forwards the chosen declare. Pure + side-effect-free so the golden
// harness can assert the menu content per captured frame (same contract as clientStateMachine.ts).
//
// A.2 SCOPE: the SELECT_PLAYER starter set (Move / Stand Up / Secure the Ball / End) + MOVE's End Move. The 10
// façade "Special" labels and the other declares (Blitz/Foul/Pass/Hand-over/bomb/keg/gaze…) become real entries
// here in the BLOCK/BLITZ/micro-states phases — each is one row with its own availability check (Group A of
// order66-special-actions-review.md names every check verbatim).

import type { GameJson, PlayerJson } from '@fumbbl40k/ffb-protocol';
import { effectiveArmour, effectiveMovement, effectiveStat, normalizeSkillName, playerSkillNames } from '@fumbbl40k/ffb-protocol';
import { deriveClientState, type ClientStateContext } from './clientStateMachine';
import { starUseSkillElection } from './coachActionDispatch';
import { onTheBallPlayerStateIsAbleToMove } from '../onTheBallController';
import { blastinBeatOriginId, isBlastinSecondBeat } from '../blastinSecondBeat';
import {
  WIDE_RAIL_PRE_ACTION_RULES,
  wideRailPreActionModeForPlayerAction,
  type WideRailPreActionRuleId,
} from './wideRailPreAction';
import { t, data } from '../../i18n';
import { activeGameServerVersion, serverRestoresDwarfenWisdomActive } from '../serverVersionGate';
import { PASS_CLICK_THROWS_AT_ANY_PLAYER_SQUARE } from './passTargetingSwitch';

/** declare = clientActingPlayer{action}; endMove = clientActingPlayer{playerId:null}. */
export type CoachActionKind = 'declare' | 'endMove';

/** BB2025 block flavors — carried as a flag on clientBlock (usingStab/Chainsaw/Vomit/BreatheFire/Chomp). The
 *  DECLARE is always plain `block` (binding §5); the flavor rides sendBlock at the target click. */
export type BlockKind = 'stab' | 'chainsaw' | 'vomit' | 'breatheFire' | 'chomp';

export interface BlockAlternativeOffer {
  property: BlockAlternativeProperty;
  kind: Exclude<BlockKind, 'chomp'>;
  label: string;
}

export type BlockAlternativeProperty =
  | 'providesChainsawBlockAlternative'
  | 'providesStabBlockAlternative'
  | 'canPerformArmourRollInsteadOfBlockThatMightFail'
  | 'canPerformArmourRollInsteadOfBlockThatMightFailWithTurnover';

type GiveAndGoActor = { playerId?: string | null; playerAction?: string | null; hasPassed?: boolean } | null | undefined;
const GIVE_AND_GO_FROM = new Set(['handOver', 'handOverMove', 'pass', 'passMove']);
/** Owner 12-28 (g1977859): true on the frame the server grants Give and Go - the same thrower's hand-off / pass action
 *  turns into a plain Move with hasPassed still true (bb2025 StepHandOver canMoveAfterHandOff, StepEndPassing
 *  canMoveAfterQuickPass). Read off what the server sent; nothing is predicted. */
export function giveAndGoGranted(before: GiveAndGoActor, now: GiveAndGoActor): boolean {
  return !!now?.playerId && now.playerId === before?.playerId && now.playerAction === 'move' && now.hasPassed === true
    && GIVE_AND_GO_FROM.has(String(before?.playerAction ?? ''));
}

/** Owner 12-28 ("If Give and Go fires, have a confirm card"): the thrower is still in the Move Give and Go granted -
 *  a Give and Go carrier, action move with hasPassed, and the server still offers him squares. Every End gesture asks
 *  first while this holds (it stays true after he steps, until his squares run out). */
export function giveAndGoLive(game: GameJson | null | undefined, state: string): boolean {
  const a = game?.actingPlayer as GiveAndGoActor;
  return !!game && state === 'MOVE' && !!a?.playerId && a.playerAction === 'move' && a.hasPassed === true
    && hasSkill(game, a.playerId, 'Give and Go') && serverMoveSquares(game).length > 0;
}

export interface CoachAction {
  /** Wire playerAction for ordinary declares; synthetic control verbs (for example `jump`) are intercepted by
   *  both views before the generic clientActingPlayer sender. Empty string is reserved for end-move. */
  action: string;
  label: string;
  kind: CoachActionKind;
  /** false → render shaded/disabled with `reason` (the affordance is shown, not hidden — legibility). */
  enabled: boolean;
  reason?: string;
  /** A.3: for a Block declare, the flavor whose flag rides clientBlock (undefined = plain block). */
  blockKind?: BlockKind;
  /** S42: on a `foulMove` row of a Chainsaw carrier, the flag the terminal `clientFoul` carries (`usingChainsaw`);
   *  undefined on every other row (a fouler without Chainsaw has the one plain row and never sends the flag true). */
  usingChainsaw?: boolean;
  /** Owner ruling 08-17: skill name whose icon renders inline on this row (Jump Up on Move only, no text
   *  prefix). Generic slot, not a Move-row special case — populated only where a row earns it. */
  icon?: string;
  /** Star S4: for a `starUseSkill` row, the STAR_RULE_REGISTRY ruleId the generic store sender commits. */
  ruleId?: string;
  /** Audit round 2: the row's FFB ClientAction identity when it differs from what its wire `action` maps to - the
   *  return-to-walk rows send passMove / puntMove but ARE upstream's ClientAction.MOVE (keyboard letter, menu order). */
  ffbAction?: string;
}

// PlayerState low byte = base state (ffb-common PlayerState.java; drivePregame isProne: `& 0xff === 3`).
const BASE_STANDING = 1;
const BASE_MOVING = 2; // #93: PlayerState.canBeBlocked() = STANDING || MOVING (MOVING is a transient mid-move base).
const BASE_PRONE = 3;
// STUNNED = 4 (ffb-common PlayerState). A foul targets a DOWN enemy — upstream isProneOrStunned():236
// (`PRONE || STUNNED`). Both bases are the legal foul victims.
const BASE_STUNNED = 4;
const BASE_BLOCKED = 12;
// PlayerState flags (ffb-common PlayerState.java, mirrored in store.ts:1258/3522): ACTIVE = activatable,
// CONFUSED = failed-negatrait / hypnotic-gaze victim. `isActive()`/`isConfused()` in upstream LogicModule.
export const FLAG_ACTIVE = 0x100;
const FLAG_CONFUSED = 0x200;
const FLAG_ROOTED = 0x400;
const FLAG_HYPNOTIZED = 0x800; // ffb-common PlayerState _BIT_HYPNOTIZED — isDistracted() = confused || hypnotized
const FLAG_EYE_GOUGED = 0x20000; // ffb-common PlayerState _BIT_EYE_GOUGED
const FLAG_CHOMPED = 0x40000;

interface PlayerDataLike {
  playerId: string;
  playerCoordinate: unknown;
  playerState?: number;
}

function baseState(ps: number | undefined): number {
  return (ps ?? 0) & 0xff;
}

// A.3 BLOCK — block-kind skill → flavor + display label. Skill names are normalized (lowercased, alpha-only).
const BLOCK_KIND_BY_SKILL: Record<string, BlockKind> = {
  stab: 'stab', chainsaw: 'chainsaw', projectilevomit: 'vomit', breathefire: 'breatheFire',
};

// #207 OFFER DISCIPLINE. These are property-keyed grantor sets, not action/skill-name tests. Keep the four bare
// NamedProperties keys greppable: upstream bb2025/SelectLogicModule.java:267-289 gates each one independently by
// specialBlocksAvailable + canDeclareSkillAction. A bare-property grep at upstream/master finds the BB2025 grantors
// listed here (including a roster-granted Chainsaw such as Helmut Wulf, with no player-name special case).
const BLOCK_ALTERNATIVE_GRANTORS: Record<BlockAlternativeProperty, readonly string[]> = {
  providesStabBlockAlternative: ['Stab'],
  providesChainsawBlockAlternative: ['Chainsaw'],
  canPerformArmourRollInsteadOfBlockThatMightFail: ['Projectile Vomit', 'Putrid Regurgitation'],
  canPerformArmourRollInsteadOfBlockThatMightFailWithTurnover: ['Breathe Fire'],
};
// BB2025 `NamedProperties.canPinPlayers` has exactly one grantor: Monstrous Mouth
// (skill/bb2025/MonstrousMouth.java:14,18-21). Chomp is not a skill name and is deliberately separate from the
// four `BLOCK_ALTERNATIVE_GRANTORS` properties above.
const CHOMP_GRANTORS: readonly string[] = ['Monstrous Mouth'];
const BLOCK_ALTERNATIVE_KIND: Record<BlockAlternativeProperty, Exclude<BlockKind, 'chomp'>> = {
  providesStabBlockAlternative: 'stab',
  providesChainsawBlockAlternative: 'chainsaw',
  canPerformArmourRollInsteadOfBlockThatMightFail: 'vomit',
  canPerformArmourRollInsteadOfBlockThatMightFailWithTurnover: 'breatheFire',
};
export const BLOCK_KIND_LABEL: Record<BlockKind, string> = {
  stab: 'Stab', chainsaw: 'Chainsaw', vomit: 'Projectile Vomit', breatheFire: 'Breathe Fire', chomp: 'Chomp',
};

/** Display-only summary for the pre-send two-click attack confirmation. The server remains authoritative for
 * every roll and modifier; these values mirror the BB2025 block steps so selecting a flavor never invents a
 * second command path. */
export interface BlockAttackPreview {
  kind: BlockKind;
  title: string;
  emoji: string;
  activationTarget: number | null;
  armourTarget: number | null;
  detail: string;
}

const BLOCK_KIND_EMOJI: Record<BlockKind, string> = {
  stab: '🔪', chainsaw: '🪚', vomit: '🤮', breatheFire: '🔥', chomp: '👄',
};

export function blockAttackPreview(game: GameJson, defenderId: string, kind: BlockKind): BlockAttackPreview {
  const armourTarget = blockAlternativeArmourTarget(game, defenderId, kind);
  switch (kind) {
    case 'stab':
      return { kind, get title() { return t('hud.actions.text.stab'); }, emoji: BLOCK_KIND_EMOJI[kind], activationTarget: null, armourTarget, get detail() { return t('hud.actions.text.armourRoll'); } };
    case 'chainsaw':
      return {
        kind, get title() { return t('hud.actions.text.chainsaw'); }, emoji: BLOCK_KIND_EMOJI[kind], activationTarget: 2, armourTarget,
        detail: hasSkill(game, defenderId, 'Iron Hard Skin') ? t('hud.actions.text.kickbackOn1Iron') : t('hud.actions.text.kickbackOn13'),
      };
    case 'vomit':
      return { kind, get title() { return t('hud.actions.text.vomit'); }, emoji: BLOCK_KIND_EMOJI[kind], activationTarget: 2, armourTarget, get detail() { return t('hud.actions.text.on1TheAttacker'); } };
    case 'breatheFire': {
      const defender = findRosterPlayer(game, defenderId);
      const strongOpponent = defender ? effectiveStat(defender, 'ST') > 4 : false;
      return {
        kind, get title() { return t('hud.actions.text.breatheFire'); }, emoji: BLOCK_KIND_EMOJI[kind], activationTarget: strongOpponent ? 3 : 2, armourTarget,
        get detail() { return t('hud.actions.text.n1AttackerDownP0', { p0: strongOpponent ? 5 : 4 }); },
      };
    }
    case 'chomp':
      return { kind, get title() { return t('hud.actions.text.chomp'); }, emoji: BLOCK_KIND_EMOJI[kind], activationTarget: 3, armourTarget: null, get detail() { return t('hud.actions.text.pinsTheTargetOn'); } };
  }
}

/** Which side a player is on by TRUE roster identity: true = teamHome, false = teamAway, null = not found.
 *  EXPORTED for #173 (`order66Interaction.actionSurfaceLock`) — dialog OWNERSHIP is a true-roster question
 *  (which coach was asked), the same fact this already answers; re-deriving it there would be a second copy. */
export function playerSideIsHome(game: GameJson, playerId: string): boolean | null {
  const home = ((game.teamHome as { playerArray?: { playerId: string }[] })?.playerArray ?? []);
  if (home.some((p) => p.playerId === playerId)) return true;
  const away = ((game.teamAway as { playerArray?: { playerId: string }[] })?.playerArray ?? []);
  if (away.some((p) => p.playerId === playerId)) return false;
  return null;
}

/**
 * ALL of the player's skills — roster/learned (`skillArray`) UNIONED with every temporary grant
 * (`temporarySkillsMap`: prayers, cards, Wisdom). Upstream every availability check runs over
 * `Player.getSkillsIncludingTemporaryOnes()` (Player.java:328-330), never over the base list, so reading
 * `skillArray` alone silently dropped e.g. Stiletto's Stab — and Stab CHANGES the offered block alternatives
 * (docs/prayers-to-nuffle-current-client-audit-2026-08-17.md §58-71). Single funnel: `hasSkill`,
 * `blockKindsOf`, `hasUnusedGrantor` and the Right Stuff scan all read through here.
 */
function findSkillArray(game: GameJson, playerId: string): string[] {
  return playerSkillNames(findRosterPlayer(game, playerId));
}

function findRosterPlayer(game: GameJson, playerId: string): PlayerJson | undefined {
  const all = [
    ...((game.teamHome as { playerArray?: PlayerJson[] })?.playerArray ?? []),
    ...((game.teamAway as { playerArray?: PlayerJson[] })?.playerArray ?? []),
  ];
  return all.find((p) => p.playerId === playerId);
}

function chebyshev(a: [number, number], b: [number, number]): number {
  return Math.max(Math.abs(a[0] - b[0]), Math.abs(a[1] - b[1]));
}

/** Standing enemies (opposite true side) orthogonally/diagonally adjacent to `playerId` — the legal block
 *  targets (a rules gate, NOT a prediction: the server validates the clientBlock). Exported for the router. */
export function adjacentStandingEnemyIds(game: GameJson, playerId: string): string[] {
  const me = findPlayer(game, playerId);
  const myPos = normSquare(me?.playerCoordinate);
  const iAmHome = playerSideIsHome(game, playerId);
  if (!myPos || iAmHome === null) return [];
  const out: string[] = [];
  for (const p of (game.fieldModel?.playerDataArray ?? []) as PlayerDataLike[]) {
    if (p.playerId === playerId || baseState(p.playerState) !== BASE_STANDING) continue;
    const side = playerSideIsHome(game, p.playerId);
    if (side === null || side === iAmHome) continue; // same side or off-roster
    const pos = normSquare(p.playerCoordinate);
    if (pos && chebyshev(myPos, pos) === 1) out.push(p.playerId);
  }
  return out;
}

/** #58 §7.1 (Yularen ruled 07-22): adjacent OPPONENTS that `canBeBlocked` (STANDING||MOVING) — the upstream-EXACT
 *  count for the block-family OFFER predicates. Mirrors `UtilPlayer.findAdjacentBlockablePlayers` →
 *  `PlayerState.canBeBlocked()` (STANDING||MOVING, ffb-common :247-249). SHARED by #50 (plain Block offer) + #58
 *  (multipleBlock count>1) — discharges #50's DISCLOSED STANDING-only narrowing (fidelity corollary; a MOVING
 *  opponent never occurs on MY turn so it is behaviour-identical in practice, but faithful). Same true-roster-side
 *  opponent detection as adjacentStandingEnemyIds (spectator-safe, multiblock-58-wire-pin §5 — NOT the upstream
 *  getTeamAway() shortcut). */
export function adjacentBlockableEnemyIds(game: GameJson, playerId: string): string[] {
  const me = findPlayer(game, playerId);
  const myPos = normSquare(me?.playerCoordinate);
  const iAmHome = playerSideIsHome(game, playerId);
  if (!myPos || iAmHome === null) return [];
  const out: string[] = [];
  for (const p of (game.fieldModel?.playerDataArray ?? []) as PlayerDataLike[]) {
    if (p.playerId === playerId) continue;
    const b = baseState(p.playerState);
    if (b !== BASE_STANDING && b !== BASE_MOVING) continue; // canBeBlocked() = STANDING || MOVING
    const side = playerSideIsHome(game, p.playerId);
    if (side === null || side === iAmHome) continue; // same side or off-roster
    const pos = normSquare(p.playerCoordinate);
    if (pos && chebyshev(myPos, pos) === 1) out.push(p.playerId);
  }
  return out;
}

/** Owner 09-28 (S12): mirror of upstream `AnimalSavageryBehaviour.adjacentTargets(game, opponentTeam, ...)` -
 *  `findAdjacentBlockablePlayers` (= `adjacentBlockableEnemyIds`) PLUS the current `defenderId` when it is an
 *  opponent and adjacent (regardless of its state, exactly like the upstream `team.hasPlayer(defender)` limb).
 *  Gates the client's "Primal Savagery" offer; empty = the server never offers it. */
export function adjacentSavageryTargetIds(game: GameJson, playerId: string): string[] {
  const out = adjacentBlockableEnemyIds(game, playerId);
  const defenderId = String((game as { defenderId?: unknown }).defenderId ?? '');
  if (!defenderId || defenderId === playerId || out.includes(defenderId)) return out;
  const iAmHome = playerSideIsHome(game, playerId);
  const side = playerSideIsHome(game, defenderId);
  const myPos = normSquare(findPlayer(game, playerId)?.playerCoordinate);
  const defPos = normSquare(findPlayer(game, defenderId)?.playerCoordinate);
  if (iAmHome === null || side === null || side === iAmHome || !myPos || !defPos) return out;
  if (chebyshev(myPos, defPos) === 1) out.push(defenderId);
  return out;
}

/** #93 (owner): a player can be BLOCKED / BLITZ-targeted iff its base is STANDING or MOVING — never prone/stunned.
 *  EXACT mirror of `PlayerState.canBeBlocked()` (ffb-common: `STANDING || MOVING`), which is the upstream blitz-
 *  target gate: bb2025 `SelectBlitzTargetLogicModule.playerInteraction` → `BlockLogicExtension.isValidBlitzTarget`
 *  → `isBlockable` (`:202-215`) → `defenderState.canBeBlocked()`. The caller checks opponent + on-pitch. (Plain
 *  BLOCK already gates on the stricter STANDING-only `adjacentStandingEnemyIds`, so a prone Block was never offered
 *  — this closes the BLITZ-target leak where any enemy click was forwarded as the nominee regardless of state.) */
export function canBeBlocked(game: GameJson, playerId: string): boolean {
  const b = baseState(findPlayer(game, playerId)?.playerState);
  return b === BASE_STANDING || b === BASE_MOVING;
}

/** #181 W0/VV-3 (Vicious Vines offer, Meero SR-143): the client-side mirror of the server property `canBlockOverDistance`.
 *  Grantor SET, exactly the #179 `canLeap` / #50 `canStandUpForFree` pattern — the client models skills by NAME, so
 *  a property is mirrored by its grantor set, maintained in ONE greppable place.
 *  ⚠ JL-2 instrument (re-run when adding a skill or moving ruleset; grep the property BARE so cancellers show too):
 *      git grep -n "NamedProperties.canBlockOverDistance" upstream/master -- '*.java'
 *  At `upstream/master` that returns exactly ONE bb2025 registrant — `skill/bb2025/special/ViciousVines.java` (a
 *  `registerProperty`, no conflicting-property registrant) — hence the single entry below. The three-vocabulary rule
 *  applies: this is the ROSTER string; the wire token is `viciousVines`; the upstream class is `ViciousVines`. */
const CAN_BLOCK_OVER_DISTANCE_SKILLS = ['Vicious Vines'];

/** A player's used-skill list (per-half/game once-use tracking). Mirrors `findSkillArray`: `usedSkills` rides the
 *  SAME `team.playerArray[]` model as `skillArray`, populated by the `playerMarkSkillUsed` model change and carrying
 *  skill NAMES (upstream `ModelChangeDataType.SKILL` → `toEnumWithName`/SkillFactory ⇒ the display-name vocabulary,
 *  source-pinned — verified at [SOURCE] because our 773 game logs contain ZERO mark-used events to capture). */
function findUsedSkills(game: GameJson, playerId: string): string[] {
  const all = [
    ...((game.teamHome as { playerArray?: { playerId: string; usedSkills?: string[] }[] })?.playerArray ?? []),
    ...((game.teamAway as { playerArray?: { playerId: string; usedSkills?: string[] }[] })?.playerArray ?? []),
  ];
  return all.find((p) => p.playerId === playerId)?.usedSkills ?? [];
}

/** Mirror of `Player.hasUnusedSkillProperty(<property>)`: holds a grantor-set skill whose NAME is NOT in this
 *  player's `usedSkills`. The once-per-X star declares (canBlockOverDistance / canStabAndMoveAfterwards /
 *  canThrowKeg) all gate on this shape, so the check is generic over the grantor set — normalised name compare,
 *  same vocabulary as `hasSkill`; `usedSkills` carries skill NAMES (source-pinned via toEnumWithName/SkillFactory).
 *  ⚖ Fail-safe UNDER-offer (Meero VV-3): an unreadable used-state ⇒ unmatched ⇒ NOT offered, never a re-offer of a
 *  spent skill (the server rejects a second use anyway; withholding is the costless direction). */
function hasUnusedGrantor(game: GameJson, playerId: string, skills: readonly string[]): boolean {
  const norm = (s: string) => s.toLowerCase().replace(/[^a-z]/g, '');
  const used = new Set(findUsedSkills(game, playerId).map(norm));
  return skills.some((s) => hasSkill(game, playerId, s) && !used.has(norm(s)));
}

/** Star S1 (Yoink!): `Player.hasUnused(<skill>)` for ONE server-named skill — the same used-name compare as
 *  `hasUnusedGrantor`, but over a name the SERVER sent (the interception offer's `skill`), never a client-side
 *  grantor set. Upstream gates on exactly this: `InterceptionLogicModule.isInterceptor` (`pPlayer.hasUnused(
 *  interceptionSkill)`) and `DialogInterceptionHandler.dialogClosed` (filters interceptors by `hasUnused`);
 *  the server re-checks it (`bb2025/pass/StepIntercept.intercept:189`), so this is an offer-shaping mirror only. */
export function hasUnusedSkillNamed(game: GameJson, playerId: string, skill: string): boolean {
  return hasUnusedGrantor(game, playerId, [skill]);
}

/** Owner 09-28 (S12): the `usedSkills` half of `hasUnusedGrantor` alone (same normalised name compare), for a
 *  caller whose "has the skill" half is answered elsewhere (the server's explicit capability boolean). */
export function skillMarkedUsed(game: GameJson, playerId: string, skill: string): boolean {
  const norm = (s: string) => s.toLowerCase().replace(/[^a-z]/g, '');
  return findUsedSkills(game, playerId).some((s) => norm(s) === norm(skill));
}

/** #181 VV-3: opponents `canBeBlocked` at chebyshev EXACTLY 2 (adjacent EXCLUDED). Upstream
 *  `UtilPlayer.findBlockablePlayersTwoSquaresAway = findBlockablePlayers(…,2) MINUS the adjacent set` — the
 *  Vicious Vines target is a 2-away enemy, never an adjacent one (a normal Block covers adjacency). */
export function blockableEnemiesTwoAway(game: GameJson, playerId: string): string[] {
  const me = findPlayer(game, playerId);
  const myPos = normSquare(me?.playerCoordinate);
  const iAmHome = playerSideIsHome(game, playerId);
  if (!myPos || iAmHome === null) return [];
  const out: string[] = [];
  for (const p of (game.fieldModel?.playerDataArray ?? []) as PlayerDataLike[]) {
    if (p.playerId === playerId) continue;
    const b = baseState(p.playerState);
    if (b !== BASE_STANDING && b !== BASE_MOVING) continue; // canBeBlocked() = STANDING || MOVING
    const side = playerSideIsHome(game, p.playerId);
    if (side === null || side === iAmHome) continue;
    const pos = normSquare(p.playerCoordinate);
    if (pos && chebyshev(myPos, pos) === 2) out.push(p.playerId); // EXACTLY 2, adjacent-excluded
  }
  return out;
}

/** #183/BA-1 (Meero SR-173, Yularen-ruled P2 ⚖-legality tag): port of `GameMechanic.isBlockActionAllowed:90`
 *  = `TurnMode.BLITZ != turnMode`. In the Blitz! kickoff event (turnMode `'blitz'`) a coach MAY declare a Blitz but
 *  MAY NOT declare a standalone Block or any star block-variant. Upstream enforces this CLIENT-SIDE ONLY (zero server
 *  consumers, SR-171) and the server EXECUTES an unguarded block there (`StepInitSelecting:116-140` dispatches BLOCK
 *  with no turnMode check · `StepBlitzTurn:79-82` pushes the generic Select sequence · `StepEndBlocking:322` is
 *  proof-of-life, running only after a block executed) — a [[server-derived-law]] FIDELITY COROLLARY: reproduce it or
 *  a coach gets a FREE block that doesn't consume the Blitz. Consumed at the FOUR block-family OFFERS (mirroring
 *  upstream's four gate sites `LogicModule:289/548/650/724`): plain `block` (+ its flavour block-kind entries),
 *  `theFlashingBladeAvailable`, `viciousVinesAvailable`, `multipleBlock`. ⛔ NOT `blitzMove` (upstream PERMITS the
 *  Blitz action here — BA-1a) and ⛔ NOT the `'regular'|'blitz'` state fold (`clientStateMachine:125-126` is correct,
 *  a Blitz! turn IS a playable SELECT_PLAYER turn — BA-1b). One rule, four consumers (the `kegTargetIds` shape). */
function blockActionAllowed(game: GameJson): boolean {
  return String((game as { turnMode?: string }).turnMode ?? '') !== 'blitz';
}

/** BB2025 GameMechanic forbids these three declarations during the Charge mini-turn. */
function chargeRestrictedSpecialActionAllowed(game: GameJson): boolean {
  return String((game as { turnMode?: string }).turnMode ?? '') !== 'blitz';
}

/** #181 VV-3: the Vicious Vines OFFER — port of upstream `LogicModule.isViciousVinesAvailable:649-653`, condition-
 *  for-condition: acting player STANDING + a block-family turnMode + `hasUnusedSkillProperty(canBlockOverDistance)`
 *  + a 2-away blockable opponent exists. INERT until a caller consults it (the right-click Special submenu, Fives) —
 *  a pure offer predicate, no wire, no state. ✅ The `isBlockActionAllowed(turnMode)` limb is now ported — `blockActionAllowed(game)`
 *  (BA-1, #183): the Blitz!-kickoff turnMode forbids this standalone block-variant. */
export function viciousVinesAvailable(game: GameJson, playerId: string): boolean {
  if (!blockActionAllowed(game)) return false; // BA-1: no standalone block-variant in the Blitz! kickoff (turnMode 'blitz')
  const b = baseState(findPlayer(game, playerId)?.playerState);
  if (b !== BASE_STANDING) return false;
  if (!hasUnusedGrantor(game, playerId, CAN_BLOCK_OVER_DISTANCE_SKILLS)) return false;
  return blockableEnemiesTwoAway(game, playerId).length > 0;
}

/** #181 (B) grantor sets — the client-side mirrors of two more star properties, one bb2025 registrant each
 *  (JL-2 instrument: `git grep -n "NamedProperties.<prop>" upstream/master -- '*.java'`, bare so cancellers show).
 *  Three-vocabulary: these are the ROSTER strings (= the display names); the wire tokens are `theFlashingBlade` /
 *  `throwKey`; the upstream classes are `TheFlashingBlade` / `BeerBarrelBash`. */
const CAN_STAB_AND_MOVE_SKILLS = ['The Flashing Blade']; // canStabAndMoveAfterwards — skill/mixed/special/TheFlashingBlade.java:20
const CAN_THROW_KEG_SKILLS = ['Beer Barrel Bash!'];      // canThrowKeg — skill/mixed/special/BeerBarrelBash.java:18
const CAN_THROW_BOMB_TWICE_SKILLS = ['All You Can Eat']; // canUseThrowBombActionTwice — skill/mixed/special/AllYouCanEat.java:18 (sole BB2025 grantor; bare property grep finds no cancellers)
const CAN_VOMIT_AFTER_BLOCK_SKILLS = ['Putrid Regurgitation']; // canUseVomitAfterBlock — skill/bb2025/special/PutridRegurgitation.java:17 (ONCE_PER_HALF; JL-2 bare grep: registrants bb2020+bb2025 only, NO cancellers)
// Star S8 grantor sets (terminal trio). Roster strings = display names; wire tokens are the declare ids.
const KICK_EM_SKILLS = ["Kick 'em while they're down!"]; // canUseChainsawOnDownedOpponents — skill/mixed/special/KickEmWhileTheyReDown.java:14 (ONCE_PER_GAME)
const FURIOUS_OUTBURST_SKILLS = ['Furious Outburst'];    // canTeleportBeforeAndAfterAvRollAttack — skill/mixed/special/FuriousOutburst.java:15 (ONCE_PER_HALF)
const BLASTIN_SKILLS = ['"Blastin\' Solves Everything"']; // canBlastRemotePlayer — skill/bb2025/special/BlastinSolvesEverything.java:14 (ONCE_PER_HALF; quotes are roster bytes)
const CAN_MOVE_OPEN_TEAM_MATE_SKILLS = ['Raiding Party']; // mixed/special/RaidingParty.java:13,18 — sole canMoveOpenTeamMate grantor; bare-property sweep finds no canceller
const CAN_GRANT_SKILLS_TO_TEAM_MATES_SKILLS = ['Wisdom of the White Dwarf']; // bb2025/special/WisdomOfTheWhiteDwarf.java:19,24 — sole BB2025 grantor; bare-property sweep finds no canceller
const CAN_GET_BALL_ON_GROUND_SKILLS = ['Catch of the Day']; // ffb-common .../skill/mixed/special/CatchOfTheDay.java registers NamedProperties.canGetBallOnGround
const CAN_GAIN_FRENZY_FOR_BLITZ_SKILLS = ['Frenzied Rush']; // skill/bb2025/special/FrenziedRush.java registers NamedProperties.canGainFrenzyForBlitz
const CAN_GAIN_CLAWS_FOR_BLITZ_SKILLS = ['Slashing Nails']; // skill/bb2025/special/SlashingNails.java registers NamedProperties.canGainClawsForBlitz (ONCE_PER_HALF)
const CAN_GAZE_AUTOMATICALLY_SKILLS = ['Black Ink']; // skill/mixed/special/BlackInk.java registers NamedProperties.canGazeAutomatically, ONCE_PER_GAME — distinct from Zoat's canGazeAutomaticallyThreeSquaresAway grantor
const WISDOM_GRANTABLE_SKILLS = ['Break Tackle', 'Dauntless', 'Mighty Blow', 'Sure Feet'] as const; // Constant.java:24-36

/** #226: Wisdom's mid-activation offer, mirroring LogicModule.java:175-182 and bb2025
 * GameMechanic.java:229-246. ActingPlayer.hasActed() is the same observable union used by Raiding Party;
 * upstream also includes `forgone`, but that limb is not carried by this fork's wire model. The server remains
 * authoritative and revalidates the target and its missing grantable skills. */
// Owner 09-28 (Spec S5 fix, coordinator review): the state-only tail of `wisdomAvailable` — unused grantor +
// eligible-team-mate geometry — with NO dependency on being the acting player. `wisdomAvailable` below calls this
// after its own acting-only `hasActed` gate; the wide-rail "Not Available" loop in `playerDeclareSet` calls it
// DIRECTLY for a player who has not declared yet, so a fresh carrier with no eligible team-mate right now reads
// "Not Available" instead of the coarser "skill unused ⇒ withhold" guess.
function wisdomGeometryAvailable(game: GameJson, playerId: string): boolean {
  if (!hasUnusedGrantor(game, playerId, CAN_GRANT_SKILLS_TO_TEAM_MATES_SKILLS)) return false;
  const origin = normSquare(findPlayer(game, playerId)?.playerCoordinate);
  const side = playerSideIsHome(game, playerId);
  if (!origin || side === null) return false;
  // The base+temporary union is now the shared decoder's job (playerSkillNames), so this no longer has to
  // scrape the `ffb40k:` diagnostic property log — FIELD_MODEL_ADD_WISDOM writes a real temporarySkillsMap
  // entry under `Granted by Wisdom of the White Dwarf`, and REMOVE_SKILL_ENHANCEMENTS drops it again.
  const hasIncludingTemporary = (targetId: string, skill: string): boolean => {
    const wanted = normalizeSkillName(skill);
    return findSkillArray(game, targetId).some((name) => normalizeSkillName(name) === wanted);
  };
  return ((game.fieldModel?.playerDataArray ?? []) as PlayerDataLike[]).some((mate) => {
    if (mate.playerId === playerId || playerSideIsHome(game, mate.playerId) !== side) return false;
    const base = baseState(mate.playerState);
    if ((base !== BASE_STANDING && base !== BASE_PRONE) || !((mate.playerState ?? 0) & FLAG_ACTIVE)) return false;
    const square = normSquare(mate.playerCoordinate);
    return !!square && chebyshev(origin, square) <= 2
      && WISDOM_GRANTABLE_SKILLS.some((skill) => !hasIncludingTemporary(mate.playerId, skill));
  });
}

export function wisdomAvailable(game: GameJson, playerId: string): boolean {
  const acting = game.actingPlayer as {
    playerId?: string | null; hasMoved?: boolean; hasFouled?: boolean; hasBlocked?: boolean; hasPassed?: boolean;
    hasTriggeredEffect?: boolean; usedSkills?: string[];
  } | undefined;
  if (String(acting?.playerId ?? '') !== playerId) return false;
  if (acting?.hasMoved || acting?.hasFouled || acting?.hasBlocked || acting?.hasPassed
      || acting?.hasTriggeredEffect || (acting?.usedSkills?.length ?? 0) > 0) return false;
  return wisdomGeometryAvailable(game, playerId);
}

/** #221: exact client offer from LogicModule.isRaidingPartyAvailable:201-236. "Open" here means a STANDING
 * team-mate within five squares who is outside every opposing tacklezone and has an adjacent empty square which
 * itself neighbours an opponent. The acting player must not yet have acted; ActingPlayer.hasActed:464-466 is the
 * union below. The server revalidates and owns the final eligible-player/square sets. */
// Owner 09-28 (Spec S5 fix): the state-only tail of `raidingPartyAvailable` — unused grantor + eligible-team-mate
// geometry — with no acting-player dependency; see `wisdomGeometryAvailable` for why this exists.
function raidingPartyGeometryAvailable(game: GameJson, playerId: string): boolean {
  if (!hasUnusedGrantor(game, playerId, CAN_MOVE_OPEN_TEAM_MATE_SKILLS)) return false;
  const carrier = normSquare(findPlayer(game, playerId)?.playerCoordinate);
  const side = playerSideIsHome(game, playerId);
  if (!carrier || side === null) return false;
  const field = (game.fieldModel?.playerDataArray ?? []) as PlayerDataLike[];
  const occupied = new Set(field.map((p) => normSquare(p.playerCoordinate)).filter((c): c is [number, number] => !!c).map((c) => `${c[0]},${c[1]}`));
  const opponents = field.filter((p) => playerSideIsHome(game, p.playerId) === !side);
  const hasTacklezones = (ps: number | undefined): boolean => {
    const st = ps ?? 0;
    const b = baseState(st);
    return (b === BASE_STANDING || b === BASE_MOVING || b === BASE_BLOCKED) && !(st & FLAG_CONFUSED) && !(st & FLAG_HYPNOTIZED);
  };
  const neighbours = ([x, y]: [number, number]): [number, number][] => {
    const out: [number, number][] = [];
    for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) {
      if ((dx || dy) && x + dx >= 0 && x + dx < 26 && y + dy >= 0 && y + dy < 15) out.push([x + dx, y + dy]);
    }
    return out;
  };
  return field.some((mate) => {
    if (playerSideIsHome(game, mate.playerId) !== side || baseState(mate.playerState) !== BASE_STANDING) return false;
    const square = normSquare(mate.playerCoordinate);
    if (!square || chebyshev(square, carrier) > 5) return false;
    if (opponents.some((opp) => hasTacklezones(opp.playerState) && chebyshev(normSquare(opp.playerCoordinate) ?? [-99, -99], square) === 1)) return false;
    return neighbours(square).some((dest) => !occupied.has(`${dest[0]},${dest[1]}`)
      && opponents.some((opp) => chebyshev(normSquare(opp.playerCoordinate) ?? [-99, -99], dest) === 1));
  });
}

export function raidingPartyAvailable(game: GameJson, playerId: string): boolean {
  const acting = game.actingPlayer as {
    playerId?: string | null; hasMoved?: boolean; hasFouled?: boolean; hasBlocked?: boolean; hasPassed?: boolean;
    hasTriggeredEffect?: boolean; forgone?: boolean; usedSkills?: string[];
  } | undefined;
  if (String(acting?.playerId ?? '') !== playerId) return false;
  if (acting?.hasMoved || acting?.hasFouled || acting?.hasBlocked || acting?.hasPassed
      || acting?.hasTriggeredEffect || acting?.forgone || (acting?.usedSkills?.length ?? 0) > 0) return false;
  return raidingPartyGeometryAvailable(game, playerId);
}

/** Catch of the Day offer from LogicModule.java:162-172: an unused canGetBallOnGround grantor may act when a
 * MOVING loose ball is within three steps. StepCatchOfTheDay rechecks the same `isBallMoving()` predicate before
 * rolling, then settles a success on the acting player; the client must not substitute a settled-ball heuristic. */
// Owner 09-28 (Spec S5 fix): the state-only tail of `catchOfTheDayAvailable` — unused grantor + ball geometry —
// with no acting-player dependency; see `wisdomGeometryAvailable` for why this exists.
function catchOfTheDayGeometryAvailable(game: GameJson, playerId: string): boolean {
  const fm = game.fieldModel as { ballInPlay?: boolean; ballMoving?: boolean } | undefined;
  if (!hasUnusedGrantor(game, playerId, CAN_GET_BALL_ON_GROUND_SKILLS) || !(fm?.ballInPlay && fm.ballMoving)) return false;
  const player = normSquare(findPlayer(game, playerId)?.playerCoordinate);
  const ball = normSquare(game.fieldModel?.ballCoordinate);
  return !!player && !!ball && chebyshev(player, ball) <= 3;
}

export function catchOfTheDayAvailable(game: GameJson, playerId: string): boolean {
  const acting = game.actingPlayer as {
    playerId?: string | null; hasMoved?: boolean; hasFouled?: boolean; hasBlocked?: boolean; hasPassed?: boolean;
    hasTriggeredEffect?: boolean; forgone?: boolean; usedSkills?: string[];
  } | undefined;
  if (String(acting?.playerId ?? '') !== playerId) return false;
  if (acting?.hasMoved || acting?.hasFouled || acting?.hasBlocked || acting?.hasPassed
      || acting?.hasTriggeredEffect || acting?.forgone || (acting?.usedSkills?.length ?? 0) > 0) return false;
  return catchOfTheDayGeometryAvailable(game, playerId);
}

/** `SelectBlitzTargetLogicModule(bb2025):99 isFrenziedRushAvailable`: the acting player has an unused
 * canGainFrenzyForBlitz grantor. The server owns ONCE_PER_HALF usage and revalidates. */
export function frenziedRushAvailable(game: GameJson, playerId: string): boolean {
  const actingId = String((game.actingPlayer as { playerId?: string | null } | undefined)?.playerId ?? '');
  return actingId === playerId && hasUnusedGrantor(game, playerId, CAN_GAIN_FRENZY_FOR_BLITZ_SKILLS);
}

/** `SelectBlitzTargetLogicModule(bb2025):100 isSlashingNailsAvailable` (via base `LogicModule.isSlashingNailsAvailable`
 *  :685-687): same bare-grantor shape as Frenzied Rush, no `hasActed` gate. `skill/bb2025/special/SlashingNails.java`
 *  registers `NamedProperties.canGainClawsForBlitz`, ONCE_PER_HALF (server-owned + revalidated). */
export function slashingNailsAvailable(game: GameJson, playerId: string): boolean {
  const actingId = String((game.actingPlayer as { playerId?: string | null } | undefined)?.playerId ?? '');
  return actingId === playerId && hasUnusedGrantor(game, playerId, CAN_GAIN_CLAWS_FOR_BLITZ_SKILLS);
}

/** `LogicModule.isBlackInkAvailable(ActingPlayer)` (:185-187): `!hasActed() && !isStandingUp()` (ActingPlayer.hasActed
 *  = hasMoved||hasFouled||hasBlocked||hasPassed||hasTriggeredEffect||usedSkills-nonempty, the same union `wisdomAvailable`
 *  mirrors) `&& isBlackInkAvailable(Player)` (:189-199): unused `canGazeAutomatically` grantor AND an adjacent
 *  (Chebyshev-1) OPPONENT that is standing-or-prone and NOT distracted (`PlayerState.isDistracted()` = confused ||
 *  hypnotized, ffb-common PlayerState.java — mirrors `FLAG_CONFUSED`/`FLAG_HYPNOTIZED` above). `skill/mixed/special/
 *  BlackInk.java` registers the grantor, ONCE_PER_GAME. Distinct from Zoat's `canGazeAutomaticallyThreeSquaresAway`. */
// Owner 09-28 (Spec S5 fix): the state-only tail of `blackInkAvailable` — unused grantor + adjacent-opponent
// geometry — with no acting-player dependency; see `wisdomGeometryAvailable` for why this exists.
function blackInkGeometryAvailable(game: GameJson, playerId: string): boolean {
  if (!hasUnusedGrantor(game, playerId, CAN_GAZE_AUTOMATICALLY_SKILLS)) return false;
  const myPos = normSquare(findPlayer(game, playerId)?.playerCoordinate);
  const iAmHome = playerSideIsHome(game, playerId);
  if (!myPos || iAmHome === null) return false;
  for (const p of (game.fieldModel?.playerDataArray ?? []) as PlayerDataLike[]) {
    const side = playerSideIsHome(game, p.playerId);
    if (side === null || side === iAmHome) continue; // opponents only
    const b = baseState(p.playerState);
    if (b !== BASE_STANDING && b !== BASE_PRONE) continue;
    if ((p.playerState ?? 0) & (FLAG_CONFUSED | FLAG_HYPNOTIZED)) continue; // isDistracted()
    const pos = normSquare(p.playerCoordinate);
    if (pos && chebyshev(myPos, pos) === 1) return true;
  }
  return false;
}

export function blackInkAvailable(game: GameJson, playerId: string): boolean {
  const acting = game.actingPlayer as {
    playerId?: string | null; hasMoved?: boolean; hasFouled?: boolean; hasBlocked?: boolean; hasPassed?: boolean;
    hasTriggeredEffect?: boolean; standingUp?: boolean; usedSkills?: string[];
  } | undefined;
  if (String(acting?.playerId ?? '') !== playerId) return false;
  if (acting?.hasMoved || acting?.hasFouled || acting?.hasBlocked || acting?.hasPassed
      || acting?.hasTriggeredEffect || acting?.standingUp || (acting?.usedSkills?.length ?? 0) > 0) return false;
  return blackInkGeometryAvailable(game, playerId);
}

// ── Star S4: the gaze-trio use-skill elections (Look Into My Eyes / Baleful Hex / Auto Gaze Zoat) ─────
// Grantor sets (JL-2 bare-property grep at upstream/master finds exactly one registrant each, no cancellers):
const CAN_STEAL_BALL_SKILLS = ['Look Into My Eyes']; // canStealBallFromOpponent — skill/mixed/special/LookIntoMyEyes.java:19 (ONCE_PER_GAME)
const CAN_MAKE_OPPONENT_MISS_TURN_SKILLS = ['Baleful Hex']; // canMakeOpponentMissTurn — skill/mixed/special/BalefulHex.java:22 (ONCE_PER_GAME)
const CAN_GAZE_THREE_AWAY_SKILLS = ['"Excuse Me, Are You a Zoat?"']; // canGazeAutomaticallyThreeSquaresAway — skill/bb2025/special/ExcuseMeAreYouAZoat.java:26 (ONCE_PER_GAME); distinct from Black Ink's canGazeAutomatically

/** ActingPlayer.hasActed():464-466 — hasMoved||hasFouled||hasBlocked||hasPassed||hasTriggeredEffect||usedSkills||forgone. */
export function actingHasActed(game: GameJson, playerId: string): boolean {
  const acting = game.actingPlayer as {
    playerId?: string | null; hasMoved?: boolean; hasFouled?: boolean; hasBlocked?: boolean; hasPassed?: boolean;
    hasTriggeredEffect?: boolean; forgone?: boolean; usedSkills?: string[];
  } | undefined;
  if (String(acting?.playerId ?? '') !== playerId) return false;
  return !!(acting?.hasMoved || acting?.hasFouled || acting?.hasBlocked || acting?.hasPassed
      || acting?.hasTriggeredEffect || acting?.forgone || (acting?.usedSkills?.length ?? 0) > 0);
}

/** Owner 10-10: "When a player stands up from a move, the context menu reads 'End Activation' when really it's a
 *  'Cancel Activation'." Ending an activation in which the player has not acted is a cancel on the server: the
 *  activation is handed back (a player who had only stood up for the move goes back to the ground: bb2025
 *  StepInitSelecting clears standingUp; ActingPlayer.hasActed() is false until a step, block, foul, pass or skill
 *  use). The End row says so. Once the player has acted it is a real End Activation. */
export function endActivationRowLabel(game: GameJson | null | undefined, playerId: string | null | undefined, commandUnanswered = false): string {
  if (!game || !playerId || commandUnanswered) return t('hud.actions.text.endActivation');
  const acting = game.actingPlayer as { playerId?: string | null; currentMove?: number; standingUp?: boolean } | undefined;
  if (String(acting?.playerId ?? '') !== playerId) return t('hud.actions.text.endActivation');
  // Movement already spent without the stand-up flag is a step taken, whatever the hasMoved flag says (belt and braces:
  // the 3 MA of a pending stand-up are not a step).
  const stepped = (Number(acting?.currentMove) || 0) > 0 && acting?.standingUp !== true;
  return actingHasActed(game, playerId) || stepped ? t('hud.actions.text.endActivation') : t('hud.actions.text.cancelActivation');
}

/** PlayerState.hasTacklezones():230-233 — base STANDING|MOVING|BLOCKED, not confused, not hypnotized. */
function stateHasTacklezones(ps: number | undefined): boolean {
  const st = ps ?? 0;
  const b = baseState(st);
  return (b === BASE_STANDING || b === BASE_MOVING || b === BASE_BLOCKED) && !(st & FLAG_CONFUSED) && !(st & FLAG_HYPNOTIZED);
}

const DODGE_CANCELLING_SKILL = 'Tackle';
/** Owner 09-28 (S18, game 992): the server re-lists the Dodge SKILL on a failed-dodge re-roll dialog even when its own
 *  step withheld it (bb2025 `StepMoveDodge.uncanceledDodgeRerollSource` :564-576 returns null, then
 *  `ReRollService` re-derives the skill without the Tackle check). Mirror of that withholding: true when, at the square
 *  the player dodged FROM (`origin`, `fCoordinateFrom`), an OPPOSING player on the pitch has tackle zones
 *  (`UtilPlayer.findAdjacentPlayersWithTacklezones(game, otherTeam, from, false)` -> `PlayerState.hasTacklezones()`
 *  :230-233, via `stateHasTacklezones`) and carries a skill that cancels Dodge (`UtilCards.cancelsSkill` ->
 *  `Skill.canCancel` -> `CancelSkillProperty`; the only registration of `canRerollDodge` is `Tackle.java:25`).
 *  `hasSkill` reads base + temporary grants like `getSkillsIncludingTemporaryOnes()`. Side unknown = false (not withheld). */
export function dodgeSkillCancelledAt(game: GameJson, playerId: string, origin: [number, number]): boolean {
  const dodgerIsHome = playerSideIsHome(game, playerId);
  if (dodgerIsHome === null) return false;
  for (const p of (game.fieldModel?.playerDataArray ?? []) as PlayerDataLike[]) {
    if (playerSideIsHome(game, p.playerId) !== !dodgerIsHome || !stateHasTacklezones(p.playerState)) continue;
    const pos = normSquare(p.playerCoordinate);
    // FieldCoordinateBounds.FIELD: a dugout coordinate is never "adjacent".
    if (!pos || pos[0] < 0 || pos[0] > 25 || pos[1] < 0 || pos[1] > 14 || chebyshev(pos, origin) !== 1) continue;
    if (hasSkill(game, p.playerId, DODGE_CANCELLING_SKILL)) return true;
  }
  return false;
}

/** `LogicModule.isLookIntoMyEyesAvailable(ActingPlayer)`:239-243 — `!hasActed()` AND the PRE-activation state
 *  had tackle zones (`actingPlayer.getOldPlayerState().hasTacklezones()`; wire mirror `actingPlayer.playerStateOld`)
 *  — AND `(Player)`:245-251: unused `canStealBallFromOpponent` grantor + an ADJACENT blockable opponent
 *  (`findAdjacentBlockablePlayers` ⇒ base STANDING|MOVING, PlayerState.canBeBlocked():247-249) who HAS the ball
 *  (`UtilPlayer.hasBall`:513-519 = ball in play, NOT moving, on that opponent's square). The server owns
 *  ONCE_PER_GAME, the target pick (StepInitLookIntoMyEyes takes the FIRST adjacent carrier) and the roll. */
export function lookIntoMyEyesAvailable(game: GameJson, playerId: string): boolean {
  if (actingHasActed(game, playerId)) return false;
  const acting = game.actingPlayer as { playerId?: string | null; playerStateOld?: number | null } | undefined;
  const oldState = String(acting?.playerId ?? '') === playerId
    ? acting?.playerStateOld
    : findPlayer(game, playerId)?.playerState;
  if (oldState == null || !stateHasTacklezones(oldState)) return false;
  if (!hasUnusedGrantor(game, playerId, CAN_STEAL_BALL_SKILLS)) return false;
  const fm = game.fieldModel as { ballInPlay?: boolean; ballMoving?: boolean; ballCoordinate?: unknown } | undefined;
  if (!fm?.ballInPlay || fm.ballMoving) return false;
  const ball = normSquare(fm.ballCoordinate);
  const myPos = normSquare(findPlayer(game, playerId)?.playerCoordinate);
  const iAmHome = playerSideIsHome(game, playerId);
  if (!ball || !myPos || iAmHome === null) return false;
  for (const p of (game.fieldModel?.playerDataArray ?? []) as PlayerDataLike[]) {
    const side = playerSideIsHome(game, p.playerId);
    if (side === null || side === iAmHome) continue; // opponents only
    const b = baseState(p.playerState);
    if (b !== BASE_STANDING && b !== BASE_MOVING) continue; // canBeBlocked()
    const pos = normSquare(p.playerCoordinate);
    if (pos && chebyshev(myPos, pos) === 1 && pos[0] === ball[0] && pos[1] === ball[1]) return true;
  }
  return false;
}

/** `LogicModule.isBalefulHexAvailable(ActingPlayer)`:253-255 — `!hasActed()` — and `(Player)`:257-267: unused
 *  `canMakeOpponentMissTurn` grantor + ANY opponent within `distanceInSteps <= 5` (Chebyshev; NO stance/TZ
 *  filter — a prone or stunned opponent still qualifies). Target choice, roll and the missed-turn enhancement
 *  are server-owned (StepBalefulHex; >1 eligible ⇒ `playerChoiceMode:balefulHex`, declinable). */
export function balefulHexAvailable(game: GameJson, playerId: string): boolean {
  if (actingHasActed(game, playerId)) return false;
  if (!hasUnusedGrantor(game, playerId, CAN_MAKE_OPPONENT_MISS_TURN_SKILLS)) return false;
  const myPos = normSquare(findPlayer(game, playerId)?.playerCoordinate);
  const iAmHome = playerSideIsHome(game, playerId);
  if (!myPos || iAmHome === null) return false;
  return ((game.fieldModel?.playerDataArray ?? []) as PlayerDataLike[]).some((p) => {
    if (playerSideIsHome(game, p.playerId) !== (!iAmHome as boolean)) return false; // strict: null side never matches
    const pos = normSquare(p.playerCoordinate);
    return !!pos && chebyshev(myPos, pos) <= 5;
  });
}

/** `LogicModule.isZoatGazeAvailable(ActingPlayer)`:693-695 — `!hasActed() && !isStandingUp()` — and
 *  `(Player)`:697-706: unused `canGazeAutomaticallyThreeSquaresAway` grantor + an opponent WITH tackle zones
 *  (`findPlayersWithTackleZones` ⇒ hasTacklezones():230-233) within 3 squares who is not already distracted
 *  (`!isDistracted()`; hasTacklezones already excludes confused/hypnotized — both limbs kept, byte-faithful).
 *  The bounded pick + the distracted flag are server-owned (StepAutoGazeZoat ⇒ `playerChoiceMode:autoGazeZoat`). */
export function autoGazeZoatAvailable(game: GameJson, playerId: string): boolean {
  if (actingHasActed(game, playerId)) return false;
  const acting = game.actingPlayer as { playerId?: string | null; standingUp?: boolean } | undefined;
  if (String(acting?.playerId ?? '') === playerId && acting?.standingUp) return false;
  if (String(acting?.playerId ?? '') !== playerId
      && baseState(findPlayer(game, playerId)?.playerState) !== BASE_STANDING) return false;
  if (!hasUnusedGrantor(game, playerId, CAN_GAZE_THREE_AWAY_SKILLS)) return false;
  const myPos = normSquare(findPlayer(game, playerId)?.playerCoordinate);
  const iAmHome = playerSideIsHome(game, playerId);
  if (!myPos || iAmHome === null) return false;
  return ((game.fieldModel?.playerDataArray ?? []) as PlayerDataLike[]).some((p) => {
    if (playerSideIsHome(game, p.playerId) !== (!iAmHome as boolean)) return false; // strict: null side never matches
    if (!stateHasTacklezones(p.playerState) || ((p.playerState ?? 0) & (FLAG_CONFUSED | FLAG_HYPNOTIZED))) return false;
    const pos = normSquare(p.playerCoordinate);
    return !!pos && chebyshev(myPos, pos) <= 3;
  });
}

/** Spec S13 (game 992): upstream `bb2025/step/StepSelectBlitzTarget` has no `canGazeAutomaticallyThreeSquaresAway`
 *  branch in its CLIENT_USE_SKILL handler, so a Zoat use sent while the server waits for the Blitz target is silently
 *  swallowed (upstream server defect; the fork server stays upstream-identical). Hold the send until the target is
 *  acked. `StepInitSelecting` accepts the same command after it (turn mode back to regular, action still blitzMove). */
export function zoatBlitzTargetStageHeld(game: GameJson): boolean {
  return game.turnMode === 'selectBlitzTarget';
}
/** The blitz target has been acked, from received state only: action exactly `blitzMove`, the server out of the
 *  target stage, and a SELECTED target on the field model (real cmd 90 sets it). Cmd 27 (action set) alone, before
 *  cmd 28 enters the stage, has no target and is NOT acked. */
export function zoatBlitzTargetAcked(game: GameJson): boolean {
  if (zoatBlitzTargetStageHeld(game)) return false;
  if ((game.actingPlayer as { playerAction?: string | null } | undefined)?.playerAction !== 'blitzMove') return false;
  const target = (game.fieldModel as { targetSelectionState?: { playerId?: string | null; targetSelectionStatus?: string } | null })
    .targetSelectionState;
  return target?.targetSelectionStatus === 'SELECTED' && !!target.playerId;
}
/** Consumers' gate: the target is acked AND the acting player can still use the Zoat (not acted, unspent, an
 *  opponent in range). Once the blitzer has moved this is false again. */
export function zoatBlitzGazeSendable(game: GameJson): boolean {
  const actingId = String((game.actingPlayer as { playerId?: string | null } | undefined)?.playerId ?? '');
  return !!actingId && zoatBlitzTargetAcked(game) && autoGazeZoatAvailable(game, actingId);
}

// ── Star S7: Treacherous (Hakflem Skuttlespike) + Shot to Nothing (Gloriel Summerbloom) ───────────────
// Grantor sets (bare-property grep at upstream/master, one registrant each, no cancellers):
const CAN_STAB_TEAM_MATE_SKILLS = ['Treacherous']; // canStabTeamMateForBall — skill/mixed/special/Treacherous.java:22 (ONCE_PER_GAME)
export const SHOT_TO_NOTHING_SKILL = 'Shot to Nothing'; // canGainHailMary — skill/mixed/special/ShotToNothing.java:26 (ONCE_PER_GAME)

/** `LogicModule.isTreacherousAvailable(Player)`:154-160 — unused `canStabTeamMateForBall` grantor + an
 *  ADJACENT SAME-TEAM blockable player (`findAdjacentBlockablePlayers` over the ACTING team ⇒
 *  `canBeBlocked()` = base STANDING|MOVING) who HAS the ball (`UtilPlayer.hasBall`:513-519 — in play, NOT
 *  moving, on that team-mate's square). The stab, ball transfer, injury and once-per-game bookkeeping are
 *  server-owned (bb2025 StepTreacherous). */
export function treacherousAvailable(game: GameJson, playerId: string): boolean {
  if (!hasUnusedGrantor(game, playerId, CAN_STAB_TEAM_MATE_SKILLS)) return false;
  const fm = game.fieldModel as { ballInPlay?: boolean; ballMoving?: boolean; ballCoordinate?: unknown } | undefined;
  if (!fm?.ballInPlay || fm.ballMoving) return false;
  const ball = normSquare(fm.ballCoordinate);
  const myPos = normSquare(findPlayer(game, playerId)?.playerCoordinate);
  const iAmHome = playerSideIsHome(game, playerId);
  if (!ball || !myPos || iAmHome === null) return false;
  for (const p of (game.fieldModel?.playerDataArray ?? []) as PlayerDataLike[]) {
    if (p.playerId === playerId) continue;
    if (playerSideIsHome(game, p.playerId) !== iAmHome) continue; // team-mates only (null side never matches)
    const b = baseState(p.playerState);
    if (b !== BASE_STANDING && b !== BASE_MOVING) continue; // canBeBlocked()
    const pos = normSquare(p.playerCoordinate);
    if (pos && chebyshev(myPos, pos) === 1 && pos[0] === ball[0] && pos[1] === ball[1]) return true;
  }
  return false;
}

/** `(ActingPlayer)`:150-152 — `!hasActed()` + the player-level check; gates the mid-rail election. */
export function treacherousActingAvailable(game: GameJson, playerId: string): boolean {
  return !actingHasActed(game, playerId) && treacherousAvailable(game, playerId);
}

/** Star S3 (I'll Carry You). Grantor of canCarryPartner — skill/bb2025/special/IllCarryYou.java:70 (ONCE_PER_HALF).
 *  Rides with a roster skill VALUE: "Carrier" on Grak, "Carried" on Crumbleberry (IllCarryYou.VARIANT_* compare
 *  equalsIgnoreCase). While carrying, the CARRIER gains the skill as an active ENHANCEMENT (Break Tackle + Dodge). */
export const ILL_CARRY_YOU_SKILL = "I'll Carry You";

/** Player.getSkillValueExcludingTemporaryOnes mirror (RosterPlayer.java:212): the player's own skillValuesMap
 *  entry, else the roster POSITION's parallel skillArray/skillValues pair (where star variants actually live). */
function skillValueExcludingTemporary(game: GameJson, playerId: string, skillName: string): string {
  const p = findRosterPlayer(game, playerId);
  if (!p) return '';
  const own = (p.skillValuesMap as Record<string, unknown> | undefined)?.[skillName];
  if (own != null) return String(own);
  for (const team of [game.teamHome, game.teamAway]) {
    const positions = ((team as { roster?: { positionArray?: unknown[] } }).roster?.positionArray ?? []) as {
      positionId?: string; skillArray?: string[]; skillValues?: (string | null)[];
    }[];
    const pos = positions.find((entry) => entry.positionId === p.positionId);
    if (pos) {
      const i = (pos.skillArray ?? []).indexOf(skillName);
      return i >= 0 ? String(pos.skillValues?.[i] ?? '') : '';
    }
  }
  return '';
}

/** Player.hasActiveEnhancement(canCarryPartner) mirror: getEnhancementSources() = the union of the three
 *  temporary-map key sets (RosterPlayer.java:792-799); the carry enhancement's source is the skill NAME. */
export function hasActiveCarryEnhancement(game: GameJson, playerId: string): boolean {
  const p = findRosterPlayer(game, playerId);
  if (!p) return false;
  return ILL_CARRY_YOU_SKILL in (p.temporaryModifiersMap ?? {})
    || ILL_CARRY_YOU_SKILL in (p.temporarySkillsMap ?? {})
    || ILL_CARRY_YOU_SKILL in (p.temporaryPropertiesMap ?? {});
}

const INCORPOREAL_SKILL = 'Incorporeal';

/** `ffb-common/.../Player.java` `hasActiveEnhancement` + `RosterPlayer.java` `getEnhancementSources`:
 *  the source is present in any received temporary map. No click-local state participates. */
export function incorporealIsActive(game: GameJson, playerId: string): boolean {
  const p = findRosterPlayer(game, playerId);
  return !!p && (INCORPOREAL_SKILL in (p.temporaryModifiersMap ?? {})
    || INCORPOREAL_SKILL in (p.temporarySkillsMap ?? {})
    || INCORPOREAL_SKILL in (p.temporaryPropertiesMap ?? {}));
}

/** `ffb-client-logic/.../LogicModule.java` `isIncorporealAvailable`: currentMove 0 or
 *  `ffb-common/.../ActingPlayer.java` `hasOnlyStandingUpMove`, then unused canAvoidDodging or active. */
export function incorporealAvailable(game: GameJson, playerId: string): boolean {
  const acting = game.actingPlayer as {
    playerId?: string | null; currentMove?: number; standingUp?: boolean;
  } | undefined;
  if (String(acting?.playerId ?? '') !== playerId) return false;
  if (typeof acting?.currentMove !== 'number' || !Number.isFinite(acting.currentMove)) return false;
  const currentMove = acting.currentMove;
  const atToggleBoundary = currentMove === 0 || (acting?.standingUp === true && currentMove === 3);
  return atToggleBoundary
    && (hasUnusedGrantor(game, playerId, [INCORPOREAL_SKILL]) || incorporealIsActive(game, playerId));
}

/** UtilPlayer.findPickUpPartners (:717-728) ∩ ActingPlayer.isInitialAdjacentPartner (:514): unused CARRIER-variant
 *  skill on the acting player; candidates = currently-adjacent same-side CARRIED-variant holders who were also
 *  adjacent at declaration (the server-synced initialAdjacentPartnerIds). Offer-shaping only; the server re-derives
 *  the candidate set for the playerChoice dialog. */
export function illCarryYouCandidates(game: GameJson, playerId: string): string[] {
  if (!hasUnusedGrantor(game, playerId, [ILL_CARRY_YOU_SKILL])) return [];
  if (skillValueExcludingTemporary(game, playerId, ILL_CARRY_YOU_SKILL).toLowerCase() !== 'carrier') return [];
  const origin = normSquare(findPlayer(game, playerId)?.playerCoordinate);
  const side = playerSideIsHome(game, playerId);
  if (!origin || side === null) return [];
  const initial = new Set(((game.actingPlayer as { initialAdjacentPartnerIds?: string[] } | undefined)
    ?.initialAdjacentPartnerIds ?? []));
  return ((game.fieldModel?.playerDataArray ?? []) as PlayerDataLike[])
    .filter((mate) => {
      if (mate.playerId === playerId || !initial.has(mate.playerId)) return false;
      if (playerSideIsHome(game, mate.playerId) !== side) return false;
      const square = normSquare(mate.playerCoordinate);
      if (!square || chebyshev(origin, square) !== 1) return false;
      return skillValueExcludingTemporary(game, mate.playerId, ILL_CARRY_YOU_SKILL).toLowerCase() === 'carried';
    })
    .map((mate) => mate.playerId);
}

/** LogicModule.isIllCarryYouAvailable (:754-762): not already carrying, and a pick-up candidate exists. */
export function illCarryYouAvailable(game: GameJson, playerId: string): boolean {
  const actingId = String((game.actingPlayer as { playerId?: string | null } | undefined)?.playerId ?? '');
  if (actingId !== playerId || hasActiveCarryEnhancement(game, playerId)) return false;
  return illCarryYouCandidates(game, playerId).length > 0;
}

/** The paired skill exists on both stars, but only Grak's CARRIER-valued copy owns the activation rail. */
function illCarryYouIsCarrier(game: GameJson, playerId: string): boolean {
  return skillValueExcludingTemporary(game, playerId, ILL_CARRY_YOU_SKILL).toLowerCase() === 'carrier';
}

/** Owner 09-28 (Spec S5 fix; Sol re-review 09-28 — added the missing unused-grantor gate): the server has not
 *  sent `initialAdjacentPartnerIds` before the declare — that field is only filled with the partners adjacent AT
 *  the declare. For a non-acting carrier, use CURRENT adjacency instead (the same shape as `illCarryYouCandidates`
 *  minus the post-declare `initial` filter): the skill must still be UNUSED (a spent once-per-half Carrier is
 *  unavailable regardless of who's standing next to them — the same limb `illCarryYouCandidates` itself checks
 *  first) AND a same-side, on-pitch, adjacent CARRIED-variant holder must exist ⇒ the row would arm once
 *  declared, so withhold "Not Available"; either missing ⇒ show it. Once acting, `illCarryYouAvailable` (which
 *  DOES require `initialAdjacentPartnerIds`) remains the source of truth — this helper is for the pre-declare
 *  context-menu question only. */
function illCarryYouAdjacentPartnerExists(game: GameJson, playerId: string): boolean {
  if (!hasUnusedGrantor(game, playerId, [ILL_CARRY_YOU_SKILL])) return false;
  const origin = normSquare(findPlayer(game, playerId)?.playerCoordinate);
  const side = playerSideIsHome(game, playerId);
  if (!origin || side === null) return false;
  return ((game.fieldModel?.playerDataArray ?? []) as PlayerDataLike[]).some((mate) => {
    if (mate.playerId === playerId || playerSideIsHome(game, mate.playerId) !== side) return false;
    const square = normSquare(mate.playerCoordinate);
    if (!square || chebyshev(origin, square) !== 1) return false;
    return skillValueExcludingTemporary(game, mate.playerId, ILL_CARRY_YOU_SKILL).toLowerCase() === 'carried';
  });
}

export type FreshStarActivationRuleId =
  | 'lookIntoMyEyes' | 'balefulHex' | 'excuseMeAreYouAZoat' | 'raidingParty' | 'blackInk';

/** Revalidate activation-entry/interleaved STAR elections from received state. */
export function freshStarActivationAvailable(
  game: GameJson,
  playerId: string,
  ruleId: FreshStarActivationRuleId,
): boolean {
  const player = findPlayer(game, playerId);
  const base = baseState(player?.playerState);
  const isActing = String((game.actingPlayer as { playerId?: string | null } | undefined)?.playerId ?? '') === playerId;
  const legalBase = base === BASE_STANDING || base === BASE_PRONE
    || (isActing && (base === BASE_MOVING || base === BASE_BLOCKED));
  if (!player || !((player.playerState ?? 0) & FLAG_ACTIVE) || !legalBase) return false;
  switch (ruleId) {
    case 'lookIntoMyEyes': return lookIntoMyEyesAvailable(game, playerId);
    case 'balefulHex': return balefulHexAvailable(game, playerId);
    case 'excuseMeAreYouAZoat': return autoGazeZoatAvailable(game, playerId);
    case 'raidingParty': return raidingPartyAvailable(game, playerId);
    case 'blackInk': return blackInkAvailable(game, playerId);
  }
}

/** LogicModule.canPlaceCarriedPlayer (:769-772): carrying and not yet acted (ActingPlayer.hasActed:464-466 —
 *  the raidingParty union INCLUDING forgone). Backs the MOVE-rail "Place Carried Player And End Action" item
 *  (AbstractClientStateMove.java:173-174; MoveLogicPlugin(bb2025) sends useSkill used=false). */
export function canPlaceCarriedPlayerNow(game: GameJson, playerId: string): boolean {
  const acting = game.actingPlayer as {
    playerId?: string | null; hasMoved?: boolean; hasFouled?: boolean; hasBlocked?: boolean; hasPassed?: boolean;
    hasTriggeredEffect?: boolean; forgone?: boolean; usedSkills?: string[];
  } | undefined;
  if (String(acting?.playerId ?? '') !== playerId) return false;
  if (acting?.hasMoved || acting?.hasFouled || acting?.hasBlocked || acting?.hasPassed
      || acting?.hasTriggeredEffect || acting?.forgone || (acting?.usedSkills?.length ?? 0) > 0) return false;
  return hasActiveCarryEnhancement(game, playerId);
}

export interface WideRailActivationOption {
  readonly ruleId: WideRailPreActionRuleId;
  readonly label: string;
}

/** Server-state-driven instruction for Furious Outburst's two square-selection beats. */
export function furiousOutburstCoordinatePrompt(game: GameJson): string | null {
  if (String(game.actingPlayer?.playerAction ?? '') !== 'furiousOutburst'
      || serverMoveSquares(game).length === 0) return null;
  const defenderId = String(game.defenderId ?? '');
  const defender = defenderId
    ? game.fieldModel.playerDataArray.find((player) => player.playerId === defenderId)
    : null;
  return defender && (Number(defender.playerState ?? 0) & 0x01000) !== 0
    ? t('hud.actions.text.selectSquareToStab')
    : t('hud.actions.text.selectSquareToEnd');
}

type BombPromptActing = {
  playerId?: string | null; playerAction?: string | null; hasPassed?: boolean; mustCompleteAction?: boolean;
} | undefined;

/** Owner 09-28 (UAT g992, S10): the second bomb of a declared All You Can Eat. Received state only. After the first
 *  bomb resolves the server re-activates the thrower (real cmd 141): `turnMode` regular, acting action `throwBomb`,
 *  `playerMarkSkillUsed "All You Can Eat"` on the player, `actingPlayerSetMustCompleteAction true`, nothing thrown yet.
 *  The first bomb (cmd 113) carries neither the used skill nor mustCompleteAction. A later ordinary Bombardier
 *  activation after All You Can Eat was spent still has mustCompleteAction false, so it cannot match. The throw
 *  (cmd 142: hasPassed / passCoordinate) ends it. The caller adds "is my player, my turn". */
export function allYouCanEatSecondBombPrompt(game: GameJson, playerId: string): string | null {
  const acting = game.actingPlayer as BombPromptActing;
  if (String(acting?.playerId ?? '') !== playerId || String(acting?.playerAction ?? '') !== 'throwBomb') return null;
  if (String((game as { turnMode?: string }).turnMode ?? '') !== 'regular') return null;
  if (acting?.hasPassed === true || acting?.mustCompleteAction !== true || game.passCoordinate) return null;
  const used = findUsedSkills(game, playerId).map((s) => s.toLowerCase().replace(/[^a-z]/g, ''));
  return used.includes('allyoucaneat') && hasSkill(game, playerId, 'All You Can Eat')
    ? t('hud.actions.text.allYouCanEat')
    : null;
}

/** The four bomb turn modes: the server picks one from the ORIGINAL bomber's side and whether the throw came in a
 *  Blitz! kick-off (BombardierBehaviour bb2025:35-52), and a catch keeps it (StepEndBomb:150-156). The wire string
 *  is not mirrored per seat. clientStateMachine maps all four to the one BOMB state. */
const BOMB_TURN_MODES: ReadonlySet<string> = new Set(['bombHome', 'bombAway', 'bombHomeBlitz', 'bombAwayBlitz']);

/** Owner 09-28 (UAT g992, S11): a caught / intercepted BOMB. The server makes the catcher the acting player with
 *  `throwBomb` while `turnMode` is a bomb mode (real cmd 125 / 133: `bombAway`). Bomb only: a bomb mode is entered solely by a
 *  bomb throw and a ball interception or catch never sets action `throwBomb`. Before the new thrower throws,
 *  hasPassed is false and passCoordinate is null (a re-thrown bomb sets both, cmd 126 / 134; the original
 *  thrower during its own flight has hasPassed true). The caller adds "is my player, my turn". */
export function caughtBombThrowPrompt(game: GameJson, playerId: string): string | null {
  const acting = game.actingPlayer as BombPromptActing;
  if (String(acting?.playerId ?? '') !== playerId || String(acting?.playerAction ?? '') !== 'throwBomb') return null;
  if (!BOMB_TURN_MODES.has(String((game as { turnMode?: string }).turnMode ?? ''))) return null;
  if (acting?.hasPassed === true || game.passCoordinate) return null;
  const roster = [
    ...((game.teamHome as { playerArray?: { playerId: string; playerName?: string }[] })?.playerArray ?? []),
    ...((game.teamAway as { playerArray?: { playerId: string; playerName?: string }[] })?.playerArray ?? []),
  ];
  const name = roster.find((p) => p.playerId === playerId)?.playerName;
  return t('hud.actions.text.p0HasTheBomb', { p0: name || 'Your player' });
}

/**
 * Rules whose unused property makes a fresh player require the explicit
 * activation menu. This intentionally mirrors the pre-ack carrier check: the
 * parent action has not been declared yet, so action-specific target gates are
 * not available until the server acknowledges that declaration.
 */
export function wideRailActivationMenuOptions(
  game: GameJson,
  playerId: string,
): WideRailActivationOption[] {
  return WIDE_RAIL_PRE_ACTION_RULES
    .filter((rule) => {
      // Frenzied Rush / Slashing Nails exist only in SelectBlitzTarget upstream. They cannot make a fresh
      // player require the full action menu: the coach may still select the player for an ordinary Move, and
      // a Blitz election is armed only by the later legal target click.
      if (rule.blitzTargetStageOnly) return false;
      if (rule.ruleId === 'wisdomOfTheWhiteDwarf') {
        return hasUnusedGrantor(game, playerId, CAN_GRANT_SKILLS_TO_TEAM_MATES_SKILLS);
      }
      if (rule.ruleId === 'illCarryYou') {
        return hasUnusedGrantor(game, playerId, [ILL_CARRY_YOU_SKILL]) && illCarryYouIsCarrier(game, playerId);
      }
      // Owner 08-22: Hakflem must not announce that Treacherous is available merely because the
      // once-per-game skill is unused. The declaration menu is shown before a parent action is chosen,
      // but the complete upstream predicate is already knowable here: Hakflem must be adjacent to the
      // team-mate who currently possesses the ball. This also prevents a dead correlation from making a
      // remote Hakflem look like he has to declare a special action.
      if (rule.ruleId === 'treacherous') return treacherousAvailable(game, playerId);
      // Owner 09-09: Look Into My Eyes (Boa) and Baleful Hex forced the menu on EVERY activation just for carrying
      // the unused skill. Both upstream predicates are knowable before the declare (adjacent blockable ball carrier /
      // any opponent within 5), so gate the forced menu on them exactly like Treacherous.
      if (rule.ruleId === 'lookIntoMyEyes') return lookIntoMyEyesAvailable(game, playerId);
      if (rule.ruleId === 'balefulHex') return balefulHexAvailable(game, playerId);
      if (rule.ruleId === 'incorporeal' && incorporealIsActive(game, playerId)) return true;
      return !!rule.skill && hasUnusedGrantor(game, playerId, [rule.skill]);
    })
    .map(({ ruleId, label }) => ({ ruleId, label }));
}

/**
 * True when the fresh player has an unused grantor from upstream's activation-
 * menu property map (or an active Incorporeal enhancement that can be toggled
 * off). This pre-ack gate cannot yet evaluate action-context target conditions;
 * its only effect is replacing the standing left-click auto-Move shortcut with
 * the already-existing full legal action menu so the parent action is explicit.
 * Consumed stars therefore retain the ordinary byte-identical shortcut.
 */
export function hasWideRailActivationRule(game: GameJson, playerId: string): boolean {
  return wideRailActivationMenuOptions(game, playerId).length > 0;
}

/** Declaration correlation gate: unlike the menu-only carrier check, the player's own unused property must
 * belong to a staged rule on this exact parent action. Auto-paired and source-excluded rails never arm a session. */
export function hasWideRailActivationRuleForAction(
  game: GameJson,
  playerId: string,
  playerAction: string,
): boolean {
  return WIDE_RAIL_PRE_ACTION_RULES.some((rule) => {
    if (wideRailPreActionModeForPlayerAction(rule.ruleId, playerAction) !== 'staged') return false;
    if (rule.ruleId === 'wisdomOfTheWhiteDwarf') {
      return hasUnusedGrantor(game, playerId, CAN_GRANT_SKILLS_TO_TEAM_MATES_SKILLS);
    }
    if (rule.ruleId === 'illCarryYou') {
      return hasUnusedGrantor(game, playerId, [ILL_CARRY_YOU_SKILL]) && illCarryYouIsCarrier(game, playerId);
    }
    // Treacherous is an activation-start decision. Do not arm a post-ack prompt unless its
    // adjacent-ball-carrier condition was true at the declaration boundary.
    if (rule.ruleId === 'treacherous') return treacherousAvailable(game, playerId);
    if (rule.ruleId === 'incorporeal' && incorporealIsActive(game, playerId)) return true;
    return !!rule.skill && hasUnusedGrantor(game, playerId, [rule.skill]);
  });
}

/**
 * Client-owned election evaluated only after the server has echoed an exact
 * acting player + PlayerAction. Each predicate is the existing upstream port;
 * the descriptor adds the per-action-module membership filter. Owner-routed
 * Treacherous Pass/Hand-off/Punt choices use this same explicit post-ack election.
 */
export function wideRailActivationOptions(
  game: GameJson,
  playerId: string,
  playerAction: string,
): WideRailActivationOption[] {
  const eligible: Partial<Record<WideRailPreActionRuleId, boolean>> = {
    treacherous: treacherousActingAvailable(game, playerId),
    wisdomOfTheWhiteDwarf: wisdomAvailable(game, playerId),
    raidingParty: raidingPartyAvailable(game, playerId),
    lookIntoMyEyes: lookIntoMyEyesAvailable(game, playerId),
    balefulHex: balefulHexAvailable(game, playerId),
    catchOfTheDay: catchOfTheDayAvailable(game, playerId),
    blackInk: blackInkAvailable(game, playerId),
    excuseMeAreYouAZoat: autoGazeZoatAvailable(game, playerId) && !zoatBlitzTargetStageHeld(game),
    incorporeal: incorporealAvailable(game, playerId),
    illCarryYou: illCarryYouAvailable(game, playerId),
    frenziedRush: frenziedRushAvailable(game, playerId),
    slashingNails: slashingNailsAvailable(game, playerId),
  };
  return WIDE_RAIL_PRE_ACTION_RULES
    .filter((rule) => wideRailPreActionModeForPlayerAction(rule.ruleId, playerAction) === 'staged'
      && eligible[rule.ruleId] === true)
    .map(({ ruleId, label }) => ({ ruleId, label }));
}

/** #181 (B): The Flashing Blade OFFER — port of `LogicModule.isFlashingBladeAvailable:540`:
 *  active + NOT prone + unused `canStabAndMoveAfterwards` (ONCE_PER_GAME) + an ADJACENT blockable enemy
 *  (`findAdjacentBlockablePlayers`, the stab is adjacent). Declares `theFlashingBlade` → STAB state → the
 *  order66Interaction star-block branch routes the decorated click (usingStab). Pure; INERT until consulted.
 *  ✅ FB-2 RESOLVED (BA-1, #183): the `mechanic.isBlockActionAllowed(getTurnMode())` limb is now ported via the shared
 *  `blockActionAllowed(game)`. TM-1 REFUTED the original kickoffReturn/passBlock worry (upstream ALLOWS block there —
 *  `GameMechanic:90` = `turnMode != BLITZ`); the real gate is the Blitz!-kickoff turnMode `'blitz'`, shared by all four
 *  block-family offers. */
export function theFlashingBladeAvailable(game: GameJson, playerId: string): boolean {
  if (!blockActionAllowed(game)) return false; // BA-1: no standalone block-variant in the Blitz! kickoff (turnMode 'blitz')
  const b = baseState(findPlayer(game, playerId)?.playerState);
  if (b !== BASE_STANDING) return false; // active && base != PRONE (the acting set is already isActive-gated)
  if (!hasUnusedGrantor(game, playerId, CAN_STAB_AND_MOVE_SKILLS)) return false;
  return adjacentBlockableEnemyIds(game, playerId).length > 0;
}

/** #181 (B): Beer Barrel Bash! OFFER — port of `LogicModule.isBeerBarrelBashAvailable:500`: REGULAR turnMode +
 *  standing + unused `canThrowKeg` (ONCE_PER_DRIVE). No target requirement in the offer (the keg picks its target
 *  at the arm). Consumed by the `throwKey` declare below → Fives' target-arm sends `CLIENT_THROW_KEG`.
 *  ⚠ CORRECTED (Meero SR-154): the earlier note said the keg "couples to `playerThrowKeg`" — that function has ZERO
 *  callers (dead code) and carries two divergences (it declares `throwBomb`, and passes `leaping: isJumping()` where
 *  upstream passes false). Upstream makes the keg a plain top-level declare (`SelectLogicModule` →
 *  `sendActingPlayer(THROW_KEG)`), so it IS a `playerDeclareSet` entry, and the bespoke body is retired, not reused
 *  — a dead function reading as a contract was the trap. */
export function beerBarrelBashAvailable(game: GameJson, playerId: string): boolean {
  if (String((game as { turnMode?: string }).turnMode ?? '') !== 'regular') return false;
  const b = baseState(findPlayer(game, playerId)?.playerState);
  if (b !== BASE_STANDING) return false;
  return hasUnusedGrantor(game, playerId, CAN_THROW_KEG_SKILLS);
}

/** #181 PR-1 (Meero SR-166): the Putrid Regurgitation OFFER (declarability only) — port of
 *  `PutridRegurgitationBlitzLogicModule.isPutridRegurgitationAvailable:83`. A Putrid carrier who has just BLOCKED may
 *  declare an ADDITIONAL Projectile Vomit attack (upstream `PlayerAction:24` "performs an ADDITIONAL Projectile Vomit
 *  attack"). ⚠ PU-1 (the sharp one): reads the RAW acting `playerAction`, NOT the derived state — `clientStateMachine:57`
 *  maps BOTH `putridRegurgitationMove` and `putridRegurgitationBlitz` onto the single state `PUTRID_REGURGITATION_BLITZ`,
 *  so gating on the state would re-offer the vomit AFTER it is already declared. Upstream's `!isMoveAvailable` limb is
 *  OVERRIDDEN (`PutridBlitz:102`) to `playerAction == PUTRID_REGURGITATION_BLITZ` — a RE-DECLARE guard, not a
 *  movement-budget check. The ENTRY into the vomit context is SERVER-driven (the PR-2 skillUse dialog → server sets
 *  `_BLOCK`/`_MOVE` itself); this offer is the `_MOVE`-phase ATTACK declare, sent via the generic `declareAction` (no
 *  new wire), its target click routed by the live star-block branch (`e8bd87b4` + Fives' `6e88f4db`). ⛔ PU-2: the
 *  generic `leaping: isJumping()` in `declareAction` is CORRECT here (upstream passes it, `PutridBlitz:71`) — do NOT
 *  extend the keg's per-site `leaping:false` carve-out; the carve-out is per-site, so no store.ts change is owed. */
export function putridRegurgitationAvailable(game: GameJson, playerId: string): boolean {
  const acting = game.actingPlayer as { playerId?: string | null; playerAction?: string | null; hasBlocked?: boolean } | undefined;
  if (String(acting?.playerId ?? '') !== playerId) return false;                       // acting player only (mid-activation)
  if (String(acting?.playerAction ?? '') === 'putridRegurgitationBlitz') return false; // PU-1: not ALREADY declared (raw action, not state)
  if (acting?.hasBlocked !== true) return false;                                       // must have blocked (modelChangeProcessor:216, synced :242)
  if (!hasUnusedGrantor(game, playerId, CAN_VOMIT_AFTER_BLOCK_SKILLS)) return false;   // unused canUseVomitAfterBlock (ONCE_PER_HALF)
  return adjacentBlockableEnemyIds(game, playerId).length > 0;                         // a legal adjacent vomit target (canBeBlocked)
}

/** #223(b): All You Can Eat OFFER — exact extra limbs from upstream `LogicModule.isAllYouCanEatAvailable:507-510`
 *  on top of the existing Throw Bomb offer: REGULAR turnMode + an unused `canUseThrowBombActionTwice` grantor.
 *  Declaring `allYouCanEat` is the once-per-game commitment; both bombs and the referee roll remain server-owned. */
export function allYouCanEatAvailable(game: GameJson, playerId: string): boolean {
  if (String((game as { turnMode?: string }).turnMode ?? '') !== 'regular') return false;
  const p = findPlayer(game, playerId);
  if (baseState(p?.playerState) !== BASE_STANDING) return false;
  const side = playerSideIsHome(game, playerId);
  if (side === null || !hasSkill(game, playerId, 'bombardier') || teamTurnFlag(game, side, 'bombUsed')) return false;
  return hasUnusedGrantor(game, playerId, CAN_THROW_BOMB_TWICE_SKILLS);
}

/** Star S8: Kick 'em While They're Down! — port of `LogicModule.isKickEmAvailable:521-539`: active state,
 *  `(!blitzUsed || !moveAllowed)`, unused `canUseChainsawOnDownedOpponents` grantor AND `blocksLikeChainsaw`
 *  (sole BB2025 grantor skill/bb2025/Chainsaw.java), plus an opponent whose state `canBeFouled()` (PRONE|STUNNED,
 *  PlayerState.java:251-253) — adjacent for the Block variant, anywhere for the Blitz (walk-to) variant. */
function kickEmOnPitchSquare(coordinate: unknown): [number, number] | null {
  const square = normSquare(coordinate);
  if (!square || square[0] < 0 || square[0] >= PITCH_COLS_A || square[1] < 0 || square[1] >= PITCH_ROWS_A) return null;
  return square;
}

/** The two upstream property limbs shared by the offer and the terminal commit. `Chainsaw` is the sole
 * BB2025 grantor of `blocksLikeChainsaw`; keep this name mirror narrow until that upstream property gains
 * another registrant. Active is server PlayerState.isActive(), not a client-side activation prediction. */
function kickEmCarrierEligible(game: GameJson, playerId: string): boolean {
  const p = findPlayer(game, playerId);
  if (!((p?.playerState ?? 0) & FLAG_ACTIVE) || !kickEmOnPitchSquare(p?.playerCoordinate)) return false;
  return hasUnusedGrantor(game, playerId, KICK_EM_SKILLS) && hasSkill(game, playerId, 'Chainsaw');
}

function kickEmAvailable(game: GameJson, playerId: string, moveAllowed: boolean): boolean {
  const p = findPlayer(game, playerId);
  if (!kickEmCarrierEligible(game, playerId)) return false;
  const side = playerSideIsHome(game, playerId);
  if (side === null) return false;
  if (moveAllowed && teamTurnFlag(game, side, 'blitzUsed')) return false; // (!blitzUsed || !moveAllowed)
  const myPos = kickEmOnPitchSquare(p?.playerCoordinate);
  if (!myPos) return false;
  return ((game.fieldModel?.playerDataArray ?? []) as PlayerDataLike[]).some((o) => {
    if (playerSideIsHome(game, o.playerId) !== (!side as boolean)) return false; // opponents only, strict
    const b = baseState(o.playerState);
    if (b !== BASE_PRONE && b !== BASE_STUNNED) return false; // canBeFouled()
    const pos = kickEmOnPitchSquare(o.playerCoordinate);
    return !!pos && (moveAllowed || chebyshev(myPos, pos) === 1);
  });
}

/** `LogicModule.isKickEmBlockAvailable:513` — the stationary variant (adjacent downed target required). */
export function kickEmBlockAvailable(game: GameJson, playerId: string): boolean {
  return kickEmAvailable(game, playerId, false);
}

/** `LogicModule.isKickEmBlitzAvailable:517` — the walking variant. Any on-pitch downed opponent makes the
 * declaration available; the shared Blitz movement rail approaches it, then the target rail owns the adjacent
 * PRONE/STUNNED terminal. Do not narrow the context-menu offer to an already-adjacent target: that removes the
 * only legal way to begin the approach and wedges the declared action. */
export function kickEmBlitzAvailable(game: GameJson, playerId: string): boolean {
  return kickEmAvailable(game, playerId, true);
}

/** Shared Kick 'Em target truth. Both variants may target only opposing, on-pitch PRONE/STUNNED
 * players. The stationary variant narrows that set to adjacent players; the Blitz variant uses the
 * wider set only for declaration availability and never pre-nominates one of them. */
export function kickEmTargetIds(game: GameJson, actingId: string, adjacentOnly: boolean): string[] {
  if (!kickEmCarrierEligible(game, actingId)) return [];
  const actorSquare = kickEmOnPitchSquare(findPlayer(game, actingId)?.playerCoordinate);
  const side = playerSideIsHome(game, actingId);
  if (!actorSquare || side === null) return [];
  const out: string[] = [];
  for (const target of (game.fieldModel?.playerDataArray ?? []) as PlayerDataLike[]) {
    if (playerSideIsHome(game, target.playerId) !== (!side as boolean)) continue;
    const base = baseState(target.playerState);
    if (base !== BASE_PRONE && base !== BASE_STUNNED) continue;
    const square = kickEmOnPitchSquare(target.playerCoordinate);
    if (!square || (adjacentOnly && chebyshev(actorSquare, square) !== 1)) continue;
    out.push(target.playerId);
  }
  return out;
}

/** Star S8: Furious Outburst — port of `LogicModule.isFuriousOutburstAvailable:656-668`: active + STANDING base
 *  + `!blitzUsed` + unused `canTeleportBeforeAndAfterAvRollAttack` grantor + a blockable opponent
 *  (`findBlockablePlayers` ⇒ canBeBlocked = STANDING|MOVING) within Chebyshev 3. Target pick
 *  (playerChoiceMode:furiousOutburst), both teleport square sets, the AV-roll attack and the exit are
 *  server-owned (StepInitFuriousOutburst / StepFirst-/SecondMoveFuriousOutburst). */
export function furiousOutburstAvailable(game: GameJson, playerId: string): boolean {
  const p = findPlayer(game, playerId);
  const ps = p?.playerState ?? 0;
  if (!(ps & FLAG_ACTIVE) || baseState(ps) !== BASE_STANDING) return false;
  const side = playerSideIsHome(game, playerId);
  if (side === null || teamTurnFlag(game, side, 'blitzUsed')) return false;
  if (!hasUnusedGrantor(game, playerId, FURIOUS_OUTBURST_SKILLS)) return false;
  const myPos = normSquare(p?.playerCoordinate);
  if (!myPos) return false;
  return ((game.fieldModel?.playerDataArray ?? []) as PlayerDataLike[]).some((o) => {
    if (playerSideIsHome(game, o.playerId) !== (!side as boolean)) return false;
    const b = baseState(o.playerState);
    if (b !== BASE_STANDING && b !== BASE_MOVING) return false; // canBeBlocked()
    const pos = normSquare(o.playerCoordinate);
    return !!pos && chebyshev(myPos, pos) <= 3;
  });
}

/** Star S8: "Blastin' Solves Everything" — port of `LogicModule.isThenIStartedBlastinAvailable:273-280`:
 *  unused `canBlastRemotePlayer` grantor + ANY opponent within `distanceInSteps <= 3` (Chebyshev; NO stance
 *  filter — the offer is looser than the commit, which is standing-only, mirroring upstream exactly). BB2025
 *  offers this ONLY from the fresh SELECT declare menu (bb2025 SelectLogicModule:87/:240-244/:369-370); the
 *  mid-action adds are bb2020/mixed plugins the bb2025 plugin set replaces (plugin/bb2025/* carry no
 *  THEN_I_STARTED_BLASTIN), so no declared-rail row exists here on purpose. */
export function thenIStartedBlastinAvailable(game: GameJson, playerId: string): boolean {
  if (!hasUnusedGrantor(game, playerId, BLASTIN_SKILLS)) return false;
  const myPos = normSquare(findPlayer(game, playerId)?.playerCoordinate);
  const side = playerSideIsHome(game, playerId);
  if (!myPos || side === null) return false;
  return ((game.fieldModel?.playerDataArray ?? []) as PlayerDataLike[]).some((o) => {
    if (playerSideIsHome(game, o.playerId) !== (!side as boolean)) return false;
    const pos = normSquare(o.playerCoordinate);
    return !!pos && chebyshev(myPos, pos) <= 3;
  });
}

/** Star S8: the legal Blastin' TARGET set — port of `ThenIStartedBlastinLogicModule.isValidTarget:76-92`
 *  for the acting-team seat: Chebyshev ≤ 3 from the acting player, base STANDING (strict — NOT canBeBlocked),
 *  opposing team. The commit is `CLIENT_TARGET_SELECTED{playerId}`; the roll/injury are server-owned
 *  (bb2025 StepThenIStartedBlastin). One rule, two consumers: the router's click gate and any range cue. */
export function blastinTargetIds(game: GameJson, actingId: string, reportedTargetId?: string | null): string[] {
  if (isBlastinSecondBeat(game)) return blastinSecondBeatTargetIds(game, actingId, reportedTargetId);
  const myPos = normSquare(findPlayer(game, actingId)?.playerCoordinate);
  const side = playerSideIsHome(game, actingId);
  if (!myPos || side === null) return [];
  const out: string[] = [];
  for (const o of (game.fieldModel?.playerDataArray ?? []) as PlayerDataLike[]) {
    if (playerSideIsHome(game, o.playerId) !== (!side as boolean)) continue;
    if (baseState(o.playerState) !== BASE_STANDING) continue; // STANDING-strict (:90)
    const pos = normSquare(o.playerCoordinate);
    if (pos && chebyshev(myPos, pos) <= 3) out.push(o.playerId);
  }
  return out;
}

/** S46: the opposing coach's pick after a wide shot — port of `ThenIStartedBlastinLogicModule.isValidTarget`: measured from
 *  the ORIGINAL target (`game.defenderId`, else the failed report's target), Chebyshev <= 3, base STANDING, EITHER team,
 *  never the shooter. The chooser has no decline. On the pitch only (dugout squares carry off-pitch coordinates). */
export function blastinSecondBeatTargetIds(game: GameJson, actingId: string, reportedTargetId?: string | null): string[] {
  // game.defenderId first; when it does not resolve to an on-pitch player (stale), the failed report's target.
  const onPitchSq = (c: [number, number] | null) => !!c && c[0] >= 0 && c[0] <= 25 && c[1] >= 0 && c[1] <= 14;
  const at = (id: string) => normSquare(findPlayer(game, id)?.playerCoordinate);
  const defenderSq = at(blastinBeatOriginId(game));
  const reportedSq = reportedTargetId ? at(String(reportedTargetId)) : null;
  const origin = onPitchSq(defenderSq) ? defenderSq : onPitchSq(reportedSq) ? reportedSq : null;
  if (!origin) return [];
  const out: string[] = [];
  for (const o of (game.fieldModel?.playerDataArray ?? []) as PlayerDataLike[]) {
    if (o.playerId === actingId || baseState(o.playerState) !== BASE_STANDING) continue;
    const pos = normSquare(o.playerCoordinate);
    if (pos && pos[0] >= 0 && pos[0] <= 25 && pos[1] >= 0 && pos[1] <= 14 && chebyshev(origin, pos) <= 3) out.push(o.playerId);
  }
  return out;
}

/** Star S8: the Kick 'em chainsaw COMMIT gate — Kick(Em)(Block|Blitz)LogicModule.playerInteraction: unused
 *  `canUseChainsawOnDownedOpponents` + target `isProneOrStunned()` + adjacency. The commit is a plain
 *  CLIENT_BLOCK carrying `usingChainsaw:true` (extension.block(…, false, TRUE, false, false, false)). */
export function kickEmCommitAllowed(game: GameJson, actingId: string, defenderId: string): boolean {
  // Audit 11-12 (move-then-act family): exactly upstream's commit condition (mixed/KickEmBlitzLogicModule.java:40-42,
  // mixed/KickEmBlockLogicModule.java:28-30): the acting player's canUseChainsawOnDownedOpponents unused, the target
  // prone/stunned and adjacent. The Chainsaw skill and the ACTIVE bit are the DECLARATION's requirements
  // (LogicModule.isKickEmAvailable:521-527), not the commit's, so the commit no longer re-asks them.
  // ⚖ Differs on purpose: OPPONENTS only. Upstream's click has no team check (its own playerPeek, UtilPlayer.isKickable,
  // does: getTeamAway().hasPlayer) and the server checks neither (bb2025 StepInitBlocking:203-212): matching the click
  // would let this client chainsaw its own downed player, which the rule ("a downed opponent") forbids.
  const acting = game.actingPlayer as { playerId?: string | null; usedSkills?: string[] } | undefined;
  if (String(acting?.playerId ?? '') !== actingId) return false;
  const norm = (n: string) => n.toLowerCase().replace(/[^a-z]/g, '');
  const usedThisActivation = new Set((acting?.usedSkills ?? []).map(norm));
  if (!KICK_EM_SKILLS.some((s) => !usedThisActivation.has(norm(s))) || !hasUnusedGrantor(game, actingId, KICK_EM_SKILLS)) return false;
  const actorSquare = kickEmOnPitchSquare(findPlayer(game, actingId)?.playerCoordinate);
  const target = findPlayer(game, defenderId);
  const targetSquare = kickEmOnPitchSquare(target?.playerCoordinate);
  const side = playerSideIsHome(game, actingId);
  const targetSide = playerSideIsHome(game, defenderId);
  if (!actorSquare || !targetSquare || side === null || targetSide === null || targetSide === side) return false;
  const base = baseState(target?.playerState);
  return (base === BASE_PRONE || base === BASE_STUNNED) && chebyshev(actorSquare, targetSquare) === 1;
}

/** #236: FUMBLEROOSKI mid-move offer — exact port of upstream `LogicModule.java:579-586`:
 *  acting player + uncanceled `canDropBall` + non-null action whose `allowsFumblerooskie()` is true + has ball.
 *  `allowsFumblerooskie()` delegates to `PlayerAction.isMoving()` (`PlayerAction.java:68-71,79-81`), hence the
 *  complete wire-name set below. The BB2025 roster name is exactly "Fumblerooski"
 *  (`skill/bb2025/Fumblerooski.java:11-17`); `My Ball` is the sole BB2025 canceller of `canDropBall`
 *  (`skill/mixed/MyBall.java:10-22`), so its presence makes the grant unavailable. Ball ownership reuses this
 *  module's established `isBallCarrier` mirror of `UtilPlayer.hasBall` rather than deriving a second rule. */
const FUMBLEROOSKI_MOVING_ACTIONS = new Set([
  'move', 'blitzMove', 'handOverMove', 'passMove', 'foulMove', 'throwTeamMateMove',
  'kickTeamMateMove', 'gazeMove', 'putridRegurgitationMove', 'kickEmBlitz', 'secureTheBall', 'puntMove',
]);

/** The wire action half of upstream `PlayerAction.allowsFumblerooskie()` (`PlayerAction.java:68-71,79-81`).
 *  Exported so the post-election view can keep the same already-declared moving action on its movement rail; it
 *  must never infer a fresh MOVE declaration after the dedicated use command. */
export function allowsFumblerooskieAction(action: string | null | undefined): boolean {
  return !!action && FUMBLEROOSKI_MOVING_ACTIONS.has(action);
}

export function fumblerooskieAvailable(game: GameJson, playerId: string): boolean {
  const acting = game.actingPlayer as { playerId?: string | null; playerAction?: string | null } | undefined;
  if (String(acting?.playerId ?? '') !== playerId) return false; // LogicModule.java:580-582 — acting player's skill
  const action = acting?.playerAction;
  if (!allowsFumblerooskieAction(action)) return false; // LogicModule.java:583-584; PlayerAction.java:68-71,79-81
  if (!hasUncancelledCanDropBall(game, playerId)) return false; // LogicModule.java:582; cited grantor/canceller above
  return isBallCarrier(game, playerId); // LogicModule.java:585 — UtilPlayer.hasBall
}

/** Player.hasSkillProperty(canDropBall) (Player.java:353-357): raw property presence, no cancellation. Fumblerooski
 *  is the BB2025 grantor. */
export function hasCanDropBallProperty(game: GameJson, playerId: string): boolean {
  return hasSkill(game, playerId, 'Fumblerooski');
}

/** UtilCards.hasUncanceledSkillWithProperty(canDropBall) (LogicModule.java:582): the raw property, minus My Ball, the
 *  BB2025 canceller. Only the Fumblerooski row uses the cancelled form. */
export function hasUncancelledCanDropBall(game: GameJson, playerId: string): boolean {
  return hasCanDropBallProperty(game, playerId) && !hasSkill(game, playerId, 'My Ball');
}

/** #181 KG-6 (Meero SR-160): the LEGAL keg-target set — port of `bb2025/ThrowKegLogicModule.isValidTarget`:
 *  `distance <= 3 && playerState.getBase() == STANDING && player.getTeam() != actingTeam` — chebyshev ≤ 3 (the keg's
 *  range-3 field), STANDING-strict (NOT canBeBlocked — a keg can't hit a prone/moving player), opposing team only.
 *  ONE rule, TWO consumers: Fives' target-arm (was computing `≤3 ∧ standing ∧ opposing` inline in SpectateView) and
 *  Voss's KG-6 range/peek sink. A second hand-rolled copy of this predicate is the JV-1/#179 duplication shape — the
 *  one that produced the "Pogo Stick" spelling defect — so it lives once, here, and both consumers read it. SR-152:
 *  which players are legal targets is OFFERABILITY, not presentation ⇒ the pure layer. Pure; the server still
 *  validates the send (this only mirrors the constraint, it does not replace the server's check). ⚖ Team idiom is
 *  `playerSideIsHome` opposition — identical to the reviewed sibling `blockableEnemiesTwoAway:181`, and equivalent to
 *  the view's `!iControl` since the thrower is on the acting side. */
export function kegTargetIds(game: GameJson, throwerId: string): string[] {
  const me = findPlayer(game, throwerId);
  const myPos = normSquare(me?.playerCoordinate);
  const iAmHome = playerSideIsHome(game, throwerId);
  if (!myPos || iAmHome === null) return [];
  const out: string[] = [];
  for (const p of (game.fieldModel?.playerDataArray ?? []) as PlayerDataLike[]) {
    if (p.playerId === throwerId) continue;
    if (baseState(p.playerState) !== BASE_STANDING) continue; // STANDING-strict (upstream getBase() == STANDING)
    const side = playerSideIsHome(game, p.playerId);
    if (side === null || side === iAmHome) continue;          // opposing team only (team != actingTeam)
    const pos = normSquare(p.playerCoordinate);
    if (pos && chebyshev(myPos, pos) <= 3) out.push(p.playerId); // range-3 field, chebyshev (distanceInSteps)
  }
  return out;
}

/** #181 W0/VV-1 (Meero SR-143): is `defenderId` a legal block target? The server normally broadcasts one dice
 *  decoration per target at declare. The Flashing Blade is the upstream exception: `ClientStateStab` uses
 *  `findAdjacentBlockablePlayers` because `THE_FLASHING_BLADE` is not decorated. Keeping that action intact lets
 *  `StepEndBlocking` continue as MOVE after the stab. Decorations remain the only correct gate for Vicious Vines, whose
 *  legal set is exactly-2-adjacent-excluded (`findBlockablePlayersTwoSquaresAway`): a client "within-2-when-skilled"
 *  rule would OVER-accept adjacent squares the server never decorated and send an illegal command. Do not derive it.
 *  ⚠ TWIN: `store.ts` (#58 SYNCHRONOUS_MULTI_BLOCK SET path) carries an INLINE copy of this same decoration read.
 *  That copy is on #58's frozen block rail; it is NOT touched here (a separate feature owes its own review). When
 *  that rail is next opened, consolidate onto this shared predicate — flag-not-fix, the #179 `movesRandomly` rule. */
export function blockTargetDecorated(game: GameJson, defenderId: string): boolean {
  const acting = game.actingPlayer as { playerId?: string | null; playerAction?: string | null } | undefined;
  const actingId = String(acting?.playerId ?? '');
  if (actingId && acting?.playerAction === 'theFlashingBlade') {
    return adjacentBlockableEnemyIds(game, actingId).includes(defenderId);
  }
  const defCoord = normSquare(findPlayer(game, defenderId)?.playerCoordinate);
  if (!defCoord) return false;
  const decorations = ((game.fieldModel as { diceDecorationArray?: { coordinate?: [number, number] }[] })?.diceDecorationArray) ?? [];
  return decorations.some((dd) => {
    const c = dd.coordinate;
    return Array.isArray(c) && c[0] === defCoord[0] && c[1] === defCoord[1];
  });
}

/** S28: the squares the server decorated as vomit targets (blockKind VOMIT). Plain dice decorations (the walk phase of
 *  Putrid Regurgitation, ordinary blocks) do not count. */
function vomitDecoratedSquares(game: GameJson): [number, number][] {
  const decorations = ((game.fieldModel as { diceDecorationArray?: { coordinate?: [number, number]; blockKind?: string | null }[] })?.diceDecorationArray) ?? [];
  return decorations
    .filter((dd) => String(dd.blockKind ?? '').toUpperCase() === 'VOMIT' && Array.isArray(dd.coordinate))
    .map((dd) => [dd.coordinate![0], dd.coordinate![1]] as [number, number]);
}

/** Upstream `UtilCards.hasUnusedSkillWithProperty(ActingPlayer, canUseVomitAfterBlock)` (UtilCards.java:129-136) over
 *  `ActingPlayer.isSkillUsed` (ActingPlayer.java:218-220): the acting player carries Putrid Regurgitation and it is in
 *  neither the activation's usedSkills nor the player's own. The server marks it used when it ACCEPTS the vomit block
 *  (bb2025 StepInitBlocking.java:214-216, before it sets the defender at :220), so this is the server's own signal that the
 *  vomit has been made. Unreadable used-state reads as unused only if the skill itself is present (the server re-checks). */
function actingVomitSkillUnused(game: GameJson, actingId: string): boolean {
  const acting = game.actingPlayer as { playerId?: string | null; usedSkills?: string[] } | undefined;
  if (String(acting?.playerId ?? '') !== actingId) return false;
  const norm = (s: string) => s.toLowerCase().replace(/[^a-z]/g, '');
  const usedThisActivation = (acting?.usedSkills ?? []).map(norm);
  return CAN_VOMIT_AFTER_BLOCK_SKILLS.some((s) => !usedThisActivation.includes(norm(s)))
    && hasUnusedGrantor(game, actingId, CAN_VOMIT_AFTER_BLOCK_SKILLS);
}

/** S28: the opposing players to mark for Putrid Regurgitation (the click is vomitClickAllowed, below). Upstream
 *  PutridRegurgitationBlockLogicModule.playerInteraction:34-35 and PutridRegurgitationBlitzLogicModule:42-44: the RAW
 *  action is putridRegurgitationBlock / putridRegurgitationBlitz (never ...Move, whose decorations are plain and whose vomit
 *  block the server refuses), the acting player's Putrid Regurgitation is still unused, and the opponent is blockable:
 *  its square carries the server's VOMIT decoration. No distance or adjacency rule of our own.
 *  g1963805 (1.0.326): NOT game.defenderId. After the block that triggers Putrid Regurgitation the server keeps the old
 *  defender set through the whole target choice (StepEndBlocking.java:352-360 changes the action and redecorates but
 *  never clears it), so a defender check hid every target. The accepted vomit (fixture cmd 94) is closed by the skill
 *  being marked used in that same frame. */
export function vomitTargetIds(game: GameJson, actingId: string): string[] {
  if (!actingVomitSkillUnused(game, actingId)) return []; // the vomit was accepted (or the skill is spent): the choice is over
  const action = String((game.actingPlayer as { playerAction?: string | null } | undefined)?.playerAction ?? '');
  if (action !== 'putridRegurgitationBlock' && action !== 'putridRegurgitationBlitz') return [];
  const iAmHome = playerSideIsHome(game, actingId);
  if (iAmHome === null) return [];
  const squares = vomitDecoratedSquares(game);
  if (squares.length === 0) return [];
  const out: string[] = [];
  for (const p of (game.fieldModel?.playerDataArray ?? []) as PlayerDataLike[]) {
    const side = playerSideIsHome(game, p.playerId);
    if (side === null || side === iAmHome) continue; // opposing team only
    const pos = normSquare(p.playerCoordinate);
    if (pos && squares.some((c) => c[0] === pos[0] && c[1] === pos[1])) out.push(p.playerId);
  }
  return out;
}

/** The Putrid Regurgitation vomit click, exactly upstream's: PutridRegurgitationBlockLogicModule.playerInteraction:34-36
 *  (an unused canUseVomitAfterBlock + extension.isBlockable) and PutridRegurgitationBlitzLogicModule:42-45 (the same, plus
 *  the raw action PUTRID_REGURGITATION_BLITZ: never ...Move, which shares the client state). isBlockable
 *  (BlockLogicExtension.java:202-208) = a dice decoration on the target's square (any kind) = blockTargetDecorated; the
 *  router already keeps own players out. No defender check (g1963805: the finished block's defender is still set). */
export function vomitClickAllowed(game: GameJson, actingId: string, targetId: string): boolean {
  const action = String((game.actingPlayer as { playerAction?: string | null } | undefined)?.playerAction ?? '');
  if (action !== 'putridRegurgitationBlock' && action !== 'putridRegurgitationBlitz') return false;
  return actingVomitSkillUnused(game, actingId) && blockTargetDecorated(game, targetId);
}

/** S39: the ONE id feed of the skill-target mark channel (renderer.setSkillTargetMarks). Blastin' Solves Everything when the
 *  client state is THEN_I_STARTED_BLASTIN (the same blastinTargetIds the click gate uses); otherwise the Putrid vomit ids.
 *  The two cannot coexist: Blastin' runs under turnMode thenIStartedBlastin with playerAction thenIStartedBlastin, Putrid
 *  needs playerAction putridRegurgitationBlock/Blitz, and actingPlayer.playerAction holds one value. The caller owns the
 *  coach-choice gates (playing, my turn, my player, no dialog or decision card, latch). No defender check for Blastin':
 *  the real g1002 frame that sets the defender (cmd 48) also puts turnMode back to regular, so the state is already left. */
export function skillTargetMarkIds(game: GameJson, clientState: string, actingId: string, reportedTargetId?: string | null): string[] {
  return clientState === 'THEN_I_STARTED_BLASTIN' ? blastinTargetIds(game, actingId, reportedTargetId) : vomitTargetIds(game, actingId);
}

/** S46: the second-beat pick is sent once per beat instance (blastinBeatKey); an unrelated applied frame does not re-open it. */
export function blastinPickLatched(sentKey: string | null, beatKey: string | null): boolean {
  return !!beatKey && sentKey === beatKey;
}

/** S28/S39: send latch for the vomit block and the Blastin' target. Records the store's applied-frame counter at a SUCCESSFUL send (null when the send
 *  was refused locally). The marks are hidden only while the counter still has that value, so the next applied frame,
 *  whatever it holds, releases the latch and the received state decides. It cannot stick. */
export function vomitLatchAfterSend(sent: boolean, appliedFrameSeq: number): number | null {
  return sent ? appliedFrameSeq : null;
}
export function vomitMarksHidden(latchedAt: number | null, appliedFrameSeq: number): boolean {
  return latchedAt !== null && latchedAt === appliedFrameSeq;
}

/** S28: the vomit-marks watcher source. Includes renderer readiness so the callback also runs when the renderer mounts
 *  onto ids that were already current (the getter alone returned the same string, so Vue skipped the callback). */
export function vomitWatchSource(rendererReady: number, ids: readonly string[]): string {
  return `${rendererReady}|${ids.join(',')}`;
}

/** A.5 FOUL — standing DOWN (prone or stunned) enemies adjacent to `playerId`: the legal foul victims (a rules
 *  gate, NOT a prediction — the server validates the clientFoul). Exported for the router's FOUL target click. */
export function adjacentDownEnemyIds(game: GameJson, playerId: string): string[] {
  const me = findPlayer(game, playerId);
  const myPos = normSquare(me?.playerCoordinate);
  const iAmHome = playerSideIsHome(game, playerId);
  if (!myPos || iAmHome === null) return [];
  const out: string[] = [];
  for (const p of (game.fieldModel?.playerDataArray ?? []) as PlayerDataLike[]) {
    if (p.playerId === playerId) continue;
    const base = baseState(p.playerState);
    if (base !== BASE_PRONE && base !== BASE_STUNNED) continue; // down enemies only (isProneOrStunned)
    const side = playerSideIsHome(game, p.playerId);
    if (side === null || side === iAmHome) continue; // same side or off-roster
    const pos = normSquare(p.playerCoordinate);
    if (pos && chebyshev(myPos, pos) === 1) out.push(p.playerId);
  }
  return out;
}

/** #113 (bb2025 `JumpMechanic.hasProneOrStunnedPlayersAdjacent`): is a PRONE or STUNNED player (EITHER TEAM)
 *  adjacent to `playerId`? Upstream `hasProneOrStunnedPlayers` does NOT filter side — you may jump over your own
 *  prone teammate too — so this is the any-team variant of adjacentDownEnemyIds. An input to the jump offer-gate. */
export function hasAdjacentProneOrStunned(game: GameJson, playerId: string): boolean {
  const me = findPlayer(game, playerId);
  const myPos = normSquare(me?.playerCoordinate);
  if (!myPos) return false;
  for (const p of (game.fieldModel?.playerDataArray ?? []) as PlayerDataLike[]) {
    if (p.playerId === playerId) continue;
    const base = baseState(p.playerState);
    if (base !== BASE_PRONE && base !== BASE_STUNNED) continue;
    const pos = normSquare(p.playerCoordinate);
    if (pos && chebyshev(myPos, pos) === 1) return true;
  }
  return false;
}

/** #113 (bb2025 `JumpMechanic.isAvailableAsNextMove` = `canStillJump && isNextMovePossible`, ported
 *  condition-for-condition — JC-2, Meero SR-46 ↳): may `playerId` declare a JUMP as their next move?
 *    canStillJump = (has the Leap skill OR a prone/stunned player is adjacent, either team) AND NOT movesRandomly;
 *    isNextMovePossible(game, FALSE) = `!isHeldInPlace() && hasMoveLeft(game, false)` — the offer uses jumping=FALSE
 *    (the 2-square jump's affordability is the server's, on the leaping:true send). hasMoveLeft(false), normal turn,
 *    = `currentMove < movement + (goingForIt ? rushes : 0)` (rushes = 2, +1 Sprint — the reach-budget allowance
 *    :269); KICKOFF_RETURN/PASS_BLOCK cap at `< 3`. So the gate is "has a normal step OR a rush left", NOT "≥2 MA"
 *    (my earlier read; ≥2 under-offered the GFI edge + skipped heldInPlace — Meero conceded, refined here).
 *  ⚖ The jump ELIGIBILITY + RESOLUTION (target must be prone/stunned, the AG test, the −(higher of current/dest
 *  marking) modifier, nat-1-fails, fall-over) are the SERVER's — the client only OFFERS the toggle; the server
 *  returns the valid 2-away jump squares on the `leaping:true` re-send (JC-6, [[server-derived-law]]). */
export function jumpAvailable(game: GameJson, playerId: string): boolean {
  if (!jumpCapabilityAvailable(game, playerId)) return false;
  const acting = game.actingPlayer as { playerId?: string } | undefined;
  if (acting?.playerId !== playerId) return false;   // isNextMovePossible reads the acting player — only it jumps
  return nextMovePossible(game, { jumping: false }); // P0 1963245: the ONE port of UtilPlayer.isNextMovePossible
}

// ─── P0 (FUMBBL g1963245, a third Rush in one Blitz): the ONE client port of upstream's "is a move left" rule ───
// Ported line by line from upstream/Live ffb-common/.../util/UtilPlayer.java:571-625 (isNextMoveGoingForIt,
// isNextMovePossible, hasMoveLeft). Every client gate that asks "may the acting player still spend a point of
// movement" (the jump offer, the Blitz block) reads THESE functions; no caller re-derives the budget.
// Server-derived inputs only: actingPlayer.{playerId,currentMove,goingForIt,heldInPlace,standingUp,usedSkills},
// the acting player's playerState bits, its roster skills / usedSkills / MA with modifiers, game.turnMode.
// Missing data answers FALSE (no move left): callers that SEND a movement-costing command then refuse it.

/** Grantors of `NamedProperties.canMakeAnExtraGfi` (Sprint: skill/common/Sprint.java:23). Grep the property bare
 *  to extend: git grep -n "canMakeAnExtraGfi" upstream/Live -- '*.java'. */
const CAN_MAKE_AN_EXTRA_GFI_SKILLS = ['Sprint'];
/** Grantors of `NamedProperties.canMakeAnExtraGfiOnce` (Burst of Speed, ONCE_PER_GAME: skill/bb2020/special/
 *  BurstOfSpeed.java:23). Same grep instrument as above. */
const CAN_MAKE_AN_EXTRA_GFI_ONCE_SKILLS = ['Burst of Speed'];

/** OWNER DECISION PENDING (review of 1a98974d8, finding 4): what a Blitz block does when the blitzer's MA is unknown
 *  (no roster record, or no finite `movement` field). The reviewers found no legitimate server snapshot that omits it.
 *  'refuse' (default, as committed): the block is treated as having no move left - never sent.
 *  'allow': the block goes through exactly as before the P0 fix (the server decides). Flip this one line. */
export const UNKNOWN_MA_BLITZ_BLOCK_POLICY: 'refuse' | 'allow' = 'refuse';

/** The MA the move-left rule reads (getMovementWithModifiers), or NaN when it is UNKNOWN: no roster record, or a record
 *  with no finite `movement` field. effectiveStat turns an absent field into 0 for its other callers; this rule does not
 *  guess, so both kinds of "unknown" are one answer here. */
function ruleMovement(game: GameJson, playerId: string): number {
  const player = findRosterPlayer(game, playerId);
  const raw = (player as { movement?: unknown } | undefined)?.movement;
  if (!player || raw == null || !Number.isFinite(Number(raw))) return Number.NaN;
  return effectiveMovement(player);
}

/** The acting player's MA is unknown (see ruleMovement). */
export function actingMovementUnknown(game: GameJson | null | undefined, playerId: string): boolean {
  return !game || !Number.isFinite(ruleMovement(game, playerId));
}

type ActingMoveJson = {
  playerId?: string | null; currentMove?: number; goingForIt?: boolean; heldInPlace?: boolean;
  standingUp?: boolean; jumping?: boolean; leaping?: boolean; usedSkills?: string[];
  hasMoved?: boolean; hasFouled?: boolean; hasBlocked?: boolean; hasPassed?: boolean; hasTriggeredEffect?: boolean;
};

function actingMove(game: GameJson | null | undefined): ActingMoveJson | null {
  const acting = game?.actingPlayer as ActingMoveJson | undefined;
  return acting && acting.playerId ? acting : null;
}

/** UtilPlayer.java:577 / :604 — the two turn modes with a fixed 3-square cap (KICKOFF_RETURN, PASS_BLOCK).
 *  `dumpOffPassBlock` is kept from the jump gate (fork 43a845f6c, TurnMode.isPassBlock); upstream/Live never sends it. */
function cappedMoveTurnMode(game: GameJson): boolean {
  const tm = String((game as { turnMode?: string }).turnMode ?? '');
  return tm === 'kickoffReturn' || tm === 'passBlock' || tm === 'dumpOffPassBlock';
}

/** PlayerState.isAbleToMove() (PlayerState.java:243-245): (STANDING || MOVING || PRONE) && isActive() && !isPinned(). */
function playerStateAbleToMove(playerState: number): boolean {
  const base = playerState & 0xff;
  return (base === BASE_STANDING || base === BASE_MOVING || base === BASE_PRONE)
    && (playerState & FLAG_ACTIVE) !== 0
    && (playerState & (FLAG_ROOTED | FLAG_CHOMPED)) === 0;
}

/** UtilCards.hasUnusedSkillWithProperty(actingPlayer, …) (UtilCards.java:129-136): the skill is held and NOT
 *  ActingPlayer.isSkillUsed (ActingPlayer.java:218-220 = used this activation OR player.isUsed). Fails toward USED. */
function actingHasUnusedGrantor(game: GameJson, acting: ActingMoveJson, skills: readonly string[]): boolean {
  const norm = (s: string) => s.toLowerCase().replace(/[^a-z]/g, '');
  const usedThisActivation = new Set((acting.usedSkills ?? []).map(norm));
  return skills.some((s) => !usedThisActivation.has(norm(s)) && hasUnusedGrantor(game, String(acting.playerId), [s]));
}

/** ActingPlayer.hasActed() (ActingPlayer.java:464-467) over an acting-player record. */
function actingRecordHasActed(acting: ActingMoveJson & { forgone?: boolean }): boolean {
  return !!(acting.hasMoved || acting.hasFouled || acting.hasBlocked || acting.hasPassed || acting.hasTriggeredEffect
    || acting.forgone || (acting.usedSkills?.length ?? 0) > 0);
}

/** UtilPlayer.isNextMoveGoingForIt (UtilPlayer.java:571-590): would the acting player's NEXT square be a Rush? */
export function nextMoveIsRush(game: GameJson | null | undefined): boolean {
  const acting = actingMove(game);
  if (!game || !acting) return false;                                          // :574 player == null -> false
  if (cappedMoveTurnMode(game)) return false;                                   // :576-577
  const id = String(acting.playerId);
  const ma = ruleMovement(game, id);
  if (!Number.isFinite(ma)) return false;
  const currentMove = Math.max(0, Number(acting.currentMove) || 0);
  if (acting.standingUp && !actingRecordHasActed(acting) && !canStandUpForFree(game, id)) {
    return 3 >= ma;                                                            // :578-580 standing up costs 3
  }
  if (acting.jumping || acting.leaping) return (currentMove + 1) >= ma;        // :582-583
  return currentMove >= ma;                                                     // :585
}

/** UtilPlayer.hasMoveLeft (UtilPlayer.java:601-625). `goingForIt` defaults to the server's actingPlayer.goingForIt. */
export function hasMoveLeft(game: GameJson | null | undefined, opts: { jumping: boolean; goingForIt?: boolean }): boolean {
  const acting = actingMove(game);
  if (!game || !acting) return false;
  const id = String(acting.playerId);
  const data = findPlayer(game, id);
  if (!data || !playerStateAbleToMove(Number(data.playerState ?? 0))) return false; // :605 playerState.isAbleToMove()
  const currentMove = Math.max(0, Number(acting.currentMove) || 0);
  if (cappedMoveTurnMode(game)) return opts.jumping ? currentMove < 2 : currentMove < 3; // :606-607
  const ma = ruleMovement(game, id);                                            // getMovementWithModifiers()
  if (!Number.isFinite(ma)) return false;
  let extraMove = 0;                                                            // :609
  if (opts.goingForIt ?? acting.goingForIt === true) {                          // :610
    extraMove = 2;                                                              // :611
    if (CAN_MAKE_AN_EXTRA_GFI_SKILLS.some((s) => hasSkill(game, id, s))) extraMove++;           // :612-614
    if (actingHasUnusedGrantor(game, acting, CAN_MAKE_AN_EXTRA_GFI_ONCE_SKILLS)) extraMove++;  // :615-617
    if (opts.jumping) extraMove--;                                              // :618-620
  }
  return currentMove < ma + extraMove;                                          // :621-622
}

/** UtilPlayer.isNextMovePossible (UtilPlayer.java:592-598) = !actingPlayer.isHeldInPlace() && hasMoveLeft(jumping). */
export function nextMovePossible(game: GameJson | null | undefined, opts: { jumping: boolean; goingForIt?: boolean }): boolean {
  const acting = actingMove(game);
  if (!acting || acting.heldInPlace) return false;
  return hasMoveLeft(game, opts);
}

/** The acting-player actions whose block goes through the BLITZ block window: upstream BlitzLogicModule
 *  (ClientStateId.BLITZ, PlayerAction.BLITZ_MOVE) calls BlockLogicExtension.playerInteraction(player, pDoBlitz=TRUE)
 *  (BlitzLogicModule.java:53); the server turns BLITZ_MOVE into BLITZ on the block (bb2025 StepInitBlocking:236-238)
 *  and StepGoForIt:145-148 charges it a square (+ a Rush roll past MA) with NO cap. `blitz` is the action a failed
 *  Take Root leaves (StepTakeRoot:82): pinned, so the rooted exception below lets it through. Every block
 *  ALTERNATIVE (Stab, Chainsaw, Projectile Vomit, Breathe Fire, Chomp) and Gored by the Bull is offered only inside
 *  the same gated branch (BlockLogicExtension.java:189-196), so they share this gate.
 *  NOT here, by upstream: kickEmBlitz (mixed/KickEmBlitzLogicModule:37-45 sends with no move check; it is a foul-like
 *  chainsaw on a DOWNED player), putridRegurgitationBlitz (mixed/PutridRegurgitationBlitzLogicModule:39-46 sends with no
 *  move check), maximumCarnage (server-gated: bb2025 StepEndBlocking:413/432 blitzWithMoveLeft), the Frenzy second
 *  block (server-forced: bb2025 StepEndBlocking:273 hasMoveLeft). */
const BLITZ_BLOCK_WINDOW_ACTIONS = new Set(['blitzMove', 'blitz']);

export type BlitzBlockMoveVerdict = 'notBlitz' | 'allowed' | 'rushPrompt' | 'noMoveLeft';

/** Upstream's "go for it first" prompt, shared by BlitzLogicModule.java:50-51, mixed/KickEmBlitzLogicModule.java:37-38,
 *  mixed/PutridRegurgitationBlitzLogicModule.java:39-40 and the Foul modules: a click on another player while
 *  `UtilPlayer.isNextMoveGoingForIt(game) && !actingPlayer.isGoingForIt()` opens the acting player's action context
 *  instead - nothing is sent to that player. The server keeps goingForIt in step (StepMove:127, bb2025
 *  StepInitSelecting:530-532 on a stand-up, StepEndBlocking:301), so with a live model this is rare. */
export function rushPromptBeforeAttack(game: GameJson | null | undefined): boolean {
  const acting = actingMove(game);
  return !!acting && nextMoveIsRush(game) && acting.goingForIt !== true;
}

/** The ACTING player's Blitz block on `attackerId`'s behalf, in upstream's order:
 *    BlitzLogicModule.java:50-51  isNextMoveGoingForIt && !goingForIt          -> 'rushPrompt' (action context, no send)
 *    BlockLogicExtension.java:189 !pDoBlitz || playerCanNotMove || isNextMovePossible(game, false)
 *  - 'notBlitz': not a Blitz block (a Block action from a standing start costs no movement) - this gate is silent.
 *  - 'allowed': a move remains, or the player is pinned (bb2025 BlockLogicExtensionPlugin:44-46 playerCanNotMove =
 *    isPinned; "rooted players can not move but still spend movement", BlockLogicExtension.java:187).
 *  - 'rushPrompt': upstream opens the acting player's action context instead; nothing is sent.
 *  - 'noMoveLeft': no square left to spend on the block - never offered, never sent. */
export function blitzBlockMoveVerdict(game: GameJson | null | undefined, attackerId: string): BlitzBlockMoveVerdict {
  const acting = actingMove(game);
  if (!game || !acting || String(acting.playerId) !== attackerId) return 'notBlitz';
  const action = String((game.actingPlayer as { playerAction?: string | null }).playerAction ?? '');
  if (!BLITZ_BLOCK_WINDOW_ACTIONS.has(action)) return 'notBlitz';
  if (rushPromptBeforeAttack(game)) return 'rushPrompt';                         // BlitzLogicModule.java:50-51 (false when MA unknown)
  if (playerPinned(game, attackerId)) return 'allowed';                          // playerCanNotMove (rooted / chomped)
  if (actingMovementUnknown(game, attackerId)) return UNKNOWN_MA_BLITZ_BLOCK_POLICY === 'refuse' ? 'noMoveLeft' : 'allowed';
  return nextMovePossible(game, { jumping: false }) ? 'allowed' : 'noMoveLeft';  // isNextMovePossible(game, false)
}

/** Convenience: true unless this is a Blitz block upstream would not send (no move left, or the rush prompt). */
export function blitzBlockMoveAvailable(game: GameJson | null | undefined, attackerId: string): boolean {
  const verdict = blitzBlockMoveVerdict(game, attackerId);
  return verdict === 'notBlitz' || verdict === 'allowed';
}

/** Planner companion (P0 g1963245): after walking `steps` more squares on a Blitz, would the block at the end still
 *  have a square to spend? The SAME rule as blitzBlockMoveVerdict, asked of the model the server will hold after the
 *  walk: currentMove + steps (a not-yet-paid stand-up first costs min(3, MA), MoveLogicModule.java:316-321 /
 *  UtilPlayer.java:578-580), goingForIt as the server sets it after each square (StepMove:127 isNextMoveGoingForIt).
 *  Works before the Blitz is declared (the left-click preview): an attacker that is not yet acting starts from
 *  currentMove 0. A pinned attacker cannot walk: only `steps === 0` fits (the rooted block). Missing data = false. */
export function blitzBlockFitsAfterSteps(game: GameJson | null | undefined, attackerId: string, steps: number): boolean {
  if (!game || !Number.isFinite(steps) || steps < 0) return false;
  const data = findPlayer(game, attackerId);
  if (!data) return false;
  if (playerPinned(game, attackerId)) return steps === 0;
  const ma = ruleMovement(game, attackerId);
  if (!Number.isFinite(ma)) return UNKNOWN_MA_BLITZ_BLOCK_POLICY === 'allow';
  const live = actingMove(game);
  const mine = !!live && String(live.playerId) === attackerId;
  const freshStandUp = !mine && baseState(Number(data.playerState ?? 0)) === BASE_PRONE;
  const base: ActingMoveJson = mine ? { ...live! } : {
    playerId: attackerId, currentMove: 0, goingForIt: false, heldInPlace: false, usedSkills: [], standingUp: freshStandUp,
  };
  if (freshStandUp && !canStandUpForFree(game, attackerId)) {
    // What the declare will do (bb2025 StepInitSelecting.prepareStandingUp:527-533): currentMove = min(3, MA) and
    // goingForIt = isNextMoveGoingForIt (the stand-up branch: 3 >= MA).
    base.currentMove = Math.min(3, ma);
    base.goingForIt = 3 >= ma;
  }
  let currentMove = Math.max(0, Number(base.currentMove) || 0);
  let standingUp = !!base.standingUp;
  if (steps > 0 && standingUp && !actingRecordHasActed(base) && !canStandUpForFree(game, attackerId)) {
    currentMove = Math.max(currentMove, Math.min(3, ma)); // the stand-up is paid before the first square
  }
  if (steps > 0) standingUp = false; // the first square ends the stand-up (hasMoved)
  currentMove += steps;
  const ps = Number(data.playerState ?? 0);
  // After a walk the player stands (MOVING) and is still active; without one the live state is kept as it is.
  const playerState = steps > 0 ? ((ps & ~0xff) | BASE_MOVING) : ps;
  const sim = {
    ...game,
    actingPlayer: {
      ...(game.actingPlayer as object), ...base, playerId: attackerId, playerAction: 'blitzMove', currentMove, standingUp,
      goingForIt: steps > 0 ? currentMove >= ma : base.goingForIt === true,
      hasMoved: base.hasMoved || steps > 0,
    },
    fieldModel: {
      ...game.fieldModel,
      playerDataArray: (game.fieldModel?.playerDataArray ?? []).map((d) => (d.playerId === attackerId ? { ...d, playerState } : d)),
    },
  } as unknown as GameJson;
  return blitzBlockMoveVerdict(sim, attackerId) === 'allowed';
}

/** The most squares a Blitz approach may take and still leave the block its square (−1 = not even a block from
 *  here). Diagnostics and tests only: the pather reserves the square inside its own search (reserveForBlock). The
 *  scan does not stop at the first refusal: the per-step verdict is not monotonic (a step count can land on the rush
 *  prompt while a longer walk, in rush territory, is allowed). */
export function blitzMaxApproachSteps(game: GameJson | null | undefined, attackerId: string): number {
  let n = -1;
  for (let steps = 0; steps <= 40; steps++) if (blitzBlockFitsAfterSteps(game, attackerId, steps)) n = steps;
  return n;
}

/** Upstream PlayerState.isPinned (rooted by a failed Take Root, or chomped): the player cannot leave its square. */
export function playerPinned(game: GameJson, playerId: string): boolean {
  const ps = Number(findPlayer(game, playerId)?.playerState ?? 0);
  return (ps & (FLAG_ROOTED | FLAG_CHOMPED)) !== 0;
}

/** Shared Jump/Pogo/Leap capability gate. Ordinary Jump needs an adjacent prone/stunned player; the canLeap
 *  property granted by Leap and Pogo removes that adjacency requirement. Ball & Chain cancels the property and
 *  cannot elect a chosen jump. This is intentionally phase-agnostic: fresh activation and live movement consume
 *  the same truth instead of letting each view re-derive it. */
export function jumpCapabilityAvailable(game: GameJson, playerId: string): boolean {
  return !movesRandomly(game, playerId)
    && (canLeap(game, playerId) || hasAdjacentProneOrStunned(game, playerId));
}

/** A fresh Jump-family activation is a Move declaration with `leaping:true`. The surrounding action builder owns
 *  turn/seat/declare-state gating; this helper owns the player's authoritative activatable stance and capability. */
export function jumpActivationAvailable(game: GameJson, playerId: string): boolean {
  const player = findPlayer(game, playerId);
  const ps = Number(player?.playerState ?? 0);
  const base = baseState(ps);
  return !!player && !!(ps & FLAG_ACTIVE) && (base === BASE_STANDING || base === BASE_PRONE)
    && !(ps & (FLAG_ROOTED | FLAG_CHOMPED)) // owner 11-03: a pinned player has no move to jump with (isAbleToMove)
    && jumpCapabilityAvailable(game, playerId);
}

/** Display hierarchy follows the strongest capability name. `Pogo Stick` is legacy roster spelling but presents
 *  as Pogo. The returned label is presentation-only; all three choices use the same Jump wire contract. */
export function jumpVerbForPlayer(game: GameJson, playerId: string): 'Pogo' | 'Leap' | 'Jump' {
  if (hasSkill(game, playerId, 'Pogo') || hasSkill(game, playerId, 'Pogo Stick')) return 'Pogo';
  if (hasSkill(game, playerId, 'Leap')) return 'Leap';
  return 'Jump';
}

/** One action projection shared by Modern, Classic, the store sender and the Move rail. Fresh selection declares
 *  Move already in jump mode; live movement toggles the server-echoed leaping flag on the current action. */
export function jumpActionOffer(
  game: GameJson,
  playerId: string,
  phase: 'activation' | 'movement',
): CoachAction | null {
  const available = phase === 'activation'
    ? jumpActivationAvailable(game, playerId)
    : jumpAvailable(game, playerId);
  if (!available) return null;
  const verb = jumpVerbForPlayer(game, playerId);
  const leaping = phase === 'movement'
    && !!(game.actingPlayer as { leaping?: boolean } | undefined)?.leaping;
  return {
    action: 'jump',
    label: leaping ? t('hud.actions.text.donTVerb', { verb }) : verb,
    kind: 'declare',
    enabled: true,
  };
}

/** #431 (S6 substrate): the OtB frame's jump inputs, read from the acting mover.
 *  PassBlockLogicModule.actionContext:127-140 — JUMP iff isJumpAvailableAsNextMove(game, acting, false);
 *  BOUNDING_LEAP via LogicModule.isBoundingLeapAvailable:570-577 = jump available && an UNUSED skill with
 *  canIgnoreJumpModifiers (sole grantor BoundingLeap.java:24). Mode gating (passBlock-only, !leaping) stays
 *  in OnTheBallController. */
export function onTheBallReactionAvailability(game: GameJson): { jumpAvailable: boolean; boundingLeapSkill: string | null } {
  const actingId = String((game.actingPlayer as { playerId?: string | null } | undefined)?.playerId ?? '');
  if (!actingId) return { jumpAvailable: false, boundingLeapSkill: null };
  const jump = jumpAvailable(game, actingId);
  return {
    jumpAvailable: jump,
    boundingLeapSkill: jump && hasUnusedSkillNamed(game, actingId, 'Bounding Leap') ? data('Bounding Leap') : null,
  };
}

/** S6: the upstream ordinary-movement states whose actionContext admits BOUNDING_LEAP (BB2025).
 *  MoveLogicModule.actionContext:413-421 — inherited by BlitzLogicModule:21, mixed/PutridRegurgitation-
 *  BlitzLogicModule (extends Blitz), ThrowTeamMateLogicModule:19, bb2020/KickTeamMateLikeThrowLogicModule:19;
 *  own blocks: bb2025/FoulLogicModule:173-175, bb2025/HandOverLogicModule:110-113, bb2025/PassLogicModule
 *  :202-205, bb2025/PuntLogicModule:135-138, PassBlockLogicModule:132-135. GAZE_MOVE (bb2025 module extends
 *  GazeLogicModule, no Jump/BL) and KICKOFF_RETURN (never Jump/BL, drift-guard pinned) stay out. */
export const BOUNDING_LEAP_STATES: ReadonlySet<string> = new Set([
  'MOVE', 'BLITZ', 'PUTRID_REGURGITATION_BLITZ', 'THROW_TEAM_MATE', 'KICK_TEAM_MATE',
  'FOUL', 'HAND_OVER', 'PASS', 'PUNT', 'PASS_BLOCK',
]);

/** S6: Bounding Leap offer on the ordinary-movement rails. Availability is the #431 helper VERBATIM
 *  (never a re-derived Jump predicate); !leaping mirrors every upstream site's isJumping() else-branch. */
export function boundingLeapOffer(game: GameJson, ctx: ClientStateContext): string | null {
  if (!BOUNDING_LEAP_STATES.has(deriveClientState(game, ctx))) return null;
  if ((game.actingPlayer as { leaping?: boolean } | undefined)?.leaping) return null;
  return onTheBallReactionAvailability(game).boundingLeapSkill;
}

/** Owner o66r #6/#12: is there ANY DOWN (prone/stunned) enemy on the pitch that `playerId` could foul? The FOUL
 *  declare must NOT require the victim be ADJACENT (that blocked walk-to-foul — e.g. Rogbut after a pickup) — the
 *  player declares Foul, WALKS to a down enemy (foulMove reach), then boots it. The router still gates the actual
 *  clientFoul on adjacency at target-click; the server validates. (Per owner: strip all foul-declare logic beyond
 *  "a down enemy exists to walk to".) */
export function hasDownEnemy(game: GameJson, playerId: string): boolean {
  const iAmHome = playerSideIsHome(game, playerId);
  if (iAmHome === null) return false;
  return ((game.fieldModel?.playerDataArray ?? []) as PlayerDataLike[]).some((p) => {
    const base = baseState(p.playerState);
    if (base !== BASE_PRONE && base !== BASE_STUNNED) return false;
    const side = playerSideIsHome(game, p.playerId);
    return side !== null && side !== iAmHome;
  });
}

/** A.5 HAND-OFF — own standing teammates adjacent to `playerId` (the ball carrier): the legal hand-off catchers
 *  (rules gate; server validates clientHandOver). Exported for the router's HAND_OVER target click. */
export function adjacentOwnTeammateIds(game: GameJson, playerId: string, from?: [number, number] | null): string[] {
  const me = findPlayer(game, playerId);
  // Owner 10-15 (hand-off at destination): `from` measures adjacency from a planned square instead of the player's own.
  const myPos = from ? [from[0], from[1]] as [number, number] : normSquare(me?.playerCoordinate);
  const iAmHome = playerSideIsHome(game, playerId);
  if (!myPos || iAmHome === null) return [];
  const out: string[] = [];
  for (const p of (game.fieldModel?.playerDataArray ?? []) as PlayerDataLike[]) {
    if (p.playerId === playerId || baseState(p.playerState) !== BASE_STANDING) continue;
    if (playerSideIsHome(game, p.playerId) !== iAmHome) continue; // my side only
    const pos = normSquare(p.playerCoordinate);
    if (pos && chebyshev(myPos, pos) === 1) out.push(p.playerId);
  }
  return out;
}

/** Audit 11-12: the player's race, as upstream Player.getRace() (RosterPlayer.java:409 = its roster position's race). */
function playerRace(game: GameJson, playerId: string): string | null {
  for (const team of [game.teamHome, game.teamAway] as { playerArray?: { playerId: string; positionId?: string | number }[]; roster?: { positionArray?: { positionId?: string | number; race?: string }[] } }[]) {
    const player = (team?.playerArray ?? []).find((p) => p.playerId === playerId);
    if (!player) continue;
    const position = (team.roster?.positionArray ?? []).find((pos) => String(pos.positionId) === String(player.positionId));
    return position?.race != null ? String(position.race) : null;
  }
  return null;
}

/** Audit 11-12: a thrower who failed Animosity (actingPlayer.sufferingAnimosity) may only pass / hand off to a player of
 *  the same race (upstream bb2025 HandOverLogicModule.canPlayerGetHandOver, PassLogicModule.canPlayerGetPass:
 *  `!actingPlayer.isSufferingAnimosity() || actingPlayer.getRace().equals(catcher.getRace())`). The server does NOT
 *  refuse another race: its next pass sequence just rolls Animosity again (bb2025 AnimosityBehaviour:48-79,
 *  StepEndPassing:196-201) - a second roll the rules do not give. Unknown race = refused (fail closed for a send). */
export function animosityAllowsCatcher(game: GameJson, throwerId: string, catcherId: string): boolean {
  const acting = game.actingPlayer as { playerId?: string | null; sufferingAnimosity?: boolean } | undefined;
  if (String(acting?.playerId ?? '') !== throwerId || acting?.sufferingAnimosity !== true) return true;
  const mine = playerRace(game, throwerId);
  return mine != null && mine === playerRace(game, catcherId);
}

/** Audit 11-12: upstream bb2025 HandOverLogicModule.canPlayerGetHandOver (+ handOver: UtilPlayer.hasBall is the
 *  state's own gate): the catcher is adjacent, has tackle zones, passes the Animosity race check, and is a team-mate -
 *  or anyone during the HAND_OVER action itself (`|| playerAction == HAND_OVER`). The server checks only adjacency
 *  (bb2025 StepHandOver:23). The send backstop for every hand-off path. */
export function handOffCatcherAllowed(game: GameJson, throwerId: string, catcherId: string): boolean {
  if (throwerId === catcherId) return false;
  // Audit review 11-12 (P1): HandOverLogicModule.handOver:78-85 sends only while UtilPlayer.hasBall(thrower) - in play,
  // not moving, on the thrower's square. The server moves the ball to an adjacent catcher without checking possession
  // (bb2025 StepHandOver:76-88). Declaring Hand-off before the pick-up stays legal (the declaration does not read this).
  if (!isBallCarrier(game, throwerId)) return false;
  const thrower = normSquare(findPlayer(game, throwerId)?.playerCoordinate);
  const catcher = findPlayer(game, catcherId);
  const at = normSquare(catcher?.playerCoordinate);
  if (!thrower || !at || chebyshev(thrower, at) !== 1 || !stateHasTacklezones(catcher?.playerState)) return false;
  if (!animosityAllowsCatcher(game, throwerId, catcherId)) return false;
  const action = String((game.actingPlayer as { playerAction?: string | null } | undefined)?.playerAction ?? '');
  const sameSide = playerSideIsHome(game, throwerId) === playerSideIsHome(game, catcherId);
  return sameSide || action === 'handOver';
}

/** Grantors of NamedProperties.canBeThrown in BB2025 (skill/bb2025/RightStuff.java:22; Player.canBeThrown:435-438). */
const CAN_BE_THROWN_SKILLS = ['Right Stuff'];

/** Audit round 2: the game's rules version (gameOptions `rulesVersion`, as coachGameHistory / kickoffMiniPhases read it),
 *  upper-cased; '' when absent. The audit's ruleset-specific restrictions apply only to the version upstream applies
 *  them in; an absent / unknown version keeps the pre-audit behaviour (no restriction added). */
function rulesVersionOf(game: GameJson): string {
  const value = (game.gameOptions?.gameOptionArray ?? []).find((option) => option?.gameOptionId === 'rulesVersion')?.gameOptionValue;
  return typeof value === 'string' ? value.toUpperCase() : '';
}

/** Audit round 2: the per-ruleset half of `TtmMechanic.canBeThrown` / `canBeKicked` for a team-mate who carries Right
 *  Stuff (the team and on-pitch halves are shared):
 *   BB2025 (`mechanics/bb2025/TtmMechanic.java:38-51`): not pinned (Rooted or Chomped).
 *   BB2020 (`mechanics/bb2020/TtmMechanic.java:39-53`): not Rooted; Right Stuff is `canBeThrownIfStrengthIs3orLess`
 *     (`skill/bb2020/RightStuff.java:32`, `Player.canBeThrown:435-438`); to be KICKED also STANDING.
 *   anything else (BB2016, absent): no added condition (pre-audit behaviour; BB2016's shape differs - follow-up F0-1). */
function throwMateRulesetAllows(game: GameJson, mateId: string, kicked: boolean): boolean {
  const version = rulesVersionOf(game);
  const ps = Number(findPlayer(game, mateId)?.playerState ?? 0);
  if (version === 'BB2025') return !playerPinned(game, mateId);
  if (version === 'BB2020') {
    const roster = findRosterPlayer(game, mateId);
    if ((ps & FLAG_ROOTED) !== 0 || !roster || effectiveStat(roster, 'ST') > 3) return false;
    return !kicked || baseState(ps) === BASE_STANDING;
  }
  return true;
}

/** Audit 11-12: upstream ThrowTeamMateLogicModule.canBeThrown:90-100 (TTM, and the bb2020 KTM-like-throw module's
 *  twin): the thrown player canBeThrown (Right Stuff), is not pinned, is on the acting team (bb2025
 *  TtmMechanic.canBeThrown:38-43 / canBeKicked:46-51), and is ADJACENT to the thrower. The server checks none of it
 *  (bb2025 StepInitThrowTeamMate:76-96 takes any thrownPlayerId) - the send backstop for every pick-up path. */
export function throwMateCanPickUp(game: GameJson, throwerId: string, mateId: string): boolean {
  const thrower = normSquare(findPlayer(game, throwerId)?.playerCoordinate);
  const mate = normSquare(findPlayer(game, mateId)?.playerCoordinate);
  if (!thrower || !mate || chebyshev(thrower, mate) !== 1) return false;
  return throwMateEligible(game, throwerId, mateId);
}

/** throwMateCanPickUp without the adjacency: whether this team-mate can be thrown / kicked at all, read before a walk. */
export function throwMateEligible(game: GameJson, throwerId: string, mateId: string): boolean {
  if (throwerId === mateId) return false;
  const side = playerSideIsHome(game, throwerId);
  if (side === null || playerSideIsHome(game, mateId) !== side) return false;
  const kicked = String((game.actingPlayer as { playerAction?: string | null } | undefined)?.playerAction ?? '').startsWith('kickTeamMate');
  return CAN_BE_THROWN_SKILLS.some((s) => hasSkill(game, mateId, s)) && throwMateRulesetAllows(game, mateId, kicked);
}

/** Owner 10-15 (hand-off at destination): the teammates a walk-then-hand-off may target from `from` (default: the
 *  player's square) - adjacent, standing, and still exerting tackle zones (not Confused / Hypnotized), the same
 *  eligibility the destination Hand-off card arms on. Arming and the arrival re-check share it. */
export function handOffReceiverIdsFrom(game: GameJson, playerId: string, from?: [number, number] | null): string[] {
  const states = new Map(((game.fieldModel?.playerDataArray ?? []) as PlayerDataLike[]).map((p) => [p.playerId, p.playerState]));
  return adjacentOwnTeammateIds(game, playerId, from).filter((id) => exertsTacklezone(states.get(id)));
}

/** HIGH_KICK server floor mirrors `HighKickLogicModule.isPlayerSelectable` (:68-76): ACTIVE + acting team.
 *  The acting team is keyed by `homePlaying`, not upstream's literal `getTeamHome()`; that rejects every AWAY nominee.
 *  Local eligibility restores that bit's standing-on-pitch meaning, minus opposing tackle zones exactly as
 *  bb2025 `SetupMechanic.pinPlayersInTacklezones` (:135-148). */
export function highKickNomineeIds(
  game: GameJson,
  serverRestoresWisdomActive: boolean = serverRestoresDwarfenWisdomActive(activeGameServerVersion()),
): string[] {
  const actingSide = !!(game as { homePlaying?: boolean }).homePlaying;
  const out: string[] = [];
  for (const p of (game.fieldModel?.playerDataArray ?? []) as PlayerDataLike[]) {
    if (playerSideIsHome(game, p.playerId) !== actingSide) continue; // acting-side team only
    const serverOffered = ((p.playerState ?? 0) & FLAG_ACTIVE) !== 0; // isActive()
    const square = highKickPitchSquare(p.playerCoordinate);
    /*
     * OWNER-RULED CLIENT-SIDE DIVERGENCE (2026-08-17): upstream StepDwarfenWisdom.leave() never restores
     * cleared ACTIVE bits; union local eligibility with the server-sent set. See
     * ../docs/artifact-orchestration/upstream-contribution-candidates.md (08-17).
     * Yularen 2026-07-12 (no client TZ gate) is superseded for LOCAL only; the server floor is never TZ-filtered.
     * Upstream PR #338 fixes leave(): on a server that carries it (serverVersionGate
     * DWARFEN_WISDOM_REACTIVATES_MIN_SERVER_VERSION) the server's ACTIVE set is the whole answer again.
     */
    if (serverRestoresWisdomActive) {
      if (serverOffered) out.push(p.playerId);
      continue;
    }
    const locallyEligible = square !== null
      && baseState(p.playerState) === BASE_STANDING
      && tzPlayersAdjacent(game, square, !actingSide).length === 0;
    if (serverOffered || locallyEligible) out.push(p.playerId);
  }
  return out;
}

function highKickPitchSquare(coordinate: unknown): [number, number] | null {
  const square = normSquare(coordinate);
  if (!square || square[0] < 0 || square[0] >= PITCH_COLS_A || square[1] < 0 || square[1] >= PITCH_ROWS_A) return null;
  return square;
}

/**
 * EFFECTIVE MA for the movement budgets — `Player.getMovementWithModifiers()` (Player.java:229-231), i.e. the
 * base roster MA plus every `temporaryModifiersMap` MA modifier, clamped by the ruleset limit. Greasy Cleats'
 * temporary -1 must shrink the offer budget; the base roster stat itself is never mutated. NaN when the player
 * is unknown, so the existing `Number.isFinite` guards still fire.
 */
function playerMovement(game: GameJson, playerId: string): number {
  const player = findRosterPlayer(game, playerId);
  return player ? effectiveMovement(player) : Number.NaN;
}

/** True if `playerId` carries `skill` (name-normalized: lowercase, alpha-only). "No Hands" → "nohands". */
export function hasSkill(game: GameJson, playerId: string, skill: string): boolean {
  const norm = skill.toLowerCase().replace(/[^a-z]/g, '');
  return findSkillArray(game, playerId).some((s) => s.toLowerCase().replace(/[^a-z]/g, '') === norm);
}

/** Mirror the server properties `NamedProperties.preventRegularPassAction` and
 *  `NamedProperties.preventRegularHandOverAction`, checked by `LogicModule.isPassActionAvailable`
 *  (`LogicModule.java:375-383`, property check at :382) and `isHandOverActionAvailable`
 *  (`LogicModule.java:397-405`, property check at :404). `UtilPlayer.isBallAvailable` (`UtilPlayer.java:505-511`)
 *  and `hasBall` (:512-518) carry NO property clause: upstream's No Ball / No Hands exclusion in those two action
 *  predicates is entirely the direct property clauses at `LogicModule.java:382` and :404, exactly what this set
 *  mirrors. The properties share the same grantors today: BB2025 `BallAndChain.java:27-28`, BB2025
 *  `NoBall.java:26-27`, mixed `MyBall.java:20-21`, and bb2020 `NoHands.java:26-27` (bb2016 `NoHands.java`
 *  likewise). No Hands is out of the BB2025 collection but already live in this name-modelled client, so it belongs
 *  in the single property mirror. Maintain this list by re-running a bare grep for both property names; if a future
 *  skill registers only one property, split this into separate grantor sets and helpers. */
const PREVENT_REGULAR_PASS_OR_HAND_OVER_SKILLS = ['My Ball', 'Ball and Chain', 'No Ball', 'No Hands'];
function preventsRegularPassOrHandOver(game: GameJson, playerId: string): boolean {
  return PREVENT_REGULAR_PASS_OR_HAND_OVER_SKILLS.some((s) => hasSkill(game, playerId, s));
}

// Recover-block grantors — bb2025 `BallAndChain.java:29-30` is the SOLE grantor of BOTH properties (bare-property
// grep). Kept as two named sets to mirror the DISTINCT upstream properties: if a future skill registers only one,
// the gate splits without touching call sites. Eye-gouge Recover has NO property guard (LogicModule:670-675).
const PREVENT_RECOVER_FROM_CONFUSION_SKILLS = ['Ball and Chain']; // NamedProperties.preventRecoverFromConcusionAction
const PREVENT_RECOVER_FROM_GAZE_SKILLS = ['Ball and Chain']; // NamedProperties.preventRecoverFromGazeAction
function preventsRecoverFromConfusion(game: GameJson, playerId: string): boolean {
  return PREVENT_RECOVER_FROM_CONFUSION_SKILLS.some((s) => hasSkill(game, playerId, s));
}
function preventsRecoverFromGaze(game: GameJson, playerId: string): boolean {
  return PREVENT_RECOVER_FROM_GAZE_SKILLS.some((s) => hasSkill(game, playerId, s));
}

/** Hail Mary Pass is the sole `canPassToAnySquare` grantor. */
const CAN_PASS_TO_ANY_SQUARE_SKILLS = ['Hail Mary Pass'];
function canPassToAnySquare(game: GameJson, playerId: string): boolean {
  return CAN_PASS_TO_ANY_SQUARE_SKILLS.some((s) => hasSkill(game, playerId, s));
}

/** BB2025 Punt property mirrors. `Punt.java:13-20` is the sole `canPunt` grantor; `NoBall.java:18-29`
 *  names the sole `preventPuntAction` grantor exactly "No Ball". Keep these as capabilities, not inline names. */
const CAN_PUNT_SKILLS = ['Punt'];
const PREVENT_PUNT_ACTION_SKILLS = ['No Ball'];
function canPunt(game: GameJson, playerId: string): boolean {
  return CAN_PUNT_SKILLS.some((s) => hasSkill(game, playerId, s));
}
function preventsPuntAction(game: GameJson, playerId: string): boolean {
  return PREVENT_PUNT_ACTION_SKILLS.some((s) => hasSkill(game, playerId, s));
}

function gameOptionEnabled(game: GameJson, optionId: string): boolean {
  const value = game.gameOptions?.gameOptionArray?.find((option) => option.gameOptionId === optionId)?.gameOptionValue;
  return value === 'true' || value === '1';
}

/** A boolean game option read as upstream's `UtilGameOption.isOptionEnabled` (`option/UtilGameOption.java:11-17`):
 *  `getOptionWithDefault`, so an option the server did not send takes its factory default. */
function gameOptionEnabledWithDefault(game: GameJson, optionId: string, defaultValue: boolean): boolean {
  const value = game.gameOptions?.gameOptionArray?.find((option) => option.gameOptionId === optionId)?.gameOptionValue;
  if (value == null || value === '') return defaultValue;
  return value === 'true' || value === '1';
}

/** F2-1 FORGO: bb2025 `SelectLogicModule.actionContext:365-368` offers FORGO when
 *  `UtilGameOption.isOptionEnabled(game, ENABLE_STALLING_CHECK) && !playerState.isProneOrStunned()`. The option's wire
 *  id is `enableStallingCheck` (`option/GameOptionId.java:81`) and its default is TRUE (`GameOptionFactory.java:286-289`),
 *  so a game that does not list it (every FUMBBL BB2025 capture in fixtures/) has it on. BB2025 only: the mixed
 *  `SelectLogicModule` used by BB2020 / BB2016 has no FORGO, and a game without a rulesVersion is BB2016 upstream
 *  (`model/GameOptions.java:194-196`). The caller supplies the Select menu's own gate (an active player of the acting
 *  side, not already acting). */
export function forgoAvailable(game: GameJson, playerId: string): boolean {
  if (rulesVersionOf(game) !== 'BB2025') return false;
  if (!gameOptionEnabledWithDefault(game, 'enableStallingCheck', true)) return false;
  const p = findPlayer(game, playerId);
  if (!p) return false;
  const base = baseState(p.playerState ?? 0);
  return base !== BASE_PRONE && base !== BASE_STUNNED; // PlayerState.isProneOrStunned
}

/** The player stands on the ball's square while the ball is in play and at rest: the ball carrier. */
function holdsBall(game: GameJson, playerId: string): boolean {
  const fm = game.fieldModel as { ballInPlay?: boolean; ballMoving?: boolean; ballCoordinate?: unknown } | undefined;
  if (!fm?.ballInPlay || fm.ballMoving) return false;
  const ball = normSquare(fm.ballCoordinate);
  const pos = normSquare(findPlayer(game, playerId)?.playerCoordinate);
  return !!ball && !!pos && ball[0] === pos[0] && ball[1] === pos[1];
}

// ── Squig Rage (upstream PR christerk/ffb#369, unmerged; spec docs/artifact-orchestration/spec-squig-rage-2026-12-01.md).
// Every predicate below keys off a player whose SERVER-SENT skills hold the trait (or the server's squigRage action /
// awaiting flag), so a server without the skill (FUMBBL 3.4.0, our fork jar) never reaches a new path (spec §6).
// Grantor sets mirror the properties by name, like the rest of this file: requiresRageRollBeforeDeclaringAction is
// registered only by bb2025/SquigRage.java ("Squig Rage", a negative trait); preventsRageRollOfNearbyTeamMates only by
// bb2025/SquigRestraint.java ("Squig Restraint").
const SQUIG_RAGE_SKILLS = ['Squig Rage'];
const SQUIG_RESTRAINT_SKILLS = ['Squig Restraint'];
const SQUIG_RESTRAINT_RANGE = 3; // SquigRageService.RESTRAINT_RANGE
// TurnMode.checkNegatraits(): REGULAR, BLITZ and BETWEEN_TURNS (TurnMode.java:10,12,21).
const SQUIG_NEGATRAIT_TURN_MODES = new Set(['regular', 'blitz', 'betweenTurns']);
const squigNorm = (s: string) => s.toLowerCase().replace(/[^a-z]/g, '');

interface SquigActingJson {
  playerId?: string | null; playerAction?: string | null; usedSkills?: unknown[];
  awaitingActionDeclaration?: boolean; mustCompleteAction?: boolean;
  hasMoved?: boolean; hasFouled?: boolean; hasBlocked?: boolean; hasPassed?: boolean;
  hasTriggeredEffect?: boolean; forgone?: boolean;
}
function squigActing(game: GameJson): SquigActingJson {
  return (game.actingPlayer ?? {}) as SquigActingJson;
}
function isSquigRageName(skill: unknown): boolean {
  return SQUIG_RAGE_SKILLS.some((g) => squigNorm(String(skill)) === squigNorm(g));
}
function actingUsedSquigRage(acting: SquigActingJson): boolean {
  return (acting.usedSkills ?? []).some(isSquigRageName);
}

/** The player carries Squig Rage (server-sent skills). */
export function hasSquigRage(game: GameJson, playerId: string): boolean {
  return !!playerId && SQUIG_RAGE_SKILLS.some((s) => hasSkill(game, playerId, s));
}

function onPitch(c: [number, number] | null): c is [number, number] {
  return !!c && c[0] >= 0 && c[0] <= 25 && c[1] >= 0 && c[1] <= 14; // FieldCoordinateBounds.FIELD
}

/** SquigRageService.isRestrained: a STANDING (STANDING / MOVING / BLOCKED, PlayerState.isStanding) team-mate with
 *  Squig Restraint within 3 squares (Chebyshev; UtilPlayer.findStandingPlayers excludes the player's own square).
 *  An off-pitch player is never restrained. */
export function squigRestrained(game: GameJson, playerId: string): boolean {
  const pos = normSquare(findPlayer(game, playerId)?.playerCoordinate);
  const side = playerSideIsHome(game, playerId);
  if (!onPitch(pos) || side === null) return false;
  for (const other of (game.fieldModel?.playerDataArray ?? []) as PlayerDataLike[]) {
    if (other.playerId === playerId || playerSideIsHome(game, other.playerId) !== side) continue;
    const at = normSquare(other.playerCoordinate);
    if (!onPitch(at) || chebyshev(pos, at) > SQUIG_RESTRAINT_RANGE) continue;
    const b = baseState(other.playerState);
    if (b !== BASE_STANDING && b !== BASE_MOVING && b !== BASE_BLOCKED) continue;
    if (SQUIG_RESTRAINT_SKILLS.some((s) => hasSkill(game, other.playerId, s))) return true;
  }
  return false;
}

/** SquigRageService.requiresRoll: the trait, a negatrait turn mode, not restrained, and for the acting player the
 *  trait not yet used this activation with no action other than squigRage declared. Presentation only: the server
 *  re-checks on every declare (StepInitSelecting.java:144). */
export function squigRollRequired(game: GameJson | null | undefined, playerId: string): boolean {
  if (!game || !hasSquigRage(game, playerId)) return false;
  if (!SQUIG_NEGATRAIT_TURN_MODES.has(String(game.turnMode ?? ''))) return false;
  const acting = squigActing(game);
  if (String(acting.playerId ?? '') === playerId) {
    if (actingUsedSquigRage(acting)) return false;
    const action = acting.playerAction ?? null;
    if (action && action !== 'squigRage') return false;
  }
  return !squigRestrained(game, playerId);
}

/** SquigRageService.isAwaitingActionDeclaration: the acting player rolled (trait used), its action is still squigRage
 *  and the server set awaitingActionDeclaration. Sol P1-1: this server-derived state alone authorizes the declaration
 *  menu; a Pro use (also in usedSkills, bb2025 RollMechanic) must not veto it. */
export function squigAwaitingDeclaration(game: GameJson | null | undefined): boolean {
  if (!game) return false;
  const acting = squigActing(game);
  return !!acting.playerId && acting.playerAction === 'squigRage' && acting.awaitingActionDeclaration === true
    && actingUsedSquigRage(acting);
}

/** SquigRageService.isActivationBlocked: another player may not be activated while the Squig awaits a declaration. */
export function squigActivationBlocks(game: GameJson | null | undefined, playerId: string): boolean {
  if (!game || !playerId) return false;
  return String(squigActing(game).playerId ?? '') !== playerId && squigAwaitingDeclaration(game);
}

/** SquigRageService.isBlockForced (mustCompleteAction && action BLOCK && !hasBlocked), narrowed to an acting player
 *  carrying the trait so no other mustCompleteAction path changes (spec §6). Pure model: released by the echo. */
export function squigBlockForced(game: GameJson | null | undefined): boolean {
  if (!game) return false;
  const acting = squigActing(game);
  const id = String(acting.playerId ?? '');
  return !!id && acting.mustCompleteAction === true && acting.playerAction === 'block' && acting.hasBlocked !== true
    && hasSquigRage(game, id);
}

/** ActingPlayer.hasActedIgnoring(Squig Rage) (SquigRageService.hasActedApartFromRoll). */
function squigHasActedApartFromRoll(acting: SquigActingJson): boolean {
  return !!(acting.hasMoved || acting.hasFouled || acting.hasBlocked || acting.hasPassed || acting.hasTriggeredEffect
    || acting.forgone || (acting.usedSkills ?? []).some((s) => !isSquigRageName(s)));
}

/** SquigRageService.canChangeDeclaredAction: rolled, a declared action other than squigRage, not forced, and nothing
 *  done apart from the roll (hasActedIgnoring; a Pro use counts, as upstream). */
export function squigChangeActionAvailable(game: GameJson | null | undefined): boolean {
  if (!game) return false;
  const acting = squigActing(game);
  const id = String(acting.playerId ?? '');
  const action = acting.playerAction ?? null;
  return !!id && hasSquigRage(game, id) && !!action && action !== 'squigRage' && actingUsedSquigRage(acting)
    && acting.mustCompleteAction !== true && !squigHasActedApartFromRoll(acting);
}

/** Client states whose upstream logic module supports Change action (MoveLogicModule and AbstractBlockLogicModule
 *  descendants, bb2025 Bomb / ThrowKeg, mixed ThenIStartedBlastin; PR #369 `supportsChangeAction`), narrowed to the
 *  states a server step accepts the withdrawal in (StepInitSelecting, StepSelectBlitzTarget, StepInitPunt,
 *  StepThenIStartedBlastin). Synchronous multi-block, gaze-target selection and Furious Outburst stay out. */
export const SQUIG_CHANGE_ACTION_STATES: ReadonlySet<string> = new Set([
  'MOVE', 'BLITZ', 'SELECT_BLITZ_TARGET', 'FOUL', 'PASS', 'HAND_OVER', 'GAZE', 'GAZE_MOVE', 'PUNT',
  'THROW_TEAM_MATE', 'KICK_TEAM_MATE', 'KICK_EM_BLITZ', 'PUTRID_REGURGITATION_BLITZ',
  'BLOCK', 'KICK_EM_BLOCK', 'BOMB', 'THROW_KEG', 'THEN_I_STARTED_BLASTIN',
]);

/** Upstream "Change action" (ClientStateAwt menuItems, key 6): re-sends acting(player, SQUIG_RAGE) (LogicModule.perform). */
function squigChangeActionRow(): CoachAction {
  return {
    action: 'squigRage', get label() { return t('hud.actions.text.changeAction'); }, kind: 'declare', enabled: true,
    ffbAction: 'CHANGE_ACTION',
  };
}

/** Owner 12-03 ("put a notice on the client that Squig Rage is still undergoing testing"): either roster fields a
 *  player whose server-sent skills hold Squig Rage. Server-derived (a server without the skill never sends it). */
export function rosterHasSquigRage(game: GameJson | null | undefined): boolean {
  if (!game) return false;
  return [...(game.teamHome?.playerArray ?? []), ...(game.teamAway?.playerArray ?? [])]
    .some((pl) => hasSquigRage(game, String((pl as { playerId?: unknown }).playerId ?? '')));
}

/** FFB 3.5.0 (upstream #379, StepSelectBlitzTarget.executeStep): while the declared Blitz may still be changed, a
 *  self-target during target selection is NOT a cancel - DeclaredActionChange.returnToActionSelection withdraws the
 *  Blitz (refunded), keeps the Squig activated and awaiting a declaration, hides the dialog and pushes a new Select.
 *  No confirmEndAction follows. Pure model; the server re-checks canChange itself. */
export function squigBlitzTargetSelfClickReturns(game: GameJson | null | undefined): boolean {
  return !!game && String(game.turnMode ?? '') === 'selectBlitzTarget' && squigChangeActionAvailable(game);
}

/** Why a clientActingPlayer must not leave for Squig Rage (null = no Squig Rage objection). The wire-boundary check
 *  behind the store's seams; the server would silently skip every one of these (spec S-3, S-5, S-6). */
export type SquigRefusal =
  | { kind: 'forcedBlock'; playerId: string }
  | { kind: 'rollFirst'; playerId: string }
  | { kind: 'awaiting'; playerId: string }
  | { kind: 'noChange'; playerId: string };
export function squigActingPlayerRefusal(
  game: GameJson | null | undefined,
  playerId: string | null | undefined,
  playerAction: string | null | undefined,
): SquigRefusal | null {
  if (!game) return null;
  const actingId = String(squigActing(game).playerId ?? '');
  if (squigBlockForced(game)) return { kind: 'forcedBlock', playerId: actingId };
  if (!playerId) return null;
  if (squigActivationBlocks(game, playerId)) return { kind: 'awaiting', playerId: actingId };
  if (playerAction === 'squigRage') {
    if (squigRollRequired(game, playerId)) return null;
    if (actingId === playerId && squigChangeActionAvailable(game)) return null;
    return hasSquigRage(game, playerId) ? { kind: 'noChange', playerId } : null;
  }
  if (squigRollRequired(game, playerId)) return { kind: 'rollFirst', playerId };
  return null;
}

const SQUIG_FORCED_END_TURN_MODES = new Set(['regular', 'blitz']);
/** Squig Rage: the refusal for ANY outbound command (null = no objection). One pure predicate shared by the store's
 *  sendCommand backstop and the rail shadow (so its diagnostics agree with what the client actually refuses):
 *  clientActingPlayer per squigActingPlayerRefusal; End Turn (regular / blitz) and a walk during the forced Block. */
export function squigOutboundCommandRefusal(
  game: GameJson | null | undefined,
  command: Readonly<Record<string, unknown>>,
): SquigRefusal | null {
  if (!game) return null;
  const id = String(command.netCommandId ?? '');
  if (id === 'clientActingPlayer') {
    return squigActingPlayerRefusal(game, command.playerId == null ? null : String(command.playerId),
      command.playerAction == null ? null : String(command.playerAction));
  }
  if (!squigBlockForced(game)) return null;
  const actingId = String(squigActing(game).playerId ?? '');
  if (id === 'clientEndTurn' && SQUIG_FORCED_END_TURN_MODES.has(String(command.turnMode ?? game.turnMode ?? ''))) {
    return { kind: 'forcedBlock', playerId: actingId };
  }
  if (id === 'clientMove' || id === 'clientBlitzMove') return { kind: 'forcedBlock', playerId: actingId };
  return null;
}

/** The user-facing text for a refusal (the forced-block copy doubles as the persistent banner, Q9). */
export function squigRefusalText(game: GameJson, refusal: SquigRefusal): string {
  const p0 = squigPlayerName(game, refusal.playerId);
  switch (refusal.kind) {
    case 'forcedBlock': return t('hud.squigRage.mustBlock', { p0 });
    case 'rollFirst': return t('hud.squigRage.rollFirst');
    case 'awaiting': return t('hud.squigRage.declareOrEndFirst', { p0 });
    default: return t('hud.squigRage.cannotChange', { p0 });
  }
}

function squigPlayerName(game: GameJson, playerId: string): string {
  return String((findRosterPlayer(game, playerId) as { playerName?: string } | undefined)?.playerName ?? playerId);
}

/** Law 10d: fresh declares are legal only before the acting player has activation progress. This port can call
 *  `playerDeclareSet` for an already-acting player because `deriveClientState` falls back to SELECT_PLAYER when its
 *  action is null/unmapped (`clientStateMachine.ts:144-156`; call site below). Every field read here is carried by
 *  our acting-player model: initial JSON is `ActingPlayer.java:521-548`, and incremental setters are
 *  `modelChangeProcessor.ts:213-248`. */
export function declaresAllowed(game: GameJson): boolean {
  const acting = game.actingPlayer as {
    playerId?: string | null; playerAction?: string | null; currentMove?: number; standingUp?: boolean;
    hasMoved?: boolean; hasFouled?: boolean; hasBlocked?: boolean; hasPassed?: boolean; hasFed?: boolean;
    hasJumped?: boolean; hasTriggeredEffect?: boolean; usedSkills?: unknown[];
  } | undefined;
  if (!acting?.playerId) return true;
  // ⚖ [SOURCE] the switch-away boundary is `currentMove == 0 || hasOnlyStandingUpMove()`
  //  (bb2025 `StepInitSelecting.java:149-151,157` — the clean-undo switch boundary), where
  //  `ActingPlayer.hasOnlyStandingUpMove() = isStandingUp() && currentMove == MINIMUM_MOVE_TO_STAND_UP`
  //  (`ActingPlayer.java:498`; `Constant.MINIMUM_MOVE_TO_STAND_UP = 3`). A player who has ONLY stood up can still
  //  be switched away from — counting the stand-up move as progress over-blocks the legal stand-then-switch
  //  (Meero, Echo R1). So BOTH stand-up spendings are exempt: a paid stand-up (currentMove == 3, standingUp) via
  //  hasOnlyStandingUpMove, and a free stand-up (currentMove == 0, canStandUpForFree) via the currentMove == 0 arm;
  //  the old `!standingUp` clause wrongly blocked both. Real progress (moved/blocked/etc.) still empties the menu.
  //  ⚖ `!playerAction` is DROPPED (Meero/Kallus/Echo, [SOURCE] StepInitSelecting.java:127 setStandingUp(true) +
  //  :137 changePlayerAction + :144 reads getPlayerAction().isBlitzing()): a stood-up actor RETAINS a non-null
  //  playerAction (standUp/MOVE), so ANDing `!playerAction` made the exemption a no-op. Upstream's clean-undo
  //  boundary (:149-151) gates on action-UNUSED + zero-progress (`unusedBlitz = isBlitzing() && !hasBlocked()`) —
  //  NEVER on playerAction-presence; the real-progress cluster below IS that "unused" check and stays load-bearing.
  const currentMove = Number(acting?.currentMove ?? 0);
  const hasOnlyStandingUpMove = !!acting?.standingUp && currentMove === 3;
  return (currentMove === 0 || hasOnlyStandingUpMove)
    && !acting?.hasMoved && !acting?.hasFouled
    && !acting?.hasBlocked && !acting?.hasPassed && !acting?.hasFed && !acting?.hasJumped
    && !acting?.hasTriggeredEffect && (acting?.usedSkills?.length ?? 0) === 0;
}

/** #50 (SR-10 / SL-1): mirror the server's `player.hasSkillProperty(NamedProperties.canStandUpForFree)` — the
 *  CAPABILITY, not a scattered skill-name check. Upstream's block predicate (`LogicModule.isBlockActionAvailable`,
 *  LogicModule.java:290-291) lets a PRONE player declare Block iff they hold this property. The property is
 *  registered by EXACTLY ONE skill, UNCONDITIONALLY — Jump Up (`JumpUp.java:27`
 *  `registerProperty(NamedProperties.canStandUpForFree)`; verified the SOLE grantor across upstream, no state
 *  grants/denies it in the predicate). The client models skills by NAME, so the grantor set is the client-side
 *  mirror of the property — if a future BB2025 skill registers `canStandUpForFree`, add it to THIS list (one
 *  place), keeping the capability (not an inline `hasSkill('Jump Up')`) as the source of truth. */
const CAN_STAND_UP_FOR_FREE_SKILLS = ['Jump Up'];
function canStandUpForFree(game: GameJson, playerId: string): boolean {
  return CAN_STAND_UP_FOR_FREE_SKILLS.some((s) => hasSkill(game, playerId, s));
}

/** #179 (P2, Meero SR-138 JL-1/JL-2): mirror `player.hasSkillProperty(NamedProperties.canLeap)` — the CAPABILITY,
 *  exactly as the `canStandUpForFree` set above does. This one is NOT a hypothetical: the jump offer used to test
 *  the NAME `'Leap'` inline, and bb2025 has a SECOND grantor, so **Goblin Pogoers and Snotling Fun-hoppas were
 *  refused a jump the server would have allowed** — an ordinary-play denial of a legal action, not a rare path.
 *  ⚠ JL-2 — THE INSTRUMENT, so the next person EXTENDS THE SET BY RE-RUNNING IT rather than trusting this line.
 *  Grep the PROPERTY BARE — not `registerProperty(...)`:
 *      git grep -n "NamedProperties.canLeap" upstream/master -- '*.java'
 *  ⚠ IN-1 (Meero SR-139, and the narrow form was MY error): the obvious grep `registerProperty(NamedProperties
 *  .canLeap)` misses **`registerConflictingProperty(...)`** — which is how `BallAndChain` relates to this property,
 *  and Echo's broader sweep is what surfaced it while my recorded instrument would not have. **A grantor sweep
 *  that cannot see CANCELLERS is not a sweep of the capability.** The bare grep returns both kinds; read each hit
 *  and route it: GRANTERS join the set below, CANCELLERS belong on an exclusion limb.
 *  At `upstream/master` it returns bb2016 `Leap`, bb2020 `Leap` + `PogoStick`, and for OUR ruleset exactly
 *  **`skill/bb2025/Leap.java:26` and `skill/bb2025/Pogo.java:20`** as GRANTERS — hence the entries below — plus
 *  **`bb2025/BallAndChain.java:53` as a CANCELLER**, which is deliberately NOT handled here: `movesRandomly`
 *  already excludes it upstream of this check, and duplicating that would give one rule two homes.
 *  ⚠ SAME CLASS ONE FUNCTION OVER, flagged not fixed (it is a BEHAVIOUR change and so owes the JL-1 tooth
 *  pairing, which a comment-only touch must not smuggle in): `movesRandomly` is itself a single-name test for
 *  `'Ball and Chain'`. Correct today; give it this same treatment when it is next touched.
 *  ⚠ WHY A NAME SET AT ALL: the wire models skills by NAME only (no property payload), so a grantor set is the
 *  only client-side mirror available — the same structural limit recorded on `canStandUpForFree`.
 *  ⚠⚠ AND WHY `'Pogo Stick'` IS HERE despite NOT being a bb2025 grantor — this is the half the code sweep alone
 *  would have missed, and it nearly shipped missing. Matching happens against the ROSTER's skill strings, and the
 *  roster data is whatever FUMBBL exported, not what our ruleset spells: `roster_team_1064979.xml` is LIVE (not
 *  quarantined) and carries the bb2020 spelling **"Pogo Stick"**, which `hasSkill` normalises to `pogostick` —
 *  no match for `pogo`. Six live rosters say `Pogo`, a seventh says `Pogo Stick`; a set built only from the
 *  bb2025 source sweep fixes six teams and silently keeps the bug for the seventh.
 *  ⇒ **THE SET IS THE UNION OF TWO SWEEPS, and both must be re-run: the PROPERTY over upstream source (JL-2
 *  above), and the SKILL STRING over the live roster data.** Source tells you which capability; data tells you
 *  what it is called here. Either sweep alone is a wrong answer that looks complete.
 *  📌 THE LESSON THIS SET EXISTS TO CARRY (mine, and it is why JL-2 asks for the instrument rather than the list):
 *  the `canStandUpForFree` comment TOLD the next reader to maintain a grantor set — and the very next capability
 *  I wrote used an inline name test anyway. **A rule stated in one function does not propagate to the next by
 *  being true.** Prefer grepping the property over reading either comment. */
const CAN_LEAP_SKILLS = ['Leap', 'Pogo', 'Pogo Stick'];
function canLeap(game: GameJson, playerId: string): boolean {
  return CAN_LEAP_SKILLS.some((s) => hasSkill(game, playerId, s));
}

/** Owner o66ad #8: BLITZ is offered only when a standing enemy is within MOVE distance — i.e. this player could
 *  reach a square ADJACENT to it. Rough (chebyshev, roll-free) budget = MA − currentMove − (prone ? 3 : 0) + rushes;
 *  reaching adjacency to an enemy at chebyshev D costs ≥ D−1 steps, so the gate is `D − 1 ≤ budget`. This is a
 *  PERMISSIVE lower bound (ignores blockers/dodges) so it never HIDES a legal blitz — it only drops the obviously
 *  out-of-range declare (⚖ same reach-geometry allowance as the movement planner; the server still validates). */
function blitzableEnemyExists(game: GameJson, playerId: string, p: PlayerDataLike, reserveForBlock = true): boolean {
  const myPos = normSquare(p.playerCoordinate);
  const iAmHome = playerSideIsHome(game, playerId);
  if (!myPos || iAmHome === null) return false;
  let ma = playerMovement(game, playerId);
  ma = Number.isFinite(ma) && ma >= 0 ? ma : 6; // NaN-proof, matches renderer safeMovement (P0 round 2: no MA-9 cap)
  const acting = game.actingPlayer as { playerId?: string; currentMove?: number } | undefined;
  const used = acting?.playerId === playerId ? Math.max(0, Number(acting.currentMove) || 0) : 0;
  ma = Math.max(0, ma - used);
  // Owner 10-09: a player who stands up for free (Jump Up) keeps their whole movement: no 3 off the reach.
  if (baseState(p.playerState) === BASE_PRONE && !canStandUpForFree(game, playerId)) ma = Math.max(0, ma - 3); // stand-up costs 3
  // P0 g1963245 (owner: "the planner must be able to reach target adjacency by MA+1"): the rush allowance is the ported
  // rule's (UtilPlayer.hasMoveLeft:611-617: 2, +1 Sprint, +1 an unused Burst of Speed), and ONE square is held back for
  // the block - the walk to adjacency may use at most budget - 1. An adjacent enemy (zero steps) stays offerable.
  const rushes = 2 + (CAN_MAKE_AN_EXTRA_GFI_SKILLS.some((s) => hasSkill(game, playerId, s)) ? 1 : 0)
    + (hasUnusedGrantor(game, playerId, CAN_MAKE_AN_EXTRA_GFI_ONCE_SKILLS) ? 1 : 0);
  // The reserve is the BLITZ block's square. Hypnotic Gaze shares this reach check but its gaze costs no movement, so
  // it passes reserveForBlock = false and keeps the whole range (Astra, P0 g1963245).
  const walkBudget = ma + rushes - (reserveForBlock ? 1 : 0);
  for (const q of (game.fieldModel?.playerDataArray ?? []) as PlayerDataLike[]) {
    if (q.playerId === playerId || baseState(q.playerState) !== BASE_STANDING) continue;
    const side = playerSideIsHome(game, q.playerId);
    if (side === null || side === iAmHome) continue; // standing enemy only
    const pos = normSquare(q.playerCoordinate);
    if (pos && chebyshev(myPos, pos) - 1 <= Math.max(0, walkBudget)) return true;
  }
  return false;
}

/** Owner o66am (TTM, pass-rail): is there a THROWABLE (Right Stuff) same-side team-mate ON THE PITCH for
 *  `playerId` to throw? (isThrowTeamMateActionAvailable's core — the thrower has the skill, gated by the caller;
 *  the walk-to-adjacent + can-be-thrown adjacency is enforced at the team-mate click / server.) */
function hasThrowableTeammate(game: GameJson, playerId: string): boolean {
  const iAmHome = playerSideIsHome(game, playerId);
  if (iAmHome === null) return false;
  return ((game.fieldModel?.playerDataArray ?? []) as PlayerDataLike[]).some((p) => {
    if (p.playerId === playerId) return false;
    const pos = normSquare(p.playerCoordinate);
    if (!pos || pos[0] < 0 || pos[0] > 25 || pos[1] < 0 || pos[1] > 14) return false; // on-pitch
    if (playerSideIsHome(game, p.playerId) !== iAmHome) return false; // my side
    if (!throwMateRulesetAllows(game, p.playerId, false)) return false; // TtmMechanic.canBeThrown, per ruleset (audit round 2)
    return findSkillArray(game, p.playerId).some((s) => s.toLowerCase().replace(/[^a-z]/g, '') === 'rightstuff');
  });
}

/** Audit 11-12: an ADJACENT throwable team-mate (bb2025 TtmMechanic.findThrowableTeamMates:25-35 for TTM; for KTM,
 *  LogicModule.isKickTeamMateActionAvailable:449-457 also asks the mate's tackle zones). Upstream offers TTM / KTM to a
 *  player who cannot move only when such a mate is already beside it (`isAbleToMove() || rightStuffAdjacent`). */
function hasAdjacentThrowableTeammate(game: GameJson, playerId: string, needsTacklezones: boolean): boolean {
  const iAmHome = playerSideIsHome(game, playerId);
  const me = normSquare(findPlayer(game, playerId)?.playerCoordinate);
  if (iAmHome === null || !me) return false;
  return ((game.fieldModel?.playerDataArray ?? []) as PlayerDataLike[]).some((p) => {
    if (p.playerId === playerId || playerSideIsHome(game, p.playerId) !== iAmHome) return false;
    const pos = normSquare(p.playerCoordinate);
    if (!pos || chebyshev(me, pos) !== 1 || !throwMateRulesetAllows(game, p.playerId, needsTacklezones)) return false;
    if (needsTacklezones && !stateHasTacklezones(p.playerState)) return false;
    return findSkillArray(game, p.playerId).some((s) => s.toLowerCase().replace(/[^a-z]/g, '') === 'rightstuff');
  });
}

/** The block-kind flavors `playerId` can use (from its skillArray). */
export function blockKindsOf(game: GameJson, playerId: string): BlockKind[] {
  const out: BlockKind[] = [];
  for (const s of findSkillArray(game, playerId)) {
    const k = BLOCK_KIND_BY_SKILL[s.toLowerCase().replace(/[^a-z]/g, '')];
    if (k && !out.includes(k)) out.push(k);
  }
  return out;
}

/** #207: server-mirrored block-alternative offers. These are block KINDS, never PlayerAction declares: on both a
 * standalone Block and a Blitz the selected kind rides the existing `clientBlock` USING_* flags. Used-state applies
 * only to the two upstream `getUnusedSkillWithProperty` alternatives. No target/odds eligibility is invented here. */
export function blockAlternativeOffers(game: GameJson, playerId: string): BlockAlternativeOffer[] {
  const p = findPlayer(game, playerId);
  const base = baseState(p?.playerState);
  if (base !== BASE_STANDING && base !== BASE_MOVING) return []; // specialBlocksAvailable / declare-condition stance
  const unusedProperties = new Set<BlockAlternativeProperty>([
    'canPerformArmourRollInsteadOfBlockThatMightFail',
    'canPerformArmourRollInsteadOfBlockThatMightFailWithTurnover',
  ]);
  // Owner 10-20: "Projectile Vomit is being offered after a block action has been performed. Let's also suppress that on
  // all context menus." The owner's suppression rule: once the acting player has blocked (actingPlayer.hasBlocked) the
  // vomit row is gone from every menu that reads these offers (the acting player's Blitz flavours, the target's attack
  // menu, the attack preview). Upstream agrees for the cases that follow a block - a Frenzy second block is scheduled
  // with askForBlockKind=false / usingVomit=false (bb2025 StepEndBlocking:291, generator/BlitzBlock:29) and Multiple
  // Block never offers a vomit (BlockLogicExtension:95). The Putrid Regurgitation ADDITIONAL vomit after a block is its
  // own row (putridRegurgitationBlitz), untouched.
  const acting = game.actingPlayer as { playerId?: string | null; hasBlocked?: boolean } | undefined;
  const blockedAlready = !!acting && String(acting.playerId ?? '') === playerId && acting.hasBlocked === true;
  return (Object.keys(BLOCK_ALTERNATIVE_GRANTORS) as BlockAlternativeProperty[]).flatMap((property) => {
    if (blockedAlready && BLOCK_ALTERNATIVE_KIND[property] === 'vomit') return [];
    const grantors = BLOCK_ALTERNATIVE_GRANTORS[property];
    const offered = unusedProperties.has(property)
      ? hasUnusedGrantor(game, playerId, grantors)
      : grantors.some((skill) => hasSkill(game, playerId, skill));
    if (!offered) return [];
    const kind = BLOCK_ALTERNATIVE_KIND[property];
    return [{ property, kind, label: BLOCK_KIND_LABEL[kind] }];
  });
}

// Star S5 (Gored by the Bull) grantor sets — one-to-one with upstream NamedProperties:
// canAddBlockDie ⇒ Gored By The Bull ONLY (skill/mixed/special/GoredByTheBull.java:19-20, TRAIT ONCE_PER_GAME);
// canMoveBeforeBeingBlocked ⇒ Ball and Chain (skill/bb2025/BallAndChain.java:14) + Trickster (skill/mixed/Trickster.java:14).
const CAN_ADD_BLOCK_DIE_SKILLS: readonly string[] = ['Gored By The Bull'];
const CAN_MOVE_BEFORE_BEING_BLOCKED_SKILLS: readonly string[] = ['Ball and Chain', 'Trickster'];

/** Star S5: mirror of upstream `BlockLogicExtension.isGoredAvailable()` (ffb-client-logic, :224-239), evaluated at
 *  the blitz block-commit against the SERVER's own decorations — never a client dice derivation:
 *  • a live target selection whose selected id IS this defender (upstream reads `targetSelectionState.getSelectedPlayerId()`;
 *    the id-match is the fail-safe under-offer direction when a caller's held target races a model change);
 *  • the blitzer holds UNUSED canAddBlockDie (`UtilCards.hasUnusedSkillWithProperty`);
 *  • the server decorated the target square, with nrOfDice 1 or 2 — or 3 only when the DEFENDER holds unused
 *    canMoveBeforeBeingBlocked (upstream `opponentCanMove`); uphill (negative) decorations never qualify;
 *  • blitzer adjacent to the target (`targetCoordinate.isAdjacent(playerCoordinate)`).
 *  Offered only from the blitz commit (upstream gates `isGoredAvailable() && pDoBlitz`, :190); a standalone Block
 *  has no target selection so this returns false there by construction. */
export function goredByTheBullAvailable(game: GameJson, playerId: string, targetId: string): boolean {
  const tss = (game.fieldModel as { targetSelectionState?: { playerId?: unknown; targetSelectionStatus?: unknown } | null } | undefined)?.targetSelectionState;
  if (!tss || String(tss.targetSelectionStatus ?? '') !== 'SELECTED' || String(tss.playerId ?? '') !== targetId) return false;
  if (!hasUnusedGrantor(game, playerId, CAN_ADD_BLOCK_DIE_SKILLS)) return false;
  const myPos = normSquare(findPlayer(game, playerId)?.playerCoordinate);
  const targetPos = normSquare(findPlayer(game, targetId)?.playerCoordinate);
  if (!myPos || !targetPos || chebyshev(myPos, targetPos) !== 1) return false;
  const decorations = ((game.fieldModel as { diceDecorationArray?: { coordinate?: [number, number]; nrOfDice?: number }[] })?.diceDecorationArray) ?? [];
  const decoration = decorations.find((d) => Array.isArray(d.coordinate) && d.coordinate[0] === targetPos[0] && d.coordinate[1] === targetPos[1]);
  if (!decoration) return false;
  const dice = Number(decoration.nrOfDice ?? 0);
  return dice === 1 || dice === 2 || (dice === 3 && hasUnusedGrantor(game, targetId, CAN_MOVE_BEFORE_BEING_BLOCKED_SKILLS));
}

/** BB2025 Chomp offer, condition-for-condition: the special-block stance is STANDING/MOVING
 * (`LogicModule.isSpecialBlockActionAvailable:719-730`); `canChomp` is `canPinPlayers`, granted by Monstrous Mouth
 * (`LogicModule:750-752`; `MonstrousMouth.java:14,18-21`); and at least one adjacent blockable opponent has not
 * already been chomped by this player (`LogicModule.isChompAvailable:740-747`). The map lookup is the upstream
 * once-per-chomper/chompee-pair rule (`FieldModel.notChomped:1069-1071`). The surrounding emit branch owns the
 * block-action turn rail and adjacency shared by the sibling rows. */
export function chompAvailable(game: GameJson, playerId: string): boolean {
  const base = baseState(findPlayer(game, playerId)?.playerState);
  if (base !== BASE_STANDING && base !== BASE_MOVING) return false;
  if (!CHOMP_GRANTORS.some((skill) => hasSkill(game, playerId, skill))) return false;
  const chompedTargets = (game.fieldModel?.chomped?.[playerId] as string[] | undefined) ?? [];
  return adjacentBlockableEnemyIds(game, playerId).some((targetId) => !chompedTargets.includes(targetId));
}

/** Owner 12-18: the special blocks a declared Blitz offers on the blitzer's own menu (Stab, Chainsaw, Projectile Vomit,
 * Breathe Fire, Chomp). Once the Blitz's block is done (actingPlayer.hasBlocked) none is offered: there is no block
 * left for the pick to arm. Upstream never puts them on that menu at all, only on the defender's block menu
 * (BlockLogicExtension.blockActionContext), which a finished block can no longer open. */
export function blitzBlockFlavorKinds(game: GameJson, playerId: string): BlockKind[] {
  const acting = (game.actingPlayer ?? {}) as { playerId?: string | null; hasBlocked?: boolean };
  if (String(acting.playerId ?? '') !== playerId || acting.hasBlocked) return [];
  // Neon 12-19: a declared target decides the offer. A selection that names nobody (skipped) has no block to arm, and
  // Chomp is asked of the declared target alone (once per pair, FieldModel.notChomped); he need not be adjacent yet.
  const selection = (game.fieldModel as { targetSelectionState?: { playerId?: unknown } | null } | undefined)?.targetSelectionState;
  const declared = selection == null ? null : String(selection.playerId ?? '');
  if (declared === '') return [];
  const kinds: BlockKind[] = blockAlternativeOffers(game, playerId).map((offer) => offer.kind);
  if (declared == null) {
    if (chompAvailable(game, playerId)) kinds.push('chomp');
  } else {
    const base = baseState(findPlayer(game, playerId)?.playerState);
    const chomped = (game.fieldModel?.chomped?.[playerId] as string[] | undefined) ?? [];
    if ((base === BASE_STANDING || base === BASE_MOVING) && CHOMP_GRANTORS.some((skill) => hasSkill(game, playerId, skill))
        && !chomped.includes(declared)) kinds.push('chomp');
  }
  return [...new Set(kinds)];
}

/** Chomp against ONE chosen defender. Upstream performs the Chomp only when `isChompAvailable(player, defender)`
 * holds for the defender that was clicked (plugin/bb2025/BlockLogicExtensionPlugin.performAvailableAction:24-30;
 * LogicModule.isChompAvailable(player, target):734-737 = canChomp && FieldModel.notChomped(player, target)). So a
 * surface that already knows its target (the adjacent target's attack menu, the pad's block modal, the send) asks
 * this; `chompAvailable` (any adjacent opponent not yet chomped) is for the rows with no target chosen yet. */
export function chompAvailableAgainst(game: GameJson, playerId: string, targetId: string): boolean {
  const base = baseState(findPlayer(game, playerId)?.playerState);
  if (base !== BASE_STANDING && base !== BASE_MOVING) return false;
  if (!CHOMP_GRANTORS.some((skill) => hasSkill(game, playerId, skill))) return false;
  const chompedTargets = (game.fieldModel?.chomped?.[playerId] as string[] | undefined) ?? [];
  return adjacentBlockableEnemyIds(game, playerId).includes(targetId) && !chompedTargets.includes(targetId);
}

/** Display-only armour target for the special-attack preview; it never mutates or predicts game state. Chainsaw
 * applies +3 unless Iron Hard Skin cancels skill armour modifiers; Stab/Vomit/Breathe Fire use the defender's
 * effective armour unchanged. Breathe Fire reaches that roll only on its server-owned natural-6 result. */
export function blockAlternativeArmourTarget(game: GameJson, defenderId: string, kind: BlockKind): number | null {
  const player = findRosterPlayer(game, defenderId);
  const av = player ? effectiveArmour(player) : Number.NaN;
  if (!Number.isFinite(av) || av <= 0) return null;
  if (kind === 'chainsaw') return hasSkill(game, defenderId, 'Iron Hard Skin') ? av : Math.max(2, av - 3);
  if (kind === 'stab' || kind === 'vomit' || kind === 'breatheFire') return av;
  return null;
}

function findPlayer(game: GameJson, id: string): PlayerDataLike | undefined {
  const arr = (game.fieldModel?.playerDataArray ?? []) as PlayerDataLike[];
  return arr.find((p) => p.playerId === id);
}

/** Normalize a model/click coordinate ([x,y] tuple or {x,y} object) to a tuple; null if unrecognized. */
export function normSquare(c: unknown): [number, number] | null {
  if (Array.isArray(c) && c.length >= 2) return [Number(c[0]), Number(c[1])];
  if (typeof c === 'object' && c && 'x' in c && 'y' in c) return [Number((c as { x: number }).x), Number((c as { y: number }).y)];
  return null;
}

/** Coordinate equality tolerant of [x,y] tuples or {x,y} objects (model uses tuples; be defensive). */
export function sameSquare(a: unknown, b: unknown): boolean {
  const na = normSquare(a), nb = normSquare(b);
  return !!na && !!nb && na[0] === nb[0] && na[1] === nb[1];
}

/** The server-offered move squares (fieldModel.moveSquareArray) as tuples — the ONLY legal step targets. */
export function serverMoveSquares(game: GameJson): [number, number][] {
  const arr = (game.fieldModel?.moveSquareArray ?? []) as { coordinate?: unknown }[];
  return arr.map((sq) => normSquare(sq?.coordinate)).filter((c): c is [number, number] => c != null);
}

/** Ball & Chain (the movesRandomly trait): the player's move is a random SCATTER, not a chosen walk. Upstream
 *  (UtilServerPlayerMove:87-97 + StepMoveBallAndChain) sends ≤4 orthogonal AIM squares in fieldModel.
 *  moveSquareArray; the coach clicks one as a FACING, the server rolls the throw-in template (3 dirs) → the
 *  Fanatic scatters 1 square (2-in-3 lands elsewhere, maybe off-board). ⟹ the o66 overlay must arm the SERVER's
 *  aim set verbatim (serverMoveSquares), never the client MA reach, and the click is a single stepMove (no walk,
 *  no optimistic placement). Detected by the Ball and Chain skill (grants NamedProperties.movesRandomly). */
export function movesRandomly(game: GameJson, playerId: string): boolean {
  return hasSkill(game, playerId, 'Ball and Chain');
}

interface MoveSquareLike { coordinate?: unknown; minimumRollGfi?: number; minimumRollDodge?: number }
/** The server's move squares as `x,y`→{gfi,dodge} where each value is the SERVER-derived MINIMUM ROLL for that
 *  square (0 = not required), read from MoveSquare.minimumRollGfi/minimumRollDodge (⚖: Go-For-It + dodge are
 *  the server's numbers — upstream MoveLogicModule.kind(); we never compute the roll client-side). The o66 move
 *  overlay renders the actual "D N+" dodge chip + rush die from these. (Boolean truthiness — `?.gfi`/`?.dodge`
 *  — still works: 0 is falsy, a real roll >0 is truthy, so the route-risk tiebreak is unaffected.) */
export function moveSquareInfo(game: GameJson): Map<string, { gfi: number; dodge: number }> {
  const m = new Map<string, { gfi: number; dodge: number }>();
  for (const sq of (game.fieldModel?.moveSquareArray ?? []) as MoveSquareLike[]) {
    const c = normSquare(sq?.coordinate);
    if (c) m.set(`${c[0]},${c[1]}`, { gfi: Number(sq.minimumRollGfi ?? 0), dodge: Number(sq.minimumRollDodge ?? 0) });
  }
  return m;
}

/**
 * AUTOMOVE routing (owner-directed, ported from upstream MoveLogicModule.automovePath / PathFinder): the shortest
 * route from `from` to `to` stepping ONLY through server-offered move squares — never off the reachable set the
 * server sent (⚖: the reach is the server's, we only pick a path THROUGH it). Among shortest routes prefers fewer
 * rush/dodge squares (the server's own per-square minimums, not client roll math). Returns the path EXCLUDING
 * `from`, or null if `to` isn't a server square / unreachable within the offered set. 8-directional (BB movement).
 */
export function routeThroughMoveSquares(
  game: GameJson,
  from: [number, number],
  to: [number, number],
): [number, number][] | null {
  const info = moveSquareInfo(game);
  const toKey = `${to[0]},${to[1]}`;
  if (!info.has(toKey)) return null; // destination is not a server-offered square
  const fromKey = `${from[0]},${from[1]}`;
  // #144 (owner fg-g759): reproduce upstream PathFinderWithPassBlockSupport — "move INTO the ball, but not THROUGH
  // it" (ffb-common pathfinding, gated isOnField(ballCoord) && isBallInPlay()). A SETTLED loose ball on the pitch
  // (ballInPlay && !ballMoving — our pickable-ball predicate, availableActions:538) is a pickup square: stepping
  // onto it forces a pickup roll. The automove route may END there (a deliberate pickup) but must never route an
  // INTERMEDIATE step through it (an unintended mid-walk pickup → a likely dropped ball / turnover). Make the ball
  // square TERMINAL: it stays reachable/settable as a destination (the `to` break below fires first), but is never
  // EXPANDED FROM, so no shortest path passes through it. A player STARTING on the ball square (carrying it) is
  // exempt — the ball travels with them, there is nothing to avoid.
  const fm = game.fieldModel as { ballInPlay?: boolean; ballMoving?: boolean; ballCoordinate?: unknown } | undefined;
  const ballSq = fm?.ballInPlay && !fm.ballMoving ? normSquare(fm.ballCoordinate) : null;
  const ballKey = ballSq ? `${ballSq[0]},${ballSq[1]}` : null;
  // Dijkstra with cost = steps*1000 + risk (rush/dodge count) → shortest first, low-risk tiebreak.
  const risk = (key: string) => { const i = info.get(key); return i && (i.gfi || i.dodge) ? 1 : 0; };
  const dist = new Map<string, number>([[fromKey, 0]]);
  const prev = new Map<string, [number, number]>();
  const pq: { key: string; c: number; xy: [number, number] }[] = [{ key: fromKey, c: 0, xy: from }];
  while (pq.length > 0) {
    pq.sort((a, b) => a.c - b.c);
    const cur = pq.shift()!;
    if (cur.key === toKey) break;
    if (cur.c > (dist.get(cur.key) ?? Infinity)) continue;
    if (ballKey && cur.key === ballKey && cur.key !== fromKey) continue; // #144: into-not-through — never route PAST the ball
    for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) {
      if (!dx && !dy) continue;
      const nx = cur.xy[0] + dx, ny = cur.xy[1] + dy, nkey = `${nx},${ny}`;
      if (!info.has(nkey)) continue; // step only onto server-offered squares
      const nc = cur.c + 1000 + risk(nkey);
      if (nc < (dist.get(nkey) ?? Infinity)) {
        dist.set(nkey, nc); prev.set(nkey, cur.xy);
        pq.push({ key: nkey, c: nc, xy: [nx, ny] });
      }
    }
  }
  if (!dist.has(toKey)) return null;
  const path: [number, number][] = [];
  let step: [number, number] | undefined = to;
  while (step && `${step[0]},${step[1]}` !== fromKey) { path.unshift(step); step = prev.get(`${step[0]},${step[1]}`); }
  return path.length > 0 ? path : null;
}

// FFB pitch bounds (geometry.ts: 26 long × 15 across) — the pass-range scan is clamped to these.
const PITCH_COLS_A = 26;
const PITCH_ROWS_A = 15;
// bb2025 throwing-range table (VERBATIM upstream PassMechanic.throwingRangeTable): row index = |Δy|, the char at
// column |Δx|*2 gives the pass category — 'T' = thrower's own square, Q/S/L/B = throwable (Quick/Short/Long/Bomb),
// space = OUT OF RANGE. Blizzard removes Long + Long Bomb (findPassingDistance). ⚖ deterministic geometry (the
// template), like the move reach; the server validates the exact modifier + resolves the throw.
const THROWING_RANGE_TABLE = [
  'T Q Q Q S S S L L L L B B B',
  'Q Q Q Q S S S L L L L B B B',
  'Q Q Q S S S S L L L L B B B',
  'Q Q S S S S S L L L B B B  ',
  'S S S S S S L L L L B B B  ',
  'S S S S S L L L L B B B    ',
  'S S S S L L L L L B B B    ',
  'L L L L L L L L B B B      ',
  'L L L L L L L B B B B      ',
  'L L L L L B B B B B        ',
  'L L L B B B B B B          ',
  'B B B B B B B              ',
  'B B B B B                  ',
  'B B B                      ',
];
/** The pass category for a throw of Δx,Δy — 'Q'|'S'|'L'|'B', or null if out of range (blizzard removes L/B). */
function passCategory(dx: number, dy: number, blizzard: boolean): string | null {
  const ax = Math.abs(dx), ay = Math.abs(dy);
  if (ax >= 14 || ay >= 14) return null;
  const row = THROWING_RANGE_TABLE[ay] ?? '';
  const ch = ax * 2 < row.length ? row.charAt(ax * 2) : ' ';
  if (ch === 'Q' || ch === 'S') return ch;
  if ((ch === 'L' || ch === 'B') && !blizzard) return ch;
  return null;
}
/** Every square a thrower at `from` may PASS to — bounded by the bb2025 range template. The server validates the
 *  exact distance/modifier + resolves interception; this is only the clickable-target gate (⚖ like the reach). */
export function passRangeSquares(game: GameJson, from: [number, number]): [number, number][] {
  const blizzard = String((game.fieldModel as { weather?: string } | undefined)?.weather ?? '').toLowerCase().includes('blizzard');
  const out: [number, number][] = [];
  for (let y = 0; y < PITCH_ROWS_A; y++) {
    for (let x = 0; x < PITCH_COLS_A; x++) {
      if (x === from[0] && y === from[1]) continue;
      if (passCategory(x - from[0], y - from[1], blizzard)) out.push([x, y]);
    }
  }
  return out;
}

/** The pass targeting switch (owner 2026-11-13; see passTargetingSwitch.ts): upstream's targeting ships, the A.5
 *  square-throw variant is kept OFF. Re-exported so the view and store read the one constant. */
export { PASS_CLICK_THROWS_AT_ANY_PLAYER_SQUARE } from './passTargetingSwitch';

/** Upstream's pass-target rule for the acting passer (bb2025 / mixed PassLogicModule, identical in both, so every
 *  ruleset): nothing once hasPassed; HAIL_MARY_PASS any square (playerInteraction:47, fieldInteraction:70, range =
 *  anywhere); otherwise the square must be in the passing range (isPassTargetInRange:121-125) measured from `from`
 *  (default: the passer's square; a planned walk's destination for a plan) and, in PASS_MOVE, hold a team-mate with
 *  tackle zones who passes the Animosity race check (canPlayerGetPass:127-138); PASS takes any square in range. The
 *  possession half (UtilPlayer.hasBall) is checked at the send (store sendPassTarget), so a walk-then-pass plan may be
 *  armed before the walk. `variant` = PASS_CLICK_THROWS_AT_ANY_PLAYER_SQUARE (tests pass it to cover both positions). */
export function passTargetAllowed(
  game: GameJson,
  actingId: string,
  target: [number, number],
  opts: { from?: [number, number] | null; variant?: boolean } = {},
): boolean {
  const acting = game.actingPlayer as { playerId?: string | null; playerAction?: string | null; hasPassed?: boolean } | undefined;
  if (!acting || String(acting.playerId ?? '') !== actingId) return false;
  // `!hasPassed` everywhere, the send included (review 11-13, major 2). The server sets hasPassed only once the throw is
  // taken (mixed StepInitPassing:239-246 after CLIENT_PASS, and StepPassBlock:193 restoring the thrower during that
  // throw), never before it; what the g929 capture showed early was the TEAM flag passUsed (StepInitMoving:384 on the
  // first passMove square), which this rule does not read.
  if (acting.hasPassed === true) return false;
  const action = String(acting.playerAction ?? '');
  if (action === 'hailMaryPass') return true;
  if (action !== 'pass' && action !== 'passMove') return false;
  const from = opts.from ?? normSquare(findPlayer(game, actingId)?.playerCoordinate);
  if (!from || !passRangeSquares(game, from).some((s) => s[0] === target[0] && s[1] === target[1])) return false;
  if (action === 'pass' || (opts.variant ?? PASS_CLICK_THROWS_AT_ANY_PLAYER_SQUARE)) return true;
  const catcher = ((game.fieldModel?.playerDataArray ?? []) as PlayerDataLike[])
    .find((p) => p.playerId !== actingId && sameSquare(p.playerCoordinate, target));
  if (!catcher) return false;
  return playerSideIsHome(game, catcher.playerId) === playerSideIsHome(game, actingId)
    && stateHasTacklezones(catcher.playerState) && animosityAllowsCatcher(game, actingId, catcher.playerId);
}

/** bb2025 / mixed PassLogicModule.actionContext:186-188: ClientAction.PASS ("Pass Ball (any square)") while
 *  LogicModule.isPassAnySquareAvailable (PASS_MOVE + UtilPlayer.hasBall, :613-616) and !hasPassed. Off while the kept
 *  square-throw variant is on (that variant throws at any square from passMove without changing the action). */
export function passAnySquareAvailable(game: GameJson, actingId: string, variant = PASS_CLICK_THROWS_AT_ANY_PLAYER_SQUARE): boolean {
  if (variant) return false;
  const acting = game.actingPlayer as { playerId?: string | null; playerAction?: string | null; hasPassed?: boolean } | undefined;
  return !!acting && String(acting.playerId ?? '') === actingId && acting.playerAction === 'passMove'
    && acting.hasPassed !== true && isBallCarrier(game, actingId);
}

/** BB2025 Throw Team-Mate range is the regular throwing template through Short Pass: every Q/S cell, no L/B. */
export function ttmRangeSquares(_game: GameJson, from: [number, number]): [number, number][] {
  const out: [number, number][] = [];
  for (let y = 0; y < PITCH_ROWS_A; y++) {
    for (let x = 0; x < PITCH_COLS_A; x++) {
      if (x === from[0] && y === from[1]) continue;
      const category = passCategory(x - from[0], y - from[1], false);
      if (category === 'Q' || category === 'S') out.push([x, y]);
    }
  }
  return out;
}

/** Count of OPPOSING players (relative to `playerId`) with an active tackle zone orthogonally/diagonally adjacent
 *  to that player — the bb2025 PASS modifier (PassMechanic.passModifiers → UtilPlayer.findTacklezonePlayers: +1
 *  per marking opponent). A TZ = base STANDING && !isDistracted() (confused/hypnotized), matching the STB/dodge
 *  helpers. A geometry read of server state (⚖ — the server still resolves the actual throw). */
function tackleZonesAdjacentTo(game: GameJson, playerId: string, at?: [number, number]): number {
  const me = findPlayer(game, playerId);
  const myPos = at ?? normSquare(me?.playerCoordinate);
  const iAmHome = playerSideIsHome(game, playerId);
  if (!myPos || iAmHome === null) return 0;
  let n = 0;
  for (const p of (game.fieldModel?.playerDataArray ?? []) as PlayerDataLike[]) {
    const side = playerSideIsHome(game, p.playerId);
    if (side === null || side === iAmHome) continue; // opponents only
    const st = p.playerState ?? 0;
    if (baseState(st) !== BASE_STANDING || (st & FLAG_CONFUSED) || (st & FLAG_HYPNOTIZED)) continue; // has a TZ
    const pos = normSquare(p.playerCoordinate);
    if (pos && chebyshev(myPos, pos) === 1) n++;
  }
  return n;
}

/** PassModifierFactory always applies opposing Disturbing Presence independently of tackle zones. Unlike a TZ,
 *  its source need only be on-field and within three steps; Nerves of Steel does not suppress it. */
function disturbingPresencesAt(game: GameJson, playerId: string, at: [number, number]): number {
  const iAmHome = playerSideIsHome(game, playerId);
  if (iAmHome === null) return 0;
  let n = 0;
  for (const p of (game.fieldModel?.playerDataArray ?? []) as PlayerDataLike[]) {
    const side = playerSideIsHome(game, p.playerId);
    if (side === null || side === iAmHome || !hasSkill(game, p.playerId, 'Disturbing Presence')) continue;
    const pos = normSquare(p.playerCoordinate);
    if (pos && pos[0] >= 0 && pos[0] < PITCH_COLS_A && pos[1] >= 0 && pos[1] < PITCH_ROWS_A
        && chebyshev(at, pos) <= 3) n++;
  }
  return n;
}

/** Shared BB2025 pass-modifier sum. Nerves of Steel mirrors ignoreTacklezonesWhenPassing for a normal pass only;
 *  PassModifierFactory deliberately retains tackle zones for TTM. Weather, Disturbing Presence and the
 *  distance-scoped passing skills remain independent modifiers. */
function passModifierTotal(
  game: GameJson,
  from: [number, number],
  throwerId: string,
  category: string,
  ttm: boolean,
): number {
  const ignoresTackleZones = !ttm && hasSkill(game, throwerId, 'Nerves of Steel');
  const tackleZones = ignoresTackleZones ? 0 : tackleZonesAdjacentTo(game, throwerId, from);
  const disturbingPresence = disturbingPresencesAt(game, throwerId, from);
  const verySunny = String(game.fieldModel?.weather ?? '').toLowerCase().replace(/[^a-z]/g, '').includes('verysunny') ? 1 : 0;
  let skillModifier = 0;
  if (!ttm && (category === 'Q' || category === 'S') && hasSkill(game, throwerId, 'Accurate')) skillModifier -= 1;
  if (!ttm && (category === 'L' || category === 'B') && hasSkill(game, throwerId, 'Cannoneer')) skillModifier -= 1;
  if (ttm && hasSkill(game, throwerId, 'Strong Arm')) skillModifier -= 1;
  return tackleZones + disturbingPresence + verySunny + skillModifier;
}

/** Owner o66 #14 (canonical parity): per-square PASS minimum-roll for a thrower at `from`. Exact bb2025 formula
 *  (bb2025 PassMechanic.minimumRoll): max(2, PA_with_mods + distance.getModifier2020() + PassModifierFactory's
 *  tackle-zone, Disturbing Presence, weather, and skill modifiers), where distanceModifier2020 = Quick 0 / Short
 *  1 / Long 2 / Long-Bomb 3 (PassingDistance). Nerves of Steel removes only the tackle-zone component. A natural 6
 *  is always ACCURATE (evaluatePass), so the target never usefully exceeds 6 — clamped 2..6 for the chip. PA<=0
 *  (no Passing Ability) → the throw auto-fumbles (minimumRoll = Optional.empty), so NO target gets a roll. A state
 *  READ of server data (⚖ — the server resolves the real throw + interception), like the block-dice preview. */
export function passRollSquares(game: GameJson, from: [number, number], throwerId: string): Map<string, number> {
  const m = new Map<string, number>();
  // Live PlayerData carries placement/state only. Characteristics belong to the roster player;
  // test fixtures that duplicated `passing` into PlayerData masked this on real team-builder stars.
  const thrower = findRosterPlayer(game, throwerId);
  const pa = Number(thrower?.passing ?? 0);
  if (!thrower || pa <= 0) return m; // no Passing Ability → auto-fumble, no chip
  const blizzard = String((game.fieldModel as { weather?: string } | undefined)?.weather ?? '').toLowerCase().includes('blizzard');
  const DIST_MOD: Record<string, number> = { Q: 0, S: 1, L: 2, B: 3 };
  for (let y = 0; y < PITCH_ROWS_A; y++) {
    for (let x = 0; x < PITCH_COLS_A; x++) {
      if (x === from[0] && y === from[1]) continue;
      const cat = passCategory(x - from[0], y - from[1], blizzard);
      if (!cat) continue;
      m.set(`${x},${y}`, Math.min(6, Math.max(2,
        pa + (DIST_MOD[cat] ?? 0) + passModifierTotal(game, from, throwerId, cat, false))));
    }
  }
  return m;
}

/** Owner 08-17 (thrower roll-chip parity): per-square THROW TEAM-MATE minimum-roll for a thrower at `from`. bb2025
 *  TtmMechanic.minimumRoll = 2 + modifierSum(distance, passModifiers), modifierSum = distance.getModifier2020() +
 *  Σ passModifiers [ffb-common mechanics/bb2025/TtmMechanic.java:52-58; ThrowTeamMateBehaviour.java uses the SAME
 *  PassModifierFactory as a real pass]. Unlike passRollSquares this is NOT keyed off the thrower's Passing stat —
 *  upstream's minimumRoll never reads it (only evaluatePass's fumble check does) — so it mirrors passRollSquares'
 *  tz-only modifier approximation with a fixed base of 2 instead of PA. Clamped 2..6 to match the chip convention;
 *  no PA gate (a TTM thrower with PA<=0 still gets a target here, same as upstream's minimumRoll). */
export function ttmRollSquares(game: GameJson, from: [number, number], throwerId: string): Map<string, number> {
  const m = new Map<string, number>();
  const DIST_MOD: Record<string, number> = { Q: 0, S: 1 };
  for (const [x, y] of ttmRangeSquares(game, from)) {
    const cat = passCategory(x - from[0], y - from[1], false)!;
    m.set(`${x},${y}`, Math.min(6, Math.max(2,
      2 + (DIST_MOD[cat] ?? 0) + passModifierTotal(game, from, throwerId, cat, true))));
  }
  return m;
}

/** The single TTM throw-roll for a landing at `to` — the TTM twin of passThrowTargetAt (#151), for the
 *  over-the-thrower chip during a Throw/Kick Team-Mate landing. Returns null when `to` is out of range. */
export function ttmThrowTargetAt(game: GameJson, from: [number, number], to: [number, number], throwerId: string): number | null {
  return ttmRollSquares(game, from, throwerId).get(`${to[0]},${to[1]}`) ?? null;
}

/** Presentation-only per-square roll-chip surface for one throw-targeting stage. PASS, BOMB, and TTM/KTM all use
 *  the shared pass rail, clickable range surface, hover readout, and nominated-destination preview; repeating the
 *  same requirement as a chip on every eligible square obscures those controls. Keep all three ruler-only. */
export function throwRollSurface(
  game: GameJson,
  from: [number, number],
  throwerId: string,
  st: 'PASS' | 'BOMB' | 'TTM_LANDING',
  _freeSelect: boolean,
): Map<string, number | FreeSelectPassRollTag> | null {
  return null;
}

/** #77 (owner 07-18): the client-DERIVED pickup-difficulty target at the ball square — the pickup analog of the
 *  planner's dodge chip. ⚠ Unlike dodge (server-sent per MoveSquare.minimumRollDodge), MoveSquare carries NO pickup
 *  minimum (only dodge + GFI), so the pickup target MUST be derived here — reproduced EXACTLY from bb2025
 *  AgilityMechanic.minimumRollPickup = minimumRoll(agilityWithModifiers, pickupModifiers) = max(2, AG + Σ modifiers)
 *  [ffb-common bb2025/AgilityMechanic.java:44-45 (minimumRollPickup) + :147-148 (minimumRoll = Math.max(2, agility +
 *  Σ getModifier))]. Pickup modifiers [ffb-common modifiers/PickupModifierCollection.java]: +1 "Pouring Rain"
 *  (weather==POURING_RAIN) and +1 per opposing TACKLEZONE on the BALL square (1..8, ModifierType.TACKLEZONE); Big
 *  Hand ignores ALL negative modifiers — BOTH the tacklezones AND Pouring Rain [ffb-common skill/bb2025/BigHand.java
 *  — "ignoring all negative modifiers due to Big Hand"; every PickupModifierCollection entry raises the target]. A geometry+stat READ of server state (⚖ fidelity corollary — the server still resolves the
 *  real pickup roll), same class + shape as passRollSquares above. No upper clamp: minimumRollPickup is max(2,…)
 *  only (a natural 6 always succeeds at roll time), matching the server dodge chip which also renders raw. Returns
 *  null when there is no pending pickup to preview (ball not in play / still bouncing, or the picker has no AG). */
export function pickupTargetAtBall(game: GameJson, playerId: string): number | null {
  const fm = game.fieldModel;
  const ball = normSquare(fm?.ballCoordinate);
  if (!fm?.ballInPlay || fm.ballMoving || !ball) return null; // only a settled ball on the pitch is pickable
  const me = findPlayer(game, playerId);
  const iAmHome = playerSideIsHome(game, playerId);
  if (!me || iAmHome === null) return null;
  // Owner 10-21 audit: AG is a ROSTER characteristic (Player.getAgilityWithModifiers) — live PlayerData carries
  // placement only, so reading it there left the pickup tag blank in real games. Roster AG with temporary
  // modifiers (effectiveStat); the PlayerData field is only a fallback.
  const roster = findRosterPlayer(game, playerId);
  const ag = roster?.agility != null ? effectiveStat(roster, 'AG') : Number((me as { agility?: number }).agility ?? 0);
  if (!(ag > 0)) return null;
  // +1 per OPPOSING standing, non-distracted player whose tackle zone covers the BALL square (adjacent to it) —
  // the bb2025 pickup TACKLEZONE modifier. Same TZ predicate as tackleZonesAdjacentTo, anchored on the ball square.
  let tz = 0;
  for (const p of (fm.playerDataArray ?? []) as PlayerDataLike[]) {
    const side = playerSideIsHome(game, p.playerId);
    if (side === null || side === iAmHome) continue; // opponents of the picker only
    const st = p.playerState ?? 0;
    if (baseState(st) !== BASE_STANDING || (st & FLAG_CONFUSED) || (st & FLAG_HYPNOTIZED)) continue; // must exert a TZ
    const pos = normSquare(p.playerCoordinate);
    if (pos && chebyshev(ball, pos) === 1) tz++;
  }
  // Big Hand "ignores ALL negative modifiers due to Big Hand" (BigHand.java) — that is BOTH the tacklezone
  // modifiers AND Pouring Rain (every pickup modifier in PickupModifierCollection raises the target = negative).
  // So a Big Hand carrier picks up at base AG regardless of TZ/weather (Echo #77 drift-guard caught the earlier
  // TZ-only reading). Without Big Hand: +1 per marking opponent TZ, +1 in Pouring Rain.
  const pouringRain = String((fm as { weather?: string }).weather ?? '').toLowerCase().includes('pouring') ? 1 : 0;
  const negMods = hasSkill(game, playerId, 'Big Hand') ? 0 : (tz + pouringRain);
  // Extra Arms — a SKILL-registered EASING pickup modifier of −1 [ffb-common skill/common/ExtraArms.java:25
  // `registerModifier(new PickupModifier("Extra Arms", -1, ModifierType.REGULAR))`]. It lives OUTSIDE the static
  // PickupModifierCollection (why the item-71 review + Kallus's collection-only re-verify both missed it), and it
  // is a BONUS (lowers the target), so Big Hand's ignore-negative-modifiers does NOT suppress it — Extra Arms
  // applies regardless of Big Hand. Big Hand + Extra Arms ⇒ max(2, AG − 1). The only two skill-registered pickup
  // modifiers in bb2025 are Big Hand (handled above) and Extra Arms (verified: sole `new PickupModifier` sites).
  const extraArms = hasSkill(game, playerId, 'Extra Arms') ? -1 : 0;
  return Math.max(2, ag + negMods + extraArms);
}

type PreviewCatchMode = 'CATCH_ACCURATE_PASS' | 'CATCH_ACCURATE_BOMB' | 'CATCH_HAND_OFF';

/** The player the server would ask for an accurate catch on `square`: one with tackle zones standing there
 *  (StepResolvePass.java:49-71 only enters the accurate catch branch for such a player). */
function accurateCatcherAt(game: GameJson, square: [number, number]): PlayerDataLike | undefined {
  for (const p of (game.fieldModel?.playerDataArray ?? []) as PlayerDataLike[]) {
    const pos = normSquare(p.playerCoordinate);
    if (pos && sameSquare(pos, square) && exertsTacklezone(p.playerState)) return p;
  }
  return undefined;
}

/** Shared accurate-target catch stack. Upstream's CatchModifierFactory applies Disturbing Presence to every catch
 *  and tackle zones unless ignoreTacklezonesWhenCatching is present [ffb-common factory/CatchModifierFactory.java:
 *  38-45]. Its collection supplies +1 per TACKLEZONE, +1 per DISTURBING_PRESENCE, and +1 Pouring Rain
 *  [ffb-common modifiers/CatchModifierCollection.java:9-33]; UtilDisturbingPresence counts opposing, in-bounds
 *  sources within distanceInSteps<=3 [ffb-common util/UtilDisturbingPresence.java:17-32]. Extra Arms is a regular
 *  −1 catch modifier [ffb-common skill/common/ExtraArms.java:23-27]. Diving Catch is −1 in BOTH accurate target
 *  modes [ffb-common skill/common/DivingCatch.java:35-40]. */
function accurateCatchTargetAt(game: GameJson, square: [number, number], mode: PreviewCatchMode): number | null {
  const fm = game.fieldModel;
  if (!fm) return null;
  const catcher = accurateCatcherAt(game, square);
  if (!catcher) return null;
  const catcherId = catcher.playerId;
  const catcherIsHome = playerSideIsHome(game, catcherId);
  if (catcherIsHome === null) return null;
  // As with Passing above, live PlayerData is placement truth, not characteristic truth.
  const ag = Number(findRosterPlayer(game, catcherId)?.agility ?? 0);
  if (ag <= 0) return null;
  // +1 per OPPOSING tackle zone on the catcher's square — Nerves of Steel ignores tackle zones when catching.
  const tz = hasSkill(game, catcherId, 'Nerves of Steel') ? 0 : tzPlayersAdjacent(game, square, !catcherIsHome).length;
  // +1 per OPPOSING Disturbing Presence within Chebyshev 3 of the catcher (state-agnostic, on-field).
  const dp = disturbingPresencesAt(game, catcherId, square);
  const rain = String((fm as { weather?: string }).weather ?? '').toLowerCase().includes('pouring') ? 1 : 0;
  const divingCatch = (mode === 'CATCH_ACCURATE_PASS' || mode === 'CATCH_ACCURATE_BOMB')
    && hasSkill(game, catcherId, 'Diving Catch') ? -1 : 0;
  const extraArms = hasSkill(game, catcherId, 'Extra Arms') ? -1 : 0;
  return Math.max(2, ag + tz + dp + rain + divingCatch + extraArms);
}

/** #151 (owner fg-g759): the client-DERIVED catch-difficulty target for the player standing on `square` — the
 *  catch analog of pickupTargetAtBall (#77), for the pass-preview chip shown OVER THE TARGET-IN-SQUARE. Returns
 *  null when no standing player occupies the square (open ground/down player → no accurate catcher to preview).
 *  Reproduces CATCH_ACCURATE_PASS: bb2025 AgilityMechanic.minimumRollCatch = max(2, AG + Σ modifiers)
 *  [ffb-common mechanics/bb2025/AgilityMechanic.java:64-65,143-148], using the shared stack above. Diving Catch −1
 *  applies to CATCH_ACCURATE_PASS [ffb-common skill/common/DivingCatch.java:35-40]. The bb2025 mode-only
 *  "Inaccurate Pass or Scatter" +1 and "Blast It!" −1 do not apply [ffb-common modifiers/bb2025/
 *  CatchModifierCollection.java:19-42]. ⚖ Preview only: the server resolves accuracy, interception, and the catch. */
export function catchTargetAt(game: GameJson, square: [number, number]): number | null {
  return accurateCatchTargetAt(game, square, 'CATCH_ACCURATE_PASS');
}

/** W29: the client-DERIVED bomb-catch target for a standing player on the nominated square. The authoritative
 *  bb2025 thrown-bomb branch publishes CATCH_ACCURATE_BOMB after an ACCURATE throw to a catcher with tackle zones
 *  [ffb-server step/bb2025/pass/StepResolvePass.java:49-71], so this uses the shared tackle-zone, Disturbing
 *  Presence, Pouring Rain, Extra Arms, and minimum-roll stack above. Diving Catch DOES apply to this exact mode
 *  [ffb-common skill/common/DivingCatch.java:35-40]. "Inaccurate Pass or Scatter" +1 applies only to CATCH_BOMB /
 *  CATCH_SCATTER, while "Blast It!" −1 applies only to CATCH_SCATTER / CATCH_MISSED_PASS [ffb-common modifiers/
 *  bb2025/CatchModifierCollection.java:19-42], so neither belongs in this accurate target-square preview. ⚖ Preview
 *  only: an inaccurate bomb uses CATCH_BOMB after it lands elsewhere; the server resolves that later outcome. */
export function bombCatchTargetAt(game: GameJson, square: [number, number]): number | null {
  return accurateCatchTargetAt(game, square, 'CATCH_ACCURATE_BOMB');
}

/** Owner 10-15 (hand-off at destination card): the client-DERIVED catch target for a hand-off to the standing player
 *  on `square`. Same shared stack (tackle zones unless Nerves of Steel, Disturbing Presence, Pouring Rain, Extra Arms);
 *  Diving Catch does NOT apply to CATCH_HAND_OFF [ffb-common skill/common/DivingCatch.java:35-40], and neither bb2025
 *  mode-only modifier ("Inaccurate Pass or Scatter", "Blast It!") names the hand-off mode. ⚖ Preview only. */
export function handOffCatchTargetAt(game: GameJson, square: [number, number]): number | null {
  return accurateCatchTargetAt(game, square, 'CATCH_HAND_OFF');
}

export interface FreeSelectPassRollTag {
  pass?: number;
  catch?: number;
}

/** W29 free-select presentation seam. THROW values come only from passRollSquares; PASS/BOMB catch values come
 *  only from the cited calculators above. UAT row D suppresses each noise-only 2+ tag on this surface. Keeping the
 *  filter here (rather than the renderer) leaves ffb-pitch formula-free and keeps normal passRollSquares unchanged. */
export function freeSelectPassRolls(
  game: GameJson,
  from: [number, number],
  throwerId: string,
  mode: 'PASS' | 'BOMB',
): Map<string, FreeSelectPassRollTag> {
  const tags = new Map<string, FreeSelectPassRollTag>();
  const catchTarget = mode === 'BOMB' ? bombCatchTargetAt : catchTargetAt;
  for (const [key, pass] of passRollSquares(game, from, throwerId)) {
    const [x, y] = key.split(',').map(Number) as [number, number];
    const caught = catchTarget(game, [x, y]);
    const tag: FreeSelectPassRollTag = {};
    if (pass > 2) tag.pass = pass;
    if (caught != null && caught > 2) tag.catch = caught;
    if (tag.pass != null || tag.catch != null) tags.set(key, tag);
  }
  return tags;
}

/** #151 (owner fg-g759): the accurate-pass THROW target — the single roll shown OVER THE PASSER for a throw from
 *  `from` to `to` by `throwerId`. A single-square read of passRollSquares (#14 — the ⚖-cleared bb2025
 *  PassMechanic.minimumRoll reproduction: PA + distance mod + tackle zones on the thrower). Voss renders the
 *  over-passer chip off this (the catchTargetAt twin over the target), so the throw roll is NOT recomputed in
 *  ffb-pitch (⚖: no renderer-local pass formula = no leak class, per Voss's #77 note). `from` = the passer's throw
 *  square — its current square OR a planner move-waypoint (recomputes the TZ/distance from there for free). Returns
 *  null when `to` is out of range or the thrower has no Passing Ability (auto-fumble → no chip). */
export function passThrowTargetAt(game: GameJson, from: [number, number], to: [number, number], throwerId: string): number | null {
  return passRollSquares(game, from, throwerId).get(`${to[0]},${to[1]}`) ?? null;
}

/** BB2025 Hail Mary Pass is selectable at any on-pitch square and is resolved as a Long Bomb for its
 * minimum-roll presentation (StepHailMaryPass -> PassingDistance.LONG_BOMB). It therefore cannot use the
 * bounded regular-pass map above. The server remains authoritative; this is the same modifier projection used
 * by the ordinary pass destination control, with the HMP Long Bomb base of 5+ (2 + distance modifier 3). */
export function hailMaryPassThrowTarget(
  game: GameJson,
  from: [number, number],
  throwerId: string,
): number {
  return Math.min(6, Math.max(2, 5 + passModifierTotal(game, from, throwerId, 'B', false)));
}

export interface PassDestinationRollPreview {
  throwSquare: [number, number];
  targetSquare: [number, number];
  throwRoll: number;
  catchRoll: number | null;
  /** Owner 10-15: the Disturbing Presence count inside `throwRoll` (opposing DP within 3 of the throw square; the same
   *  disturbingPresencesAt term passModifierTotal adds). Absent when 0. */
  throwDisturbingPresence?: number;
  /** Owner 10-15: the Disturbing Presence count inside `catchRoll` (opposing DP within 3 of the catcher). Absent when 0
   *  or when there is no catch roll. */
  catchDisturbingPresence?: number;
}

/** Keep the TTM requirement clear of the held-player marker over the thrower.
 * Ordinary Pass/Bomb requirements remain attached to the player making the throw. */
export function throwRollCueSquare(
  preview: PassDestinationRollPreview | null | undefined,
  mode: 'PASS' | 'BOMB' | 'TTM_LANDING' | 'HAIL_MARY_PASS',
): [number, number] | null {
  if (!preview) return null;
  return mode === 'TTM_LANDING' ? preview.targetSquare : preview.throwSquare;
}

/** One presentation-only projection for a nominated or committed throw destination. The throw requirement is
 *  always derived from the actual/planned throw square. A catch requirement exists only when the destination is
 *  occupied by a standing player; empty turf therefore keeps its Pass N+ cue without inventing a Catch roll. */
export function passDestinationRollPreview(
  game: GameJson,
  from: [number, number],
  to: [number, number],
  throwerId: string,
  mode: 'PASS' | 'BOMB' | 'TTM_LANDING' | 'HAIL_MARY_PASS' = 'PASS',
): PassDestinationRollPreview | null {
  const throwRoll = mode === 'TTM_LANDING'
    ? ttmThrowTargetAt(game, from, to, throwerId)
    : mode === 'HAIL_MARY_PASS'
      ? hailMaryPassThrowTarget(game, from, throwerId)
      : passThrowTargetAt(game, from, to, throwerId);
  if (throwRoll == null) return null;
  const catchRoll = mode === 'TTM_LANDING'
    ? null
    : mode === 'BOMB' ? bombCatchTargetAt(game, to) : catchTargetAt(game, to);
  // Owner 10-15: the Disturbing Presence part of each number, from the SAME count the numbers were built from.
  const throwDisturbingPresence = disturbingPresencesAt(game, throwerId, from);
  const catcher = catchRoll != null ? accurateCatcherAt(game, to) : undefined;
  const catchDisturbingPresence = catcher ? disturbingPresencesAt(game, catcher.playerId, to) : 0;
  return {
    throwSquare: [from[0], from[1]],
    targetSquare: [to[0], to[1]],
    throwRoll,
    catchRoll,
    ...(throwDisturbingPresence > 0 ? { throwDisturbingPresence } : {}),
    ...(catchDisturbingPresence > 0 ? { catchDisturbingPresence } : {}),
  };
}

// #73: bb2025 canAlwaysAssistFouls is granted by EXACTLY ONE skill — Put the Boot In (PutTheBootIn.java:17
// `registerProperty(canAlwaysAssistFouls)`; unlike bb2016/2020 it is NOT gated on a game option, bb2025
// SkillMechanic.canAlwaysAssistFoul:88) — and CANCELLED by an adjacent enemy carrying Defensive
// (Defensive.java:19 `CancelSkillProperty(canAlwaysAssistFouls)`). Capability mirrors (add here if a future
// bb2025 skill registers the same property), same one-place pattern as CAN_STAND_UP_FOR_FREE_SKILLS.
const CAN_ALWAYS_ASSIST_FOUL_SKILLS = ['Put the Boot In'];
const CANCELS_ALWAYS_ASSIST_FOUL_SKILLS = ['Defensive'];

/** A player EXERTS a tacklezone (mirror of bb2025 PlayerState.hasTacklezones and its distracted flags).
 *  Existing settled-view callers retain the STANDING-only predicate used by tackleZonesAdjacentTo /
 *  pickupTargetAtBall: the transient MOVING/BLOCKED bases upstream also accepts never occur while choosing a
 *  foul. Send-time mirrors such as Gaze may opt into those transient bases without duplicating state bits. */
export function exertsTacklezone(ps: number | undefined, includeTransientBases = false): boolean {
  const st = ps ?? 0;
  const base = baseState(st);
  const hasTacklezoneBase = base === BASE_STANDING
    || (includeTransientBases && (base === BASE_MOVING || base === BASE_BLOCKED));
  return hasTacklezoneBase && !(st & FLAG_CONFUSED) && !(st & FLAG_HYPNOTIZED);
}

/** Players of one side (home iff `wantHome`) exerting a tacklezone on `coord` (Chebyshev-1). Mirror of
 *  UtilPlayer.findAdjacentPlayersWithTacklezones(team, coord) — includes any such player, does NOT exclude the
 *  fouler/victim (the server's assist geometry counts them too; they are filtered by side/state where needed). */
function tzPlayersAdjacent(game: GameJson, coord: [number, number], wantHome: boolean): PlayerDataLike[] {
  const out: PlayerDataLike[] = [];
  for (const p of (game.fieldModel?.playerDataArray ?? []) as PlayerDataLike[]) {
    if (playerSideIsHome(game, p.playerId) !== wantHome || !exertsTacklezone(p.playerState)) continue;
    const pos = normSquare(p.playerCoordinate);
    if (pos && chebyshev(coord, pos) === 1) out.push(p);
  }
  return out;
}

/** Base (current, injury-adjusted) armour value of a roster player — the AV the server breaks. Read from the
 *  authoritative team roster (same source markings.ts uses), NOT fieldModel.playerDataArray. */
function rosterArmour(game: GameJson, playerId: string): number {
  const all = [...game.teamHome.playerArray, ...game.teamAway.playerArray];
  const player = all.find((p) => p.playerId === playerId);
  return player ? effectiveArmour(player) : 0;
}

/** #73 (owner 07-18): the client-DERIVED foul armour-break target — the minimum 2d6 an armour roll must reach to
 *  break the DOWN `defenderId`'s armour when `attackerId` FOULS it. The foul analog of the planner dodge chip.
 *  ⚠ Unlike dodge (server-sent per MoveSquare.minimumRollDodge), NO pre-foul armour target is on the wire — the
 *  server computes it only at foul RESOLUTION — so it MUST be derived here, reproduced EXACTLY from the bb2025
 *  armour-foul path (⚖ fidelity corollary — the server still rolls the real armour):
 *   • BREAK CONDITION [ffb-common mixed/StatsMechanic.armourIsBroken, @RulesCollection BB2025]: `reduceArmour(av,8)
 *     <= roll[0]+roll[1]+armorModifierTotal` — bb2025 uses `<=` (NOT bb2016's `<`), so the min 2d6 to break =
 *     `AV − Σ modifiers`. reduceArmour is identity here (Claw's reducesArmourToFixedValue is a BLOCK modifier,
 *     absent on a foul).
 *   • FOUL ASSIST modifiers [InjuryTypeFoul.armourRoll:72-74 → ArmorModifierContext(…, findFoulAssists) →
 *     FoulAssistArmorModifier]: net = offensive − defensive [UtilPlayer.findFoulAssists:287], contributing +net to the
 *     modifier total (each offensive +1, each defensive −1). Offensive assist = an attacker-team TZ-player adjacent
 *     to the VICTIM that is itself unmarked by an enemy TZ, OR carries Put the Boot In (canAlwaysAssistFouls) not
 *     cancelled by an adjacent enemy's Defensive [findOffensiveFoulAssists]. Defensive assist = a defender-team
 *     TZ-player adjacent to the ATTACKER marked by FEWER THAN 2 attacker-team TZ-players [findDefensiveFoulAssists].
 *   • +1 "Foul" bonus [ArmorModifiers(bb2025) StaticArmourModifier "Foul"]: iff GameOption FOUL_BONUS on, OR
 *     FOUL_BONUS_OUTSIDE_TACKLEZONE on AND the attacker has no opposing tacklezone on it. Off in standard BB2025.
 *  NOT baked in: Dirty Player / Sneaky-Git-pair (+1) are the server's SECOND-pass, player-CHOICE (armour-vs-injury),
 *  applied only after the FIRST armour roll FAILS [InjuryTypeFoul.armourRoll:78-93] — unpredictable pre-roll, so
 *  the preview shows the deterministic first-roll target. Defensive-assist geometry reads the attacker's CURRENT
 *  square (exact for an in-place foul; a walk-to-foul preview refreshes as the fouler advances, like the dodge
 *  chip is per-square). Clamped to a 2 floor (2d6 minimum). Returns null when `defenderId` is not a DOWN
 *  (prone/stunned) opponent of `attackerId` (no foul to preview) or the victim has no AV.
 *  ⚠ DRIFT-GUARD (Meero SR-27 FT-1, ML-12 class): the assist counting RE-IMPLEMENTS the shared server util
 *  UtilPlayer.findFoulAssists in TS — faithful now, but a change to the server's foul-assist rule must be mirrored
 *  HERE. Tracked as porting-decisions register row 28 (docs/wiki/porting-decisions.md). */
export function foulArmourTargetAt(game: GameJson, attackerId: string, defenderId: string, usingChainsaw = false): number | null {
  const attackerHome = playerSideIsHome(game, attackerId);
  const defenderHome = playerSideIsHome(game, defenderId);
  if (attackerHome === null || defenderHome === null || attackerHome === defenderHome) return null; // opponents only
  const atk = findPlayer(game, attackerId);
  const def = findPlayer(game, defenderId);
  if (!atk || !def) return null;
  const defBase = baseState(def.playerState);
  if (defBase !== BASE_PRONE && defBase !== BASE_STUNNED) return null; // a foul only hits a DOWN enemy
  const atkCoord = normSquare(atk.playerCoordinate);
  const defCoord = normSquare(def.playerCoordinate);
  if (!atkCoord || !defCoord) return null;
  const av = rosterArmour(game, defenderId);
  if (av <= 0) return null;
  // S42 chainsaw foul, composed as the server does (InjuryTypeFoul.armourRoll:59-71): the Chainsaw skill's +3 goes on the roll,
  // then the foul assists / foul bonus. An UNUSED Iron Hard Skin defender (ignoresArmourModifiersFromSkills) replaces the
  // chainsaw modifier (:60-61) AND the foul assists (ArmorModifierFactory.getFoulAssist:76-78) with its own 0 modifier,
  // so the target is the bare AV. Dirty Player stays out (second pass), as for the plain foul.
  if (usingChainsaw && hasUnusedSkillNamed(game, defenderId, 'Iron Hard Skin')) return Math.max(2, av);

  // OFFENSIVE assists: attacker-team TZ-players adjacent to the VICTIM (≠ the fouler) that are unmarked, or carry
  // Put the Boot In uncancelled by an adjacent enemy's Defensive.
  let offensive = 0;
  for (const p of tzPlayersAdjacent(game, defCoord, attackerHome)) {
    if (p.playerId === attackerId) continue; // the fouler himself is not an assist
    const pos = normSquare(p.playerCoordinate);
    if (!pos) continue;
    const markers = tzPlayersAdjacent(game, pos, defenderHome); // enemy TZ-players marking this assist
    const canAlways = CAN_ALWAYS_ASSIST_FOUL_SKILLS.some((s) => hasSkill(game, p.playerId, s))
      && !markers.some((m) => CANCELS_ALWAYS_ASSIST_FOUL_SKILLS.some((s) => hasSkill(game, m.playerId, s)));
    if (markers.length < 1 || canAlways) offensive++;
  }

  // DEFENSIVE assists: defender-team TZ-players adjacent to the ATTACKER (≠ the victim) marked by <2 attacker-team
  // TZ-players (the fouler counts among those markers — server includes the attacker's own team at the assist).
  let defensive = 0;
  for (const p of tzPlayersAdjacent(game, atkCoord, defenderHome)) {
    if (p.playerId === defenderId) continue; // the victim himself is not a defensive assist
    const pos = normSquare(p.playerCoordinate);
    if (!pos) continue;
    if (tzPlayersAdjacent(game, pos, attackerHome).length < 2) defensive++;
  }

  const netAssists = offensive - defensive;

  // +1 "Foul" bonus — house-rule game options (foulBonus / foulBonusOutsideTacklezone); standard BB2025 = off.
  const opts = (game as { gameOptions?: { gameOptionArray?: { gameOptionId: string; gameOptionValue: string }[] } })
    .gameOptions?.gameOptionArray;
  const optOn = (key: string) => {
    const v = opts?.find((o) => o.gameOptionId === key)?.gameOptionValue;
    return v === 'true' || v === '1';
  };
  const foulBonus = optOn('foulBonus')
    || (optOn('foulBonusOutsideTacklezone') && tackleZonesAdjacentTo(game, attackerId) < 1) ? 1 : 0;

  return Math.max(2, av - netAssists - foulBonus - (usingChainsaw ? 3 : 0));
}

/** A once-per-turn action flag from the acting team's turnData (blitzUsed/foulUsed/handOverUsed/passUsed/
 *  secureTheBallUsed — the server sets these on resolution). side null → treat as used (offer nothing). A rules
 *  gate, not a prediction: it stops offering a spent action so the declare can't be a dead click. */
function teamTurnFlag(game: GameJson, side: boolean | null, flag: string): boolean {
  if (side === null) return true;
  const td = (side ? game.turnDataHome : game.turnDataAway) as Record<string, unknown> | undefined;
  return !!td?.[flag];
}

/** True when `playerId` is the standing ball carrier (on the ball, ball in play & not loose). */
export function isBallCarrier(game: GameJson, playerId: string): boolean {
  const fm = game.fieldModel;
  if (!fm?.ballInPlay || fm.ballMoving) return false;
  const p = findPlayer(game, playerId);
  return !!p && sameSquare(p.playerCoordinate, fm.ballCoordinate);
}

/** The ball is on the pitch and NOT held by anyone (loose/settled on the ground) — so a player could MOVE onto
 *  it, pick it up, THEN pass/hand-off. Owner o66p #15/#16: Pass/Hand-off must be declarable in this case, not
 *  only when already carrying (upstream isPassActionAvailable gates on isBallAvailable, not hasBall). */
function isBallLoose(game: GameJson): boolean {
  const fm = game.fieldModel;
  if (!fm?.ballInPlay) return false;
  const ball = normSquare(fm.ballCoordinate);
  if (!ball) return false;
  // held iff some player stands on the ball square.
  return !((fm.playerDataArray ?? []) as PlayerDataLike[]).some((p) => {
    const pos = normSquare(p.playerCoordinate);
    return pos && pos[0] === ball[0] && pos[1] === ball[1];
  });
}

/** Owner o66p #15/#16: PASS / HAND-OFF are available when the ball is GETTABLE by this player — it carries the
 *  ball, OR the ball is loose on the pitch (pick-up-then-pass). Mirrors upstream isBallAvailable(game, player)
 *  (we don't model the per-square reach — the server validates; this only decides whether to OFFER the declare). */
function ballAvailableTo(game: GameJson, playerId: string): boolean {
  return isBallCarrier(game, playerId) || isBallLoose(game);
}

/** Is there an OPPOSING player (relative to `playerId`) with a tackle zone within 2 squares of the ball? Faithful
 *  mirror of upstream findPlayersWithTackleZonesTwoSquaresAway → findPlayersWithTackleZones(dist 2): a player with
 *  a TZ = base STANDING && !isDistracted() (isDistracted = confused || hypnotized); "within 2" = chebyshev 1..2 of
 *  the ball (findAdjacentCoordinates distance 2 excludes the centre). All inputs are server state (ball coord +
 *  player positions/states) — a geometry read, not a prediction. NOTE upstream hardcodes `game.getTeamAway()` as
 *  the opponent set (a home-perspective literal); we use the securer's ACTUAL opponent so it is correct for an
 *  away securer too (the owner's intent: "no opposition tackle zone within 2 of the ball"). */
function opposingTackleZoneNearBall(game: GameJson, playerId: string): boolean {
  const ball = normSquare(game.fieldModel?.ballCoordinate);
  const iAmHome = playerSideIsHome(game, playerId);
  if (!ball || iAmHome === null) return false;
  for (const p of (game.fieldModel?.playerDataArray ?? []) as PlayerDataLike[]) {
    const side = playerSideIsHome(game, p.playerId);
    if (side === null || side === iAmHome) continue; // opponents of the securer only
    const st = p.playerState ?? 0;
    if (baseState(st) !== BASE_STANDING || (st & FLAG_CONFUSED) || (st & FLAG_HYPNOTIZED)) continue; // has a TZ
    const pos = normSquare(p.playerCoordinate);
    if (!pos) continue;
    const d = chebyshev(ball, pos);
    if (d >= 1 && d <= 2) return true;
  }
  return false;
}

/** Big Guy = the position KEYWORD (upstream Keyword.BIG_GUY). Keywords live on the roster position, not the field
 *  player, so look up the player's positionId in the team roster's positionArray. */
function isBigGuy(game: GameJson, playerId: string): boolean {
  const side = playerSideIsHome(game, playerId);
  if (side === null) return false;
  const team = (side ? game.teamHome : game.teamAway) as {
    playerArray?: { playerId: string; positionId?: string | number }[];
    roster?: { positionArray?: { positionId?: string | number; keywords?: string[] }[] };
  };
  const player = (team.playerArray ?? []).find((p) => p.playerId === playerId);
  if (!player) return false;
  const pos = (team.roster?.positionArray ?? []).find((q) => String(q.positionId) === String(player.positionId));
  return (pos?.keywords ?? []).includes('Big Guy');
}

// Activation-starting negatraits. "Activate" is an explicit zero-route affordance for a standing Big Guy: it declares
// removeConfusion, the one declaration the server rolls the trait for with no move step (StepInitSelecting hands it
// straight to the activation steps, StepEndSelecting then ends the action); the server stays the sole owner of the roll.
// Always Hungry is excluded because it is checked when Throw Team-Mate is attempted, not when the player activates.
// Blood Lust is excluded: after a failed roll the server rewrites the non-moving action to MOVE (StepEndSelecting),
// so the player does move. Wild Animal is excluded: bb2025 has no Wild Animal activation step, so the declaration
// would spend the activation with no roll. A player with either skill gets no Activate row, whatever else they have.
const BIG_GUY_ACTIVATION_NEGATRAITS = [
  'Animal Savagery', 'Bone Head', 'Really Stupid', 'Take Root', 'Unchannelled Fury',
] as const;
const BIG_GUY_ACTIVATE_EXCLUDED_SKILLS = ['Blood Lust', 'Wild Animal'] as const;

/** `CoachAction.ruleId` of the Big Guy Activate row (a `move` declare the view arms the store's activate intent for). */
export const BIG_GUY_ACTIVATE_RULE_ID = 'bigGuyActivate';

function hasBigGuyActivationNegatrait(game: GameJson, playerId: string): boolean {
  if (BIG_GUY_ACTIVATE_EXCLUDED_SKILLS.some((skill) => hasSkill(game, playerId, skill))) return false;
  return BIG_GUY_ACTIVATION_NEGATRAITS.some((skill) => hasSkill(game, playerId, skill));
}

/** Spec S23: the one label for the roll-and-end row on every surface (menu row, rail End row, confirm card) —
 *  `Roll Bone Head & End Activation`, several negatraits joined with ` / `, `Roll & End Activation` if none is readable. */
export function bigGuyRollEndLabel(game: GameJson | null | undefined, playerId: string): string {
  const owned = game && playerId ? BIG_GUY_ACTIVATION_NEGATRAITS.filter((skill) => hasSkill(game, playerId, skill)) : [];
  return owned.length ? t('hud.actions.text.rollP0EndActivation', { p0: owned.join(' / ') }) : t('hud.actions.text.rollEndActivation');
}

/** SECURE THE BALL availability — a FAITHFUL port of upstream LogicModule.isSecureTheBallActionAvailable:332
 *  (owner 2026-07-14 #8, option A = match the official client, reading server state not predicting): the ball is
 *  IN PLAY **and MOVING**, the team hasn't secured this turn, the player is not a Big Guy, does not hold
 *  preventSecureTheBallAction (bb2025 Unsteady / No Ball / Ball & Chain — verified upstream), AND there is no
 *  opposing tackle zone within 2 squares of the ball. (Owner o66j earlier fixed the ball-state gate: it was
 *  wrongly on isBallCarrier — a SETTLED ball — the opposite of `ballMoving`.) */
function isSecureTheBallAvailable(game: GameJson, playerId: string): boolean {
  const fm = game.fieldModel;
  if (!fm?.ballInPlay || !fm.ballMoving) return false; // in play AND moving (loose/bouncing)
  if (teamTurnFlag(game, playerSideIsHome(game, playerId), 'secureTheBallUsed')) return false;
  // preventSecureTheBallAction holders (bb2025): Unsteady, No Ball, Ball & Chain.
  if (hasSkill(game, playerId, 'unsteady') || hasSkill(game, playerId, 'No Ball') || hasSkill(game, playerId, 'Ball and Chain')) return false;
  if (isBigGuy(game, playerId)) return false;
  if (opposingTackleZoneNearBall(game, playerId)) return false;
  return true;
}

/**
 * The declarable actions for the current state + selected player. `selectedPlayerId` must be one of the
 * coach's own players (the interaction router gates that); pass '' when no player is selected.
 */
/**
 * The DECLARE rows for one player, from that player's OWN state (standing/prone/carrier/adjacency) — NOT the
 * game's client-state. Factored out so it drives BOTH the fresh SELECT_PLAYER menu AND the mid-activation
 * SWITCH menu (owner o66j #13): while player A is acting the coach may click a DIFFERENT own player B; B's
 * declares must surface so the click can switch to B (the store's `declareAction`→`whenPriorActivationEnded`
 * ends A's activation first, then declares B). Keying this on the player, not on deriveClientState landing in
 * MOVE, is what makes the switch work without a manual End Activation first.
 */
function playerDeclareSet(game: GameJson, playerId: string, p: PlayerDataLike, ctx: ClientStateContext): CoachAction[] {
  const out: CoachAction[] = [];
  const ps = p.playerState ?? 0;
  const base = baseState(ps);
  const side = playerSideIsHome(game, playerId);
  const isActing = String((game.actingPlayer as { playerId?: string | null } | undefined)?.playerId ?? '') === playerId;
  // Owner 10-05: "right clicking a currently selected player who has not yet moved ... only offers Jump and End
  // Activation". The server flips a selected player's base to MOVING (0x102) the moment the action is declared, so
  // the standing-only declares below vanished for the acting player even though nothing had been spent yet
  // (pristineActivationTypeTransitions re-filters this set to the server-legal action changes). Upstream's
  // predicates read PlayerState.isAbleToMove() = STANDING || MOVING || PRONE, so MOVING counts as standing here.
  const standing = base === BASE_STANDING || (isActing && base === BASE_MOVING);
  const prone = base === BASE_PRONE;
  // Owner 2026-07-13 (#10 part 1): a player that is NOT ACTIVE (0x100 clear) can't be activated — upstream gates
  // every declare on isActive(). Offer nothing for an inactive player (a stun-recovering / missed-turn player, OR
  // one that has already acted) so the menu never surfaces a Stand Up/Move the server rejects (dead click). The
  // CURRENTLY-ACTING player is EXEMPT: their activation is in progress. Verified against the corpus: a stand-up-
  // able prone player is 0x103 (ACTIVE), so the gate correctly ALLOWS it; a2 switch-player + inactive-own tests
  // exercise the active/inactive branches. (The bit is set for both teams at a turn flip, but availableActions
  // only builds for MY side on MY turn, so the raw !active read is safe here.)
  if (!(ps & FLAG_ACTIVE) && !isActing) return out; // not activatable → no declares
  // Squig Rage (PR #369 bb2025 SelectLogicModule.actionContext): a player who must roll is offered ONLY the roll
  // (early return before every other row). Key 5, label "Roll for Squig Rage" (ClientStateSelect itemConfigs).
  if (base !== BASE_STUNNED && squigRollRequired(game, playerId)) {
    out.push({
      action: 'squigRage', get label() { return t('hud.actions.text.rollForSquigRage'); }, kind: 'declare', enabled: true,
      ffbAction: 'SQUIG_RAGE',
    });
    return out;
  }
  // Owner 2026-08-22 / 09-28 (Spec S15B, option B): an otherwise-normal standing Big Guy with an activation
  // negatrait gets an explicit top-row Activate affordance. It declares the ordinary `move` (exactly one
  // clientActingPlayer): a declaration does NOT roll, the server rolls Animal Savagery / Bone Head / Really Stupid /
  // etc. before the first move step. `ruleId: 'bigGuyActivate'` tells the view which `move` row was clicked (Activate
  // vs the ordinary Move below) so the store can hold an ACTIVATE INTENT: End Activation with no step made then sends
  // removeConfusion (roll and end, `gameStore.endActivation`) instead of the no-roll cancel. Nothing is mutated
  // locally. Negative-state players retain the Recover rail instead.
  const negativeState = !!(ps & (FLAG_CONFUSED | FLAG_HYPNOTIZED | FLAG_EYE_GOUGED));
  // Only a surface that can hold the intent and roll on End says so by carrying the `bigGuyActivateRollPlayerId` key in
  // its context (SpectateView always does, null when no intent is live; `undefined` counts as absent). Classic's context omits it and cannot honour
  // the row, so it gets no Activate row; its ordinary Move row is unchanged.
  const pinnedNow = !!(ps & (FLAG_ROOTED | FLAG_CHOMPED)); // PlayerState.isPinned
  if (ctx.bigGuyActivateRollPlayerId !== undefined
      && standing && !pinnedNow && !negativeState && isBigGuy(game, playerId) && hasBigGuyActivationNegatrait(game, playerId)) {
    out.push({
      action: 'move', get label() { return t('hud.actions.text.activate'); }, kind: 'declare', enabled: true, ruleId: BIG_GUY_ACTIVATE_RULE_ID,
      reason: 'Roll on the first step, or when you end the activation without moving',
    });
  }
  // A.4 NEGATRAIT RIDER — Recover (removeConfusion). Owner 2026-07-13 (cited fidelity fix): a confused (0x200)
  // active (0x100) non-prone player is offered Recover ALONGSIDE the normal action set — NOT Recover-only. The
  // old short-circuit (return after pushing Recover) was a DIVERGENCE: upstream bb2025 SelectLogicModule adds
  // RECOVER (isRecoverFromConfusionActionAvailable) independently, and Move/Block/Blitz/Foul/Pass gate on
  // LogicModule predicates that do NOT check isConfused (isMoveActionAvailable == PlayerState.isAbleToMove(),
  // isBlock/Blitz/FoulActionAvailable — all verified against upstream: none exclude confused). So a confused
  // player keeps the full predicate-gated set. Recover pushed first (menu order); no early return — the
  // standing/prone declares below build as normal.
  // Owner 2026-08-13: offer Recover for THREE statuses, same `removeConfusion` declare (SelectLogicModule(bb2025):169,
  // offered at :352-354), each base != PRONE — predicates verbatim from LogicModule.java:
  //   confusion :485-491 = isConfused(0x200) && isActive(0x100) && !preventRecoverFromConcusion
  //   gaze      :493-498 = isHypnotized(0x800)                  && !preventRecoverFromGaze     (⚠ NO isActive)
  //   eye-gouge :670-675 = isEyeGouged(0x20000) && isActive(0x100)                             (no property guard)
  // preventRecover* grantor (bb2025) = Ball and Chain only ⇒ guards confusion+gaze, NOT eye-gouge.
  const recoverFromConfusion = !!(ps & FLAG_CONFUSED) && !!(ps & FLAG_ACTIVE) && !preventsRecoverFromConfusion(game, playerId);
  const recoverFromGaze = !!(ps & FLAG_HYPNOTIZED) && !preventsRecoverFromGaze(game, playerId);
  const recoverFromEyeGouge = !!(ps & FLAG_EYE_GOUGED) && !!(ps & FLAG_ACTIVE);
  if (!prone && (recoverFromConfusion || recoverFromGaze || recoverFromEyeGouge)) {
    out.push({ action: 'removeConfusion', get label() { return t('hud.actions.text.recover'); }, kind: 'declare', enabled: true });
  }
  // A prone player may Stand Up (stand and stop). Upstream ALSO offers MOVE and BLITZ from prone —
  // isMoveActionAvailable/isBlitzActionAvailable gate on PlayerState.isAbleToMove() which is TRUE for
  // PRONE (base STANDING|MOVING|PRONE), the server folding the stand-up into the first move/blitz square.
  // RULING (upstream source, 2026-07-11): a prone blitz emits plain `blitzMove`, NOT `standUpBlitz`.
  // MENU ORDER — #187 (owner-ruled reorder, 2026-07-28): for a prone player the menu now leads with Move, then
  // "Stand up and End Activation", then the rest ending with Foul (push-order: move · standUp+endActivation · … ·
  // foul). SUPERSEDES the o66ad #8 order (Stand Up · Move · Block · …). The standUp/move DISTINCTION (owner #9,
  // 2026-07-14, REVERTS 0ca53a54) is UNCHANGED: the explicit "Stand up and End Activation" declares the rigid
  // `standUp` action = STAND AND END the activation (StepEndSelecting, the old/validated behavior), NOT a
  // move-wired stand-into-move; a single-click / the "Move" entry declares `move` directly (SpectateView; the
  // server folds the 3-MA stand into the first move square) = stands and WALKS. Reverting the stand-into-move
  // also kills #15 (the stood-up-in-place state that illegally re-offered plain Block). Both entries shown for
  // prone (owner: show both). clientStateMachine maps `standUp`→MOVE transiently; StepEndSelecting then ends it.
  if (standing || prone) {
    // Owner ruling 08-17 (supersedes 2026-08-05 label-prefix): a prone free-stand (Jump Up) no longer prefixes
    // row text — it renders the skill icon inline, MOVE ROW ONLY. Other rows below are plain labels again.
    const jumpUpFreeStand = prone && canStandUpForFree(game, playerId);
    // Audit review 11-12 (P3): bb2025 SelectLogicModule.isMoveActionAvailable:384-388 = PlayerState.isAbleToMove, which
    // excludes a pinned (Rooted / Chomped) player (PlayerState.java:243-245, 268-270). A pinned player keeps Block,
    // Blitz (LogicModule.isBlitzActionAvailable: `isAbleToMove || playerCanNotMove`), Foul and the rest below.
    if (!pinnedNow) out.push({ action: 'move', get label() { return t('hud.actions.text.move'); }, kind: 'declare', enabled: true, icon: jumpUpFreeStand ? 'Jump Up' : undefined });
    // Owner 08-24: Pogo/Leap are first-class activation choices, not acting-player-only UI decorations. Selecting
    // this row sends Move with leaping=true; ordinary Jump appears here only when a down adjacent player enables it.
    const jump = jumpActionOffer(game, playerId, 'activation');
    if (jump) out.push(jump);
    // #187: Move leads; Stand-up-and-End follows (prone-only; the distinct stand-&-END item vs a bare Move = stand-and-walk, #97).
    if (prone) out.push({ action: 'standUp', get label() { return t('hud.actions.text.standUpAndEnd'); }, kind: 'declare', enabled: true });
    // Owner 2026-07-14 (#12): a PRONE player gets the full MOVE-FAMILY declare set, not just Stand Up + Move —
    // upstream's availability predicates make Foul/Pass/Hand-off/Gaze/Throw-Team-Mate available from prone (the
    // server folds the 3-MA stand-up into the action). Cited vs LogicModule.java: isFoulActionAvailable (L355 —
    // NO prone check), isPassActionAvailable (L375) / isHandOverActionAvailable (L397) / isThrowTeamMateAction-
    // Available (L407/434) all gate on PlayerState.isAbleToMove() which is TRUE for PRONE, and Gaze defers to the
    // move-family (canGaze, no prone exclusion). So the guards below drop `standing &&` — we are already inside
    // the `standing || prone` block, so removing it means "standing OR prone". STILL standing-only (cited): BLOCK
    // (L282 excludes PRONE unless canStandUpForFree/Jump-Up), THROW BOMB (L319 !isProneOrStunned). #218 (Meero SR-219):
    // Secure the Ball is NOT standing-only — `isSecureTheBallActionAvailable` (LogicModule.java:332) has NO stance
    // clause. Deliberate-absence proof (MS-2): `isThrowBombActionAvailable` sits directly above it at :319 WITH
    // `!isProneOrStunned()` — upstream writes stance guards where it intends them, so secureTheBall's `standing &&`
    // was a client invention, dropped below (offered from prone; stunned/inactive still excluded by the enclosures).
    // `block` (binding §5); each server-mirrored block alternative adds a flavor item whose flag rides sendBlock.
    // #50 (SR-10/SL-1): a PRONE player who can STAND UP FOR FREE (Jump Up) may ALSO declare Block — the server
    // folds the free stand into a plain `block` from prone (ADJACENT only; a prone player who must MOVE to a
    // target is a Blitz, handled below via blitzMove). Mirrors upstream `isBlockActionAvailable`
    // (LogicModule.java:288-291): PRONE excluded from Block UNLESS `canStandUpForFree`. The client was too
    // RESTRICTIVE — it failed to OFFER a block the server already accepts (fidelity corollary). #58 §7.1 (Yularen
    // 07-22): the adjacent-enemy count now uses the upstream-EXACT `adjacentBlockableEnemyIds` (canBeBlocked =
    // STANDING||MOVING) shared with #58, discharging #50's disclosed STANDING-only narrowing (behaviour-identical
    // in practice — an opponent is never MOVING on my turn — but faithful; the defender click-target gate is a
    // separate surface, unchanged).
    // #183/BA-1 (Meero SR-173): the `'blitz'` (Blitz! kickoff) turnMode forbids a standalone Block — gate the branch,
    // which also covers the property-keyed alternatives and the separate Chomp entry below.
    if (blockActionAllowed(game) && (standing || (prone && canStandUpForFree(game, playerId))) && adjacentBlockableEnemyIds(game, playerId).length > 0) {
      out.push({ action: 'block', get label() { return t('hud.actions.text.block'); }, kind: 'declare', enabled: true });
      // #207/SR-241: the four block-alternative rows use the same property-keyed offer set as the Blitz chooser.
      // Every row still declares NORMAL `block`; only the later clientBlock's existing USING_* flag changes.
      for (const offer of blockAlternativeOffers(game, playerId)) {
        out.push({ action: 'block', label: offer.label, kind: 'declare', enabled: true, blockKind: offer.kind });
      }
      // Chomp stays a separate menu row outside #207's four-property chooser set. Upstream adds it when
      // specialBlocksAvailable && isChompAvailable (bb2025/SelectLogicModule.java:372-374), and the block/blitz
      // plugin uses that same predicate (bb2025/BlockLogicExtensionPlugin.java:49-53). Grantor, adjacency and
      // once-per-pair bookkeeping are cited at chompAvailable (LogicModule.java:735-752; MonstrousMouth.java;
      // FieldModel.java:1069-1071). The row remains a plain `block` declare carrying only blockKind:'chomp'.
      if (chompAvailable(game, playerId)) {
        out.push({ action: 'block', label: BLOCK_KIND_LABEL.chomp, kind: 'declare', enabled: true, blockKind: 'chomp' });
      }
    }
    // Look Into My Eyes is a wide-rail election, not a top-level skill declaration. A fresh carrier must
    // choose the ordinary parent action first; only its exact acting-player echo may surface the property-map
    // election below. The declared-state `starUseSkill` row remains mounted for reconnect parity.
    // #181 (B, Meero SR-152/154): STAR SELECT declares. The pure layer decides offerability + what the action IS;
    // the view supplies its target (order66Interaction's star-block branch, or Fives' keg arm). Each sends the exact
    // wire its upstream popup pick sends (SelectLogicModule bb2025) and gates on an unused-property predicate.
    // THREE top-level select declares live here: Vicious Vines, The Flashing Blade, Beer Barrel Bash! (keg).
    // ⚠ Putrid Regurgitation is NOT a select declare — it is a MID-ACTIVATION follow-up
    // (`PutridRegurgitationBlitzLogicModule.isPutridRegurgitationAvailable` = !isMoveAvailable && hasBlocked() &&
    // unused canUseVomitAfterBlock), its base `isPutridRegurgitationAvailable()` returns false, and its BLOCK
    // variant is already server-driven (the skillUse dialog, PR-2 live) — a different CONTEXT, routed to Meero, not
    // a fourth entry here. ⚠ Keg came home HERE (SR-154): I first routed it to a `playerThrowKeg` reuse that turned
    // out to be DEAD CODE — a dead function read as a contract.
    // Owner 09-28 (Spec S5 fix, coordinator review): each predicate computed ONCE and reused below for the
    // "Not Available" row's own enabled-check — these used to run twice per call.
    const viciousVinesOk = viciousVinesAvailable(game, playerId);
    const theFlashingBladeOk = theFlashingBladeAvailable(game, playerId);
    const beerBarrelBashOk = beerBarrelBashAvailable(game, playerId);
    const kickEmBlockOk = kickEmBlockAvailable(game, playerId);
    const kickEmBlitzOk = kickEmBlitzAvailable(game, playerId);
    const furiousOutburstOk = furiousOutburstAvailable(game, playerId);
    const thenIStartedBlastinOk = thenIStartedBlastinAvailable(game, playerId);
    if (viciousVinesOk) out.push({ action: 'viciousVines', get label() { return t('hud.actions.text.viciousVines'); }, kind: 'declare', enabled: true });
    if (theFlashingBladeOk) out.push({ action: 'theFlashingBlade', get label() { return t('hud.actions.text.theFlashingBlade'); }, kind: 'declare', enabled: true });
    // Beer Barrel Bash! (Meero SR-154): a plain top-level declare, `throwKey` (the upstream `PlayerAction.THROW_KEG`
    // JSON key — an upstream TYPO, sent verbatim). Enters the THROW_KEG state; Fives' target-arm sends
    // CLIENT_THROW_KEG{target} on the target click (co-land seam, cross-referenced). ⚠ leaping fidelity: the generic
    // `declareAction` send passes `leaping: isJumping()` while upstream passes false for the keg — these AGREE
    // because a fresh select-menu declare has no jump toggled (isJumping reads the mid-move leaping flag, which is
    // clear before the first move); checked, not assumed, per the invisible-divergence lesson this seam taught.
    if (beerBarrelBashOk) out.push({ action: 'throwKey', get label() { return t('hud.actions.text.throwKeg'); }, kind: 'declare', enabled: true });
    // Star S8 SELECT declares (bb2025 SelectLogicModule:80-87/:212-244): each sends its exact PlayerAction wire
    // token via the generic declare (leaping=false, matching upstream's literal `false` argument). Blastin' is
    // the pair declare — declareAction chases the acting-player command with the skill's CLIENT_USE_SKILL
    // (SelectLogicModule:240-244); the server flips turnMode:thenIStartedBlastin for the target beat.
    if (kickEmBlockOk) out.push({ action: 'kickEmBlock', get label() { return t('hud.actions.text.kickEm'); }, kind: 'declare', enabled: true });
    if (kickEmBlitzOk) out.push({ action: 'kickEmBlitz', get label() { return t('hud.actions.text.kickEmBlitz'); }, kind: 'declare', enabled: true });
    if (furiousOutburstOk) out.push({ action: 'furiousOutburst', get label() { return t('hud.actions.text.furiousOutburst'); }, kind: 'declare', enabled: true });
    if (thenIStartedBlastinOk) out.push({ action: 'thenIStartedBlastin', get label() { return t('hud.actions.text.blastinSolvesEverything'); }, kind: 'declare', enabled: true });
    // #58 (SR-54): MULTIPLE BLOCK — a `canBlockTwoAtOnce` carrier (the BB2025 "Multiple Block" skill) with >1
    // adjacent blockable opponent may block TWO at once. Mirrors upstream `isMultiBlockActionAvailable`
    // (LogicModule.java:300-316), NARROWED to the canBlockTwoAtOnce limb only — CITE-THE-MECHANISM (ML-9): the
    // disjunction's other limb `canBlockMoreThanOnce` has exactly one BB2025 grantor, Ball & Chain, which ALSO
    // registers `CancelSkillProperty(canBlockMoreThanOnce)` (bb2025/BallAndChain:32+:42) → provably dead on our
    // ruleset; and `providesMultipleBlockAlternative` (the Stab-alt branch) has ZERO BB2025 grantors (only
    // bb2020/Stab:31). Both omitted as UNREACHABLE-by-construction, NOT unsafe — the cancel-checks are what make
    // upstream's disjunction safe; re-open if a BB2025 skill grants either property. ML-11: cancel semantics are
    // NOT on the wire (the client sees skillArray strings only), so the canceller-set for canBlockTwoAtOnce is an
    // explicit EMPTY-but-cited set (nothing cancels it on BB2025 today; one place to extend). Same #50 clauses
    // (isActive via the :787 gate; PRONE ⇒ canStandUpForFree). Count via the shared canBeBlocked helper (§7.1).
    // clientStateMachine:125 routes `multipleBlock` → SYNCHRONOUS_MULTI_BLOCK for this carrier.
    if (blockActionAllowed(game) // #183/BA-1: no standalone Multiple Block in the Blitz! kickoff (turnMode 'blitz')
        && (standing || (prone && canStandUpForFree(game, playerId)))
        && hasSkill(game, playerId, 'Multiple Block') // canBlockTwoAtOnce grantor; canceller-set = {} (BB2025: nothing cancels it)
        && adjacentBlockableEnemyIds(game, playerId).length > 1) {
      out.push({ action: 'multipleBlock', get label() { return t('hud.actions.text.multipleBlock'); }, kind: 'declare', enabled: true });
    }
    // A.4 BLITZ: Move + one block if the team hasn't blitzed this turn AND a standing enemy sits within move
    // distance (owner o66ad #8 — no dead Blitz declare when nobody's reachable). Declare `blitzMove`; the server
    // surfaces selectBlitzTarget → the target/reach is picked + validated server-side (never predicted).
    if (!teamTurnFlag(game, side, 'blitzUsed') && blitzableEnemyExists(game, playerId, p)) {
      // Owner o66w (RE-CORRECTED from source + live): a prone Blitz declares `blitzMove`, NOT `standUpBlitz`.
      // Fork StepEndSelecting: standUpBlitz → setBlitzUsed + endGenerator = "stand up AND END blitz" (skill-gated,
      // ends the activation — the owner-observed bug). blitzMove → blitzMoveGenerator = the real move+block, with
      // the 3-MA stand-up folded into the first squares. So the SAME declare stands + walks + blocks from prone.
      out.push({ action: 'blitzMove', get label() { return t('hud.actions.text.blitz'); }, kind: 'declare', enabled: true });
    }
    // HYPNOTIC GAZE (owner o66al): a player carrying the skill may GAZE — verbatim-shaped on upstream's blitz
    // (SelectLogicModule bb2025: `case GAZE → sendActingPlayer(GAZE_MOVE)`; GazeMoveLogicModule extends
    // MoveLogicModule, so it WALKS like a move, then a click on an ADJACENT enemy fires the gaze → CONFUSED on the
    // server roll). Offered for a standing gazer with a standing enemy within move distance (same gate as Blitz).
    // Audit 11-12: bb2025 GameMechanic.isGazeActionAllowed:73-77 - not PRONE unless ALLOW_SPECIAL_ACTIONS_FROM_PRONE
    // (the server accepts any declaration). BB2025 only (audit round 2): bb2020 GameMechanic.isGazeActionAllowed:71-73
    // has no stance limb; another / absent version keeps the pre-audit behaviour. The reach bound stays (owner o66al).
    if (chargeRestrictedSpecialActionAllowed(game)
        && (!prone || rulesVersionOf(game) !== 'BB2025' || gameOptionEnabled(game, 'allowSpecialActionsFromProne'))
        && hasSkill(game, playerId, 'hypnoticGaze') && blitzableEnemyExists(game, playerId, p, false)) {
      out.push({ action: 'gazeMove', get label() { return t('hud.actions.text.hypnoticGaze'); }, kind: 'declare', enabled: true });
    }
    // FOUL (owner o66j #8 + o66r #6/#12): a standing player may Foul once per turn (foulUsed) whenever a DOWN
    // enemy exists to WALK to — NOT only when already adjacent (that blocked walk-to-foul). Declared `foulMove`
    // (moving variant → walk to the victim); the boot rides the target click (router gates adjacency there).
    // #41 (2026-07-16): once-per-turn — hide Foul after the team has fouled, UNLESS this actor has "Sneakiest of
    // the Lot" (NamedProperties.allowsAdditionalFoul, the only skill granting it) → a legit 2nd foul. Mirrors the
    // server gate `!foulUsed || hasSkillProperty(allowsAdditionalFoul)` (StepInitSelecting:220-221 / LogicModule:363).
    if (chargeRestrictedSpecialActionAllowed(game)
        && (!teamTurnFlag(game, side, 'foulUsed') || hasSkill(game, playerId, 'Sneakiest of the Lot')) && hasDownEnemy(game, playerId)) {
      // Owner 09-28 (Spec S4, UAT #4): the label alone tells the coach WHY a second foul is legal — the action
      // token (`foulMove`), enablement and wire are unchanged. Consumers must keep matching on `action`, never
      // on this label text (audited: order66Interaction/moveRail/coachBrain all match `foulMove`, never 'Foul').
      const foulLabel = hasSkill(game, playerId, 'Sneakiest of the Lot') ? t('hud.actions.foulLabel.foulSneakiestOfThe') : 'Foul';
      // S42: the server has ONE foul declare; the chainsaw is a flag on the terminal clientFoul. A Chainsaw carrier
      // therefore gets two rows on the same `foulMove` token, and the row picked is the coach's Foul / Chainsaw choice.
      // P0 10-18 (owner: "Users should be offered Foul (Chainsaw) on the context menu"): the chainsaw row LEADS and reads
      // "Foul (Chainsaw)" (a Looney's foul went out without the saw - g1954531 #322; which control produced the plain pick
      // is not recorded, Astra); the plain row follows.
      if (ctx.foulVariants === true && hasSkill(game, playerId, 'Chainsaw')) {
        out.push({ action: 'foulMove', get label() { return t('hud.actions.text.foullabelChainsaw', { foulLabel }); }, kind: 'declare', enabled: true, usingChainsaw: true });
        out.push({ action: 'foulMove', label: foulLabel, kind: 'declare', enabled: true, usingChainsaw: false });
      } else {
        out.push({ action: 'foulMove', label: foulLabel, kind: 'declare', enabled: true });
      }
    }
    // PASS + HAND-OFF (owner o66ad #8): declarable whenever the ball is GETTABLE (carrying, or loose on the pitch).
    // The No Hands / No Ball / My Ball / Ball and Chain exclusion rides the property-mirror set above; nothing finer
    // gates walk-to-pass / walk-to-hand-off (the server validates pickup + the throw). Each is once per turn.
    // Declared as the MOVING variant (`passMove`/`handOverMove`) so the player may WALK first; the final
    // CLIENT_PASS/CLIENT_HAND_OVER rides the target click, the state being the ack.
    // Star S7 widening: upstream isPass/isPunt/isHandOverActionAvailable (LogicModule.java:375-405) each take a
    // `treacherousAvailable` limb — Hakflem may declare a ball action WITHOUT the ball when an adjacent team-mate
    // carrier can be stabbed for it. The influence labels mirror ClientStateSelect(bb2025):323-339 (" (Treacherous)"
    // on Pass / Shot To Nothing / Hand Over / Punt only — never the bomb variant). Owner sequencing supersedes the
    // upstream auto-pair: the declaration echo opens the unified explicit Treacherous election.
    const treacherous = treacherousAvailable(game, playerId);
    const treacherousSuffix = treacherous ? ' (Treacherous)' : '';
    const ballAvailable = ballAvailableTo(game, playerId) || treacherous;
    // PlayerState.isAbleToMove (PlayerState.java:243-245): standing / moving / prone, active, not pinned.
    const ableToMove = (standing || prone) && !!(ps & FLAG_ACTIVE) && !(ps & FLAG_ROOTED) && !(ps & FLAG_CHOMPED);
    // Audit 11-12: LogicModule.isPassActionAvailable:375-383 / isHandOverActionAvailable:397-405 also require
    // `isAbleToMove() || hasBall || treacherousAvailable` - a pinned player away from the ball has nothing to pass.
    const ballActionStance = ableToMove || isBallCarrier(game, playerId) || treacherous;
    if (ballAvailable && ballActionStance) {
      const regularPassAvailable = !teamTurnFlag(game, side, 'passUsed') && !preventsRegularPassOrHandOver(game, playerId);
      if (regularPassAvailable) {
        out.push({ action: 'passMove', get label() { return t('hud.actions.text.passTreacheroussuffix', { treacherousSuffix }); }, kind: 'declare', enabled: true });
        // Owner 08-21: Shot to Nothing is elected only after the ordinary Pass declaration's exact
        // server echo. It is deliberately absent here: no second declaration row and no pre-ack use.
      }
    }
    /* OWNER AMENDMENTS (08-05; verbatim):
     * 1. "Punt should exist at the start of a player's activation before they move."
     * 2. "Punt should *never* surface mid-move." — any activation progress (currentMove > 0, hasMoved/standing-up spent, any declared-action progression) => NO Punt menu entry, no exceptions.
     * 3. "It *must* be declared at the start of the activation." — Punt is a START-OF-ACTIVATION DECLARE: the declare initiates the punt ACTION (movement then happens INSIDE the declared punt action per the action's own rules, like the pass/hand-off *Move variants); it is not an in-move election.
     * Structural upstream truth: `bb2025/SelectLogicModule.java:41-50,253-319` builds the declare menu only in
     * SELECT_PLAYER. The canonical `declaresAllowed` guard at the `playerDeclareSet` call site closes this port's
     * null/unmapped-action SELECT fallback for every fresh declare. */
    // BB2025 predicate, term-for-term from `LogicModule.isPuntActionAvailable` (`LogicModule.java:385-395`):
    // unused `puntUsed` (`IJsonOption.java:414`); sole canPunt grantor Punt (`skill/bb2025/Punt.java:13-20`);
    // ball available (the HMP twin likewise has no local Treacherous mirror); non-null state; able-to-move OR
    // carrying; prone only with allowSpecialActionsFromProne; and no sole preventer "No Ball"
    // (`skill/bb2025/NoBall.java:18-29`). Declare id is `puntMove` (`PlayerAction.java:34`).
    if (!teamTurnFlag(game, side, 'puntUsed')
        && canPunt(game, playerId)
        && ballAvailable
        && p.playerState != null
        && (ableToMove || isBallCarrier(game, playerId) || treacherous) // S7: :391 `|| treacherousAvailable`
        && (!prone || gameOptionEnabled(game, 'allowSpecialActionsFromProne'))
        && !preventsPuntAction(game, playerId)) {
      out.push({ action: 'puntMove', get label() { return t('hud.actions.text.puntTreacheroussuffix', { treacherousSuffix }); }, kind: 'declare', enabled: true });
    }
    if (ballAvailable && ballActionStance
        && !teamTurnFlag(game, side, 'handOverUsed')
        && !preventsRegularPassOrHandOver(game, playerId)) {
      out.push({ action: 'handOverMove', get label() { return t('hud.actions.text.handOffTreacheroussuffix', { treacherousSuffix }); }, kind: 'declare', enabled: true });
    }
    // THROW BOMB (Bombardier) — verified vs upstream LogicModule.isThrowBombActionAvailable (L319-329):
    // standing (!isProneOrStunned) + the enableThrowBombAction skill property (Bombardier) + !turnData.bombUsed
    // + isBombActionAllowed(turnMode) (this declare set only builds in a selecting turnMode). Declares throwBomb
    // (SelectLogicModule bb2025 L175 `case BOMB -> sendActingPlayer(THROW_BOMB, false)`); the bomber does NOT move
    // (no throwBombMove). The BOMB state (clientStateMachine ACTION_STATE) reuses the PASS range template, and the
    // target click rides CLIENT_PASS (sendPassTarget) — the same command playerThrowBomb sends.
    if (chargeRestrictedSpecialActionAllowed(game)
        && standing && hasSkill(game, playerId, 'bombardier') && !teamTurnFlag(game, side, 'bombUsed')) {
      out.push({ action: 'throwBomb', get label() { return t('hud.actions.text.throwBomb'); }, kind: 'declare', enabled: true });
      // Star S7: SelectLogicModule(bb2025):293-297 — BOMB available + unused canGainHailMary ⇒
      // SHOT_TO_NOTHING_BOMB. Composite: throwBomb declare + paired use-skill (store). No treacherous
      // label influence on the bomb variant (ClientStateSelect(bb2025):323-339 renames pass-side rows only).
      if (hasUnusedGrantor(game, playerId, [SHOT_TO_NOTHING_SKILL])) {
        out.push({ action: 'shotToNothingBomb', get label() { return t('hud.actions.text.shotToNothingBomb'); }, kind: 'declare', enabled: true, ruleId: 'shotToNothing' });
      }
    }
    // ALL YOU CAN EAT (#223b): a separate top-level commitment before bomb one. Upstream SelectLogicModule:207-209
    // sends ALL_YOU_CAN_EAT with leaping=false. The generic declare's isJumping() agrees for this fresh select-menu
    // declare: no jump has been toggled before the activation's first move, so the server-synced leaping flag is false.
    if (allYouCanEatAvailable(game, playerId)) {
      out.push({ action: 'allYouCanEat', get label() { return t('hud.actions.text.allYouCanEat2'); }, kind: 'declare', enabled: true });
    }
    // THROW TEAM-MATE (owner o66am, PASS-rail — verified vs upstream SelectLogicModule bb2025 'case
    // THROW_TEAM_MATE -> sendActingPlayer(THROW_TEAM_MATE_MOVE)'; ThrowTeamMateLogicModule extends MoveLogicModule).
    // Declared throwTeamMateMove; the thrower WALKS adjacent to a Right Stuff team-mate, clicks them (picks them up
    // = CLIENT_THROW_TEAM_MATE{thrownPlayerId}), then targets a LANDING square (CLIENT_THROW_TEAM_MATE{coordinate}).
    // Owner ruling 08-17: TTM was declarable TWICE in one turn (the menu never checked the once-per-turn flag) —
    // gate it exactly like blitzUsed/foulUsed/ktmUsed. Server field CONFIRMED on the wire: TurnData.java:38/239-248
    // (`ttmUsed` + `setTtmUsed` → notifyObservers(ModelChangeId.TURN_DATA_SET_TTM_USED)), JSON key `IJsonOption.
    // TTM_USED` = "ttmUsed" (IJsonOption.java:614), and the client ALREADY wires it identically to blitzUsed —
    // modelChangeProcessor.ts:492 `[ModelChangeId.TURN_DATA_SET_TTM_USED]: turnDataSetter('ttmUsed')` — this menu
    // predicate was the only missing link. Live-verified game 866: commandNr 574 (21:55:57) sent
    // `{"modelChangeId":"turnDataSetTtmUsed","modelChangeKey":"home"/"away",...}` for BOTH sides. KTM already had
    // its `ktmUsed` gate (below, pre-existing) — TTM was the sole gap in the once-per-turn class.
    // Audit 11-12: LogicModule.isThrowTeamMateActionAvailable:407-433 - TtmMechanic.canThrow (bb2025:79-84: not PRONE
    // unless ALLOW_SPECIAL_ACTIONS_FROM_PRONE), an unpinned Right Stuff team-mate on the pitch, and
    // `isAbleToMove() || rightStuffAdjacent`. The server accepts any declaration (bb2025 StepInitSelecting:110-146).
    // Audit round 2: canThrow per ruleset - BB2025 (bb2025/TtmMechanic:79-84) the prone option; BB2020
    // (bb2020/TtmMechanic:81-83) the property and ST 5+, no stance limb; another / absent version as before the audit.
    const ttmVersion = rulesVersionOf(game);
    const ttmStanceOk = ttmVersion !== 'BB2025' || !prone || gameOptionEnabled(game, 'allowSpecialActionsFromProne');
    const ttmStrengthOk = ttmVersion !== 'BB2020' || (() => {
      const roster = findRosterPlayer(game, playerId);
      return !!roster && effectiveStat(roster, 'ST') >= 5;
    })();
    if (!teamTurnFlag(game, side, 'ttmUsed') && hasSkill(game, playerId, 'throwTeamMate') && hasThrowableTeammate(game, playerId)
        && ttmStanceOk && ttmStrengthOk
        && (ableToMove || hasAdjacentThrowableTeammate(game, playerId, false))) {
      out.push({ action: 'throwTeamMateMove', get label() { return t('hud.actions.text.throwTeamMate'); }, kind: 'declare', enabled: true });
    }
    // BB2025 LogicModule.java:472-475 + TtmMechanic.java:74-75: KTM needs its skill, a kickable
    // Right Stuff team-mate, and the acting team's `ktmUsed` flag clear (TurnData.java:460).
    // Audit 11-12: LogicModule.isKickTeamMateActionAvailable:435-468 - an unpinned kickable mate on the pitch and
    // `isAbleToMove() || an adjacent kickable mate with tackle zones` (no stance rule for the kicker).
    if (!teamTurnFlag(game, side, 'ktmUsed')
        && hasSkill(game, playerId, 'kickTeamMate')
        && hasThrowableTeammate(game, playerId)
        && (ableToMove || hasAdjacentThrowableTeammate(game, playerId, true))) {
      out.push({ action: 'kickTeamMateMove', get label() { return t('hud.actions.text.kickTeamMate'); }, kind: 'declare', enabled: true });
    }
    // SECURE THE BALL (owner o66j fix; #8 order = last): grab a LOOSE, MOVING ball (in play + moving + not used
    // this turn) — NOT a settled-carrier action. Occludes whenever the ball isn't a live moving ball. #218 (owner-fg
    // 07-29, Meero SR-219): dropped the client-invented `standing &&` — upstream `isSecureTheBallActionAvailable`
    // (LogicModule.java:332) has NO stance clause, so a PRONE (non-stunned) securer IS offered it. Safe: we're inside
    // the `standing || prone` enclosure (:1133) + the `!(ps & FLAG_ACTIVE)` early-return (:1108), so a STUNNED/inactive
    // player never reaches here ⇒ post-drop = offered to standing-OR-prone only, byte-faithful to upstream's isActive gate.
    if (isSecureTheBallAvailable(game, playerId)) {
      out.push({ action: 'secureTheBall', get label() { return t('hud.actions.text.secureTheBall'); }, kind: 'declare', enabled: true });
    }
    // F2-1 FORGO (owner 11-13 "build forgo"): bb2025 SelectLogicModule.actionContext:365-368, right after
    // SECURE_THE_BALL as upstream; picked, it sends acting(FORGO, false) (:237-239) and the server ends the activation
    // at once (forceDispatch, PlayerAction.java:127-129; bb2025 StepEndSelecting:464-467 sets forgone, pushes the end).
    // Upstream label "Forgo Activation" (bb2025 ClientStateSelect:311-312); a text row, no icon.
    // Owner 11-16: the row is offered to the BALL CARRIER only (the stalling case it exists for); upstream offers it to
    // every standing player, so this is a deliberate narrowing of the menu, not of the rule (forgoAvailable is unchanged).
    // Squig Rage (PR #369 SelectLogicModule:394-398): no Forgo once the roll has activated the player.
    if (!prone && forgoAvailable(game, playerId) && holdsBall(game, playerId) && !squigAwaitingDeclaration(game)) {
      out.push({
        action: 'forgo', get label() { return t('hud.actions.text.forgoActivation'); }, kind: 'declare', enabled: true,
        get reason() { return t('hud.actions.reason.forgoActivation'); },
      });
    }
    // Owner 09-28 (Spec S5, UAT #5; coordinator review 09-28 — ownership gate + ordering + real-condition fixes):
    // a star special rule the LOCAL COACH'S OWN player HAS but cannot elect right now must say so, not vanish
    // (item #2 in the ledger — Nobbla's legitimately-unavailable Kick 'em read as "the rail is broken"). Placed
    // LAST, after every enabled row above, so the disabled rows never land mid-menu; nothing else in this file
    // addresses `out` by index, so appending here is safe.
    // OWNERSHIP GATE (S5.5): `playerDeclareSet` has no other side filter — the SELECT_PLAYER/SWITCH call site in
    // `availableActions()` builds this same set for ANY clicked player, own or opposing. Enabled rows are
    // unaffected (their own predicates already read the model correctly for either side); only these NEW
    // disabled rows are local-coach-only. Context absent (`ctx.myIsHome` undefined, e.g. a bot/harness caller
    // that never supplied one) ⇒ emit none, never guess.
    const mine = ctx.myIsHome != null && side === ctx.myIsHome;
    if (mine) {
      // Coach-elected star DECLARE rows (built above): one disabled row per rule, added ONLY when none of that
      // rule's own rows were just pushed (its exact offer predicate, computed once above and reused here).
      const starRuleNotAvailable: { skills: readonly string[]; label: string; enabledNow: boolean }[] = [
        { skills: CAN_BLOCK_OVER_DISTANCE_SKILLS, get label() { return t('hud.actions.starRuleNotAvailable.viciousVines'); }, enabledNow: viciousVinesOk },
        { skills: CAN_STAB_AND_MOVE_SKILLS, get label() { return t('hud.actions.starRuleNotAvailable.theFlashingBlade'); }, enabledNow: theFlashingBladeOk },
        { skills: CAN_THROW_KEG_SKILLS, get label() { return t('hud.actions.starRuleNotAvailable.throwKeg'); }, enabledNow: beerBarrelBashOk },
        { skills: KICK_EM_SKILLS, get label() { return t('hud.actions.starRuleNotAvailable.kickEm'); }, enabledNow: kickEmBlockOk || kickEmBlitzOk },
        { skills: FURIOUS_OUTBURST_SKILLS, get label() { return t('hud.actions.starRuleNotAvailable.furiousOutburst'); }, enabledNow: furiousOutburstOk },
        { skills: BLASTIN_SKILLS, get label() { return t('hud.actions.starRuleNotAvailable.blastinSolvesEverything'); }, enabledNow: thenIStartedBlastinOk },
      ];
      for (const rule of starRuleNotAvailable) {
        if (rule.enabledNow) continue;
        if (!rule.skills.some((skill) => hasSkill(game, playerId, skill))) continue;
        // A distinct, never-sent action token — enabled:false already makes every consumer (runMenuItem,
        // ClassicView's runClassicAction, coachBrain's bot predicates, moveRail's offeredAction) inert on this row;
        // it is never matched by any wire-action or label lookup.
        out.push({
          action: 'starRuleNotAvailable',
          get label() { return t('hud.actions.text.labelNotAvailable', { label: rule.label }); },
          kind: 'declare',
          enabled: false,
          reason: 'Not available right now',
        });
      }
      // RULING (owner's words): "Not Available" means PROVABLY UNUSABLE NOW, not merely "unused and I can't
      // prove it yet". For a player who has not yet declared, evaluate each rule's REAL condition from the
      // received state wherever it CAN be known before the declare (adjacency, targets in range, ball position,
      // eligible team-mates…); only fall back to a bare unused-grantor read when the condition depends on a
      // field the server sends ONLY at/after the declare.
      //   - treacherous / lookIntoMyEyes / balefulHex / excuseMeAreYouAZoat: each predicate already no-ops its
      //     `hasActed`-style gate for a non-acting playerId (`actingHasActed` returns false whenever
      //     `actingPlayer.playerId !== playerId`), so calling it directly already gives the real pre-declare
      //     answer — no fallback needed.
      //   - wisdom / raidingParty / catchOfTheDay / blackInk: each HARD-gates on `actingPlayer.playerId ===
      //     playerId` (an inline check, not the shared `actingHasActed`). Their state-only tails (unused grantor +
      //     adjacency/target geometry) are extracted into `*GeometryAvailable` helpers with NO acting dependency —
      //     call those directly pre-declare, so a fresh carrier with no eligible target reads Not Available.
      //   - I'll Carry You (carrier only): the server fills `initialAdjacentPartnerIds` AT the declare, so it does
      //     not exist yet pre-declare — use CURRENT adjacency instead (`illCarryYouAdjacentPartnerExists`), which
      //     the server-authoritative `initialAdjacentPartnerIds` will match at the moment of declaration.
      //   - incorporeal: acting-only field is `currentMove`/the toggle boundary, which is meaningless before any
      //     activation — its ONLY pre-declare-knowable signal is the unused grantor or an already-active
      //     enhancement; kept as a genuine fallback (no state-only geometry exists to extract).
      //   - Frenzied Rush / Slashing Nails (SelectBlitzTarget-only): Not Available when the skill is spent, OR the
      //     team's blitz is spent, OR this player has no enabled Blitz declare row in THIS result (checked against
      //     `out`, which by this point already holds `blitzMove` if `blitzableEnemyExists` offered it above).
      for (const rule of WIDE_RAIL_PRE_ACTION_RULES) {
        const skillName = rule.skill ?? rule.label; // wisdomOfTheWhiteDwarf's rule.skill is null; its label IS the grantor name
        // I'll Carry You: only the CARRIER variant (Grak) owns a row — the CARRIED partner (Crumbleberry) never
        // shows one, checked before the generic hasSkill gate so her copy of the base skill name never qualifies.
        if (rule.ruleId === 'illCarryYou' && !illCarryYouIsCarrier(game, playerId)) continue;
        if (!hasSkill(game, playerId, skillName)) continue; // unknown to the game state ⇒ no row (never invent from the name)
        let usableNow: boolean;
        if (rule.blitzTargetStageOnly) {
          const canBlitzNow = out.some((a) => a.action === 'blitzMove' && a.kind === 'declare' && a.enabled);
          usableNow = hasUnusedGrantor(game, playerId, [skillName])
            && !teamTurnFlag(game, side, 'blitzUsed')
            && canBlitzNow;
        } else if (rule.ruleId === 'treacherous') {
          usableNow = treacherousActingAvailable(game, playerId);
        } else if (rule.ruleId === 'lookIntoMyEyes') {
          usableNow = lookIntoMyEyesAvailable(game, playerId);
        } else if (rule.ruleId === 'balefulHex') {
          usableNow = balefulHexAvailable(game, playerId);
        } else if (rule.ruleId === 'excuseMeAreYouAZoat') {
          usableNow = autoGazeZoatAvailable(game, playerId);
        } else if (rule.ruleId === 'wisdomOfTheWhiteDwarf') {
          usableNow = isActing ? wisdomAvailable(game, playerId) : wisdomGeometryAvailable(game, playerId);
        } else if (rule.ruleId === 'raidingParty') {
          usableNow = isActing ? raidingPartyAvailable(game, playerId) : raidingPartyGeometryAvailable(game, playerId);
        } else if (rule.ruleId === 'catchOfTheDay') {
          usableNow = isActing ? catchOfTheDayAvailable(game, playerId) : catchOfTheDayGeometryAvailable(game, playerId);
        } else if (rule.ruleId === 'blackInk') {
          // Sol re-review 09-28: `blackInkGeometryAvailable` has no stance check — a PRONE carrier's declare is
          // exactly what triggers the stand-up that then trips `blackInkAvailable`'s own `standingUp` exclusion,
          // so a prone player's Black Ink is never STABLY usable pre-declare. Require STANDING (the shared `standing`
          // local, computed once at the top of this function) at the call site only — `blackInkGeometryAvailable`
          // itself stays untouched so `blackInkAvailable`'s validated acting-path behaviour is byte-identical.
          usableNow = isActing ? blackInkAvailable(game, playerId) : (standing && blackInkGeometryAvailable(game, playerId));
        } else if (rule.ruleId === 'illCarryYou') {
          usableNow = isActing
            ? illCarryYouAvailable(game, playerId)
            : !hasActiveCarryEnhancement(game, playerId) && illCarryYouAdjacentPartnerExists(game, playerId);
        } else if (isActing) {
          usableNow = incorporealAvailable(game, playerId); // only 'incorporeal' remains
        } else {
          // Incorporeal: acting-only signal is `currentMove`/the toggle boundary, which does not exist before any
          // activation — the unused grantor or an already-active enhancement is the only pre-declare-knowable fact.
          usableNow = hasUnusedGrantor(game, playerId, [skillName]) || incorporealIsActive(game, playerId);
        }
        if (usableNow) continue;
        out.push({
          action: 'starRuleNotAvailable',
          get label() { return t('hud.actions.text.labelNotAvailable', { label: rule.label }); },
          kind: 'declare',
          enabled: false,
          reason: 'Not available right now',
        });
      }
    }
  }
  return out;
}

/**
 * A right-click on the acting player may replace an untouched Move/Blitz/Block declaration with another legal
 * activation type. The store sends it the way upstream's flow does (bug #4788): cancel (acting player null), wait
 * for the server to clear the actor, then declare the new action (store.ts samePlayerActionSwitch); a bare
 * same-player re-declare would be a silent rename with no action report and stale block dice. It is deliberately
 * narrow: once the echoed acting-player model records movement, an attack, a skill, or
 * any other activation progress, the declaration set disappears. A declared Blitz never offers the set (owner
 * 11-30): the server cannot act on a re-declare once the Blitz has begun.
 */
function pristineActivationTypeTransitions(
  game: GameJson,
  state: string,
  playerId: string,
  p: PlayerDataLike | undefined,
  ctx: ClientStateContext,
): CoachAction[] {
  if (!p || !declaresAllowed(game)) return [];
  const acting = game.actingPlayer as { playerAction?: string | null } | undefined;
  const rawAction = String(acting?.playerAction ?? '');
  const currentAction = rawAction === 'move'
    ? 'move'
    : rawAction === 'block' || rawAction === 'chainsaw' // S41: a chainsaw attack re-declares `block` as `chainsaw`; same rows, no second block/chainsaw declare
      ? 'block'
      : (rawAction === 'blitz' || rawAction === 'blitzMove')
        ? 'blitzMove'
        : null;
  const changeableState = state === 'MOVE' || state === 'BLOCK'
    || state === 'BLITZ' || state === 'SELECT_BLITZ_TARGET';
  if (!currentAction || !changeableState) return [];
  // Owner 11-30 ("It should only be end activation on the context menu once the blitz has begun"): a declared
  // Blitz offers NO action-change rows, before or after the target pick. The old fence was the server's `blitzUsed`
  // flag, but upstream sets it only at SELECT_BLITZ_TARGET_END, so during target selection the rows showed and did
  // nothing: bb2025 StepSelectBlitzTarget.handleCommand accepts only CLIENT_TARGET_SELECTED / CLIENT_END_TURN /
  // CLIENT_USE_SKILL / CLIENT_USE_TEAM_MATES_WISDOM / CLIENT_CONFIRM, never a CLIENT_ACTING_PLAYER re-declare, and
  // neither SelectBlitzTargetLogicModule.actionContext nor BlitzLogicModule (MoveLogicModule.actionContext: MOVE only
  // for a GAZE action) offers a declaration. The skill rows and End Activation are added by the caller as before;
  // the empty-square cancel-and-walk (convertBlitzToMove) and the other-player switch are separate routes.
  // EXCEPTION (Squig Rage, PR #369): StepSelectBlitzTarget DOES accept CLIENT_ACTING_PLAYER(acting, squigRage) from a
  // Squig that has only rolled (:179-188, DeclaredActionChange). That withdrawal is the "Change action" row added by
  // the caller (squigChangeActionAvailable), never a re-declare row here. Do not "fix" that carve-out away.
  if (currentAction === 'blitzMove') return [];
  // Owner 10-05 (P0): a player that has STOOD UP (the paid 3-MA stand, actingPlayer.standingUp with currentMove 3)
  // has moved - it may still switch to Blitz / Pass / Foul / Hand-off (the stand folds into those), but never to a
  // standalone Block: a Block action is "no movement", and only Jump Up (canStandUpForFree) lets a stood-up player
  // block. declaresAllowed admits the stood-up player for the OTHER switches, so the Block rows are dropped here.
  const stoodUp = Number((acting as { currentMove?: number } | undefined)?.currentMove ?? 0) > 0
    && !!(acting as { standingUp?: boolean } | undefined)?.standingUp && !canStandUpForFree(game, playerId);
  // F2-1: FORGO is a fresh-player declaration only (bb2025 SelectLogicModule; no acting-player module offers it). Sent
  // to an acting mover it would only rename the action (StepInitMoving changePlayerAction dispatches nothing but PUNT).
  return playerDeclareSet(game, playerId, p, ctx)
    .filter((action) => action.kind === 'declare' && action.action !== currentAction && action.action !== 'forgo'
      && !(stoodUp && action.action === 'block'));
}

/** Owner 09-28 (Sol re-review — ORDER fix): `playerDeclareSet` already puts its OWN disabled "Not Available" rows
 *  last, but the ACTING-player branch below seeds `out` from `pristineActivationTypeTransitions` (which can
 *  itself start with a disabled row, since it only filters by `action !== currentAction`) and then keeps pushing
 *  MORE enabled rows (jump, the trio, Blitz-family extras, End Activation…) after it — e.g. Blitz, Black Ink -
 *  Not Available, End Activation. Stable-partition the FINAL result instead of trying to police every push site:
 *  every enabled row first (original relative order), then every disabled row (original relative order). No
 *  caller addresses rows by index (audited: `runO66Action`/`runClassicAction` dispatch by `a.action`/`a.kind`;
 *  `o66ActionMenuItems` maps 1:1 preserving array order; `pristineActivationTypeTransitions`'s own filter and the
 *  bot's `.find`/`.some` predicates are all content-based) — re-ordering here is display-only and safe. */
function stablePartitionEnabledFirst(actions: CoachAction[]): CoachAction[] {
  const enabled = actions.filter((a) => a.enabled);
  const disabled = actions.filter((a) => !a.enabled);
  return enabled.length === actions.length || disabled.length === actions.length ? actions : [...enabled, ...disabled];
}

export function availableActions(
  game: GameJson | null | undefined,
  ctx: ClientStateContext,
  selectedPlayerId: string,
): CoachAction[] {
  const raw = availableActionsRaw(game, ctx, selectedPlayerId);
  const rows = game && selectedPlayerId && movesRandomly(game, selectedPlayerId)
    ? raw.filter((a) => a.kind !== 'declare' || !BALL_AND_CHAIN_PREVENTED_DECLARES.has(a.action))
    : raw;
  return stablePartitionEnabledFirst(rows);
}
/** P0 owner 10-20 ("Ball and chain players should not have access to blitz ... match upstream's logic module"): the
 *  declares upstream's LogicModule.is*ActionAvailable refuses a player carrying the properties bb2025/BallAndChain.java
 *  registers - preventRegularBlockAction (isBlockActionAvailable:288, isMultiBlockActionAvailable:304,
 *  isSpecialBlockActionAvailable:723), preventRegularBlitzAction (:352), preventRegularFoulAction (:364),
 *  preventRegularPassAction (:382), preventRegularHandOverAction (:404), preventThrowTeamMateAction (:413),
 *  preventKickTeamMateAction (:443), preventStandUpAction (:482), preventSecureTheBallAction (:340). Dropped after the
 *  ordinary assembly for the fresh menu and the acting player's change set alike. NOT in this set, as upstream does not
 *  gate them on these properties: Move (the random scatter, #179 movesRandomly), Recover (confusion / gaze already follow
 *  preventRecoverFrom* via PREVENT_RECOVER_FROM_*_SKILLS; eye gouge is never prevented), Punt (preventPuntAction is not
 *  Ball and Chain's), Throw Bomb, Hypnotic Gaze, the star specials, End Activation. */
export const BALL_AND_CHAIN_PREVENTED_DECLARES: ReadonlySet<string> = new Set([
  // Astra 10-20: NOT kickEmBlock / kickEmBlitz (LogicModule:521 checks the Kick 'Em skill, Chainsaw, downed targets and
  // the blitz budget, never the regular Block / Blitz prevention) nor putridRegurgitationBlitz (the follow-up after a
  // block, PutridRegurgitationBlitzLogicModule:83): upstream offers those to a Ball and Chain carrier.
  'block', 'multipleBlock', 'blitzMove', 'standUpBlitz',
  'foulMove', 'passMove', 'handOverMove', 'throwTeamMateMove', 'kickTeamMateMove', 'standUp', 'secureTheBall',
]);

function availableActionsRaw(
  game: GameJson | null | undefined,
  ctx: ClientStateContext,
  selectedPlayerId: string,
): CoachAction[] {
  if (!game) return [];
  const state = deriveClientState(game, ctx);
  const actingId = String((game.actingPlayer as { playerId?: string | null } | undefined)?.playerId ?? '');
  const p = selectedPlayerId ? findPlayer(game, selectedPlayerId) : undefined;
  const clickedIsActing = !!selectedPlayerId && selectedPlayerId === actingId;

  if (state === 'UNKNOWN') return [];

  // #432: the OtB reaction modes carry their OWN vocabulary — never the general declare set.
  // KickoffReturnLogicModule.actionContext(player):87-100 / PassBlockLogicModule.actionContext(player):117-152:
  // a candidate gets MOVE only while actingPlayer==null && playerState.isAbleToMove(); the acting mover gets
  // END_MOVE; playerInteraction gates on own-team + isActive. Block/Blitz/Foul/Pass are never offered.
  if (state === 'KICKOFF_RETURN' || state === 'PASS_BLOCK') {
    if (clickedIsActing) return [{ action: '', get label() { return t('hud.actions.text.endActivation'); }, kind: 'endMove', enabled: true }];
    const ps = Number(p?.playerState ?? 0);
    const mine = !!p && playerSideIsHome(game, selectedPlayerId) === (ctx.myIsHome ?? true);
    // Upstream 351cdeed9 (PassBlockLogicModule.playerInteraction): in a pass block a MOVING player is the actor a
    // Dump-off interrupted (dumpOffPassBlock); he stays active but is never offered the reaction move.
    const interruptedMover = state === 'PASS_BLOCK' && (ps & 0xff) === 2;
    if (!actingId && mine && (ps & FLAG_ACTIVE) && onTheBallPlayerStateIsAbleToMove(ps) && !interruptedMover) {
      return [{ action: 'move', get label() { return t('hud.actions.text.move'); }, kind: 'declare', enabled: true }];
    }
    return [];
  }

  // AWT parity (medium req): most menu entries are PRESENCE-ONLY — an unavailable action is absent, not a shaded
  // row. Owner 09-28 (Spec S5 amendment): the one deliberate exception is the local coach's own star special
  // rules (`starRuleNotAvailable` in `playerDeclareSet`), which DO render shaded/disabled to say "the rule
  // exists and isn't usable now" instead of "there is no such rule". SELECT_PLAYER = the fresh declare menu
  // (+ End Turn). SWITCH (owner o66j #13): a selected player who is NOT the current acting player gets that
  // same declare set even mid-activation — clicking them switches (the store ends the prior activation first).
  // An un-actionable player (stunned/off-pitch) contributes no rows.
  if (state === 'SELECT_PLAYER' || (p && !clickedIsActing)) {
    // Squig Rage (PR #369 SelectLogicModule.playerInteraction / isActivationBlocked): while the Squig awaits its
    // declaration no other own player gets a menu.
    if (squigActivationBlocks(game, selectedPlayerId)) return [];
    // Squig Rage, roll passed (or teammate knocked down): the server's awaiting state alone authorizes the fresh
    // declare set (Sol P1-1: a Pro use also sits in usedSkills), minus Forgo (dropped in playerDeclareSet), plus End
    // Activation (SelectLogicModule:406-408; acting-null, which spends the activation). No direct re-declare rows
    // later (pristineActivationTypeTransitions stays strict): upstream's Change action is the only way back (Q4).
    if (clickedIsActing && p && squigAwaitingDeclaration(game)) {
      return [
        ...playerDeclareSet(game, selectedPlayerId, p, ctx),
        { action: '', label: endActivationRowLabel(game, actingId, ctx.commandUnanswered === true), kind: 'endMove', enabled: true },
      ];
    }
    // Owner o66s #7: End Turn is NO LONGER a context-menu item — the coach ends the turn from the HUD End Turn
    // button (which is now disabled off-turn). Keeps the right-click menu to per-player declares only.
    return p && declaresAllowed(game) ? playerDeclareSet(game, selectedPlayerId, p, ctx) : [];
  }

  // The acting player itself is clicked mid-activation: the overlay drives the click-to-act; the menu offers the
  // activation-ender plus server-legal action replacements while Move/Blitz/Block is still pristine. Owner o66d:
  // "End Activation" ends just THIS player's action (clientActingPlayer{null}),
  // distinct from "End Turn" (the whole team turn, HUD button). Owner 2026-07-15 (#6.3 stuck): extend beyond MOVE
  // to every DECLARED-action state — after declaring Pass/Throw-Bomb/Throw-Team-Mate/Foul/Blitz/Hand-off/Gaze the
  // coach must be able to ABORT/end the activation (previously only MOVE offered it → a declared TTM with no valid
  // target left the coach stuck with no way to finish the turn).
  // #181 KG-5 (Meero SR-157): THROW_KEG belongs here — a keg declare must survive with an End Activation escape.
  // Upstream `ThrowKegLogicModule.availableActions():91` / `actionContext():107-109` add END_MOVE (gated on
  // isEndPlayerActionAvailable), and it is reachable: `isBeerBarrelBashAvailable` has NO target requirement, so a
  // coach can declare the keg with zero legal targets and would otherwise be stuck. ⚠ REGRESSION the parity fix
  // caused — the retired keg body declared throwBomb ⇒ BOMB (already in this list); correcting the wire to throwKey
  // ⇒ THROW_KEG lost the escape. THE GENERAL FORM: a new declare goes in every STATE-KEYED list (where it must be
  // SURVIVABLE), not just the declare SET (where it is OFFERED).
  // #181 PU-4 (Meero SR-166): PUTRID_REGURGITATION_BLITZ belongs in this state-keyed list — after the vomit is
  // declared the coach keeps an End Activation menu item (upstream offers END_MOVE there). ⚠ PARITY item, NOT a strand
  // fix (Meero SR-174): Esc already ends the activation via ACTIVE_ACTIVATION_STATES (clientStateMachine:220); this
  // restores the menu-item parity, same shape as KG-5's THROW_KEG.
  // Star S8: FURIOUS_OUTBURST offers ONLY End Activation (FuriousOutburstLogicModule.availableActions = {END_MOVE},
  // performAvailableAction END_MOVE → sendActingPlayer(null) — the store's default endActivation wire). Likewise
  // THEN_I_STARTED_BLASTIN offers ONLY End Activation, but its END_MOVE is `sendEndTurn(turnMode)` — endActivation
  // already routes turnMode thenIStartedBlastin → CLIENT_END_TURN. Neither state joins declaredActionStates: the
  // predicate-gated extras there (trio/CotD/wisdom/…) are NOT in these modules' actionContext upstream.
  if (state === 'FURIOUS_OUTBURST' || state === 'THEN_I_STARTED_BLASTIN') {
    const end: CoachAction = { action: '', get label() { return t('hud.actions.text.endActivation'); }, kind: 'endMove', enabled: true };
    // Squig Rage: Change action after End (ThenIStartedBlastinLogicModule.supportsChangeAction; StepThenIStartedBlastin:87-94).
    return clickedIsActing && SQUIG_CHANGE_ACTION_STATES.has(state) && squigChangeActionAvailable(game)
      ? [end, squigChangeActionRow()]
      : [end];
  }
  // Star S8: KICK_EM_BLOCK joins the state-keyed list (KickEmBlockLogicModule extends the mixed BlockLogicModule —
  // its actionContext inherits the block-family extras and END_MOVE); KICK_EM_BLITZ was already present.
  const declaredActionStates = ['MOVE', 'PASS', 'PUNT', 'BOMB', 'THROW_KEG', 'FOUL', 'BLITZ', 'BLOCK', 'SYNCHRONOUS_MULTI_BLOCK', 'SELECT_BLITZ_TARGET', 'SELECT_GAZE_TARGET', 'HAND_OVER', 'THROW_TEAM_MATE', 'KICK_TEAM_MATE', 'GAZE', 'GAZE_MOVE', 'PUTRID_REGURGITATION_BLITZ', 'KICK_EM_BLITZ', 'KICK_EM_BLOCK'];
  // bb2025 FoulLogicModule.playerInteraction (:36-38) answers the acting player's click under a failed Bloodlust roll
  // with bloodlustActionContext (:216-220): MOVE + END_MOVE only. MOVE converts the action
  // (performAvailableAction :121-123, sendActingPlayer(player, MOVE, isJumping)) — the generic `move` declare row,
  // which the store sends as CLIENT_ACTING_PLAYER{playerId, move, leaping}. Read off the server's sufferingBloodlust.
  if (state === 'FOUL' && clickedIsActing
      && (game.actingPlayer as { sufferingBloodlust?: boolean } | undefined)?.sufferingBloodlust === true) {
    return [
      { action: 'move', get label() { return t('hud.actions.text.move'); }, kind: 'declare', enabled: true },
      { action: '', label: endActivationRowLabel(game, actingId, ctx.commandUnanswered === true), kind: 'endMove', enabled: true },
    ];
  }
  if (declaredActionStates.includes(state)) {
    const out: CoachAction[] = clickedIsActing
      ? pristineActivationTypeTransitions(game, state, actingId, p, ctx)
      : [];
    // Native moving modules expose JUMP throughout these movement-capable states. Keep the state membership here,
    // while jumpActionOffer owns the capability/move-budget predicate and Pogo > Leap > Jump label hierarchy.
    // GAZE stays out: upstream's inherited Move context would offer JUMP there, but this client has no GAZE jump
    // surface (no JUMP_MOVE_STATES projection / single-hop dispatch, raw `gaze` movement converts through
    // offerGazeToMove). A row with no working surface is a dead row, so the self-click menu shows End only.
    const jumpActionStates = new Set([
      'MOVE', 'BLITZ', 'FOUL', 'PASS', 'HAND_OVER', 'PUNT', 'THROW_TEAM_MATE', 'KICK_TEAM_MATE',
      'GAZE_MOVE', 'PUTRID_REGURGITATION_BLITZ', 'KICK_EM_BLITZ',
    ]);
    if (jumpActionStates.has(state)) {
      const jump = jumpActionOffer(game, actingId, 'movement');
      if (jump) out.push(jump);
    }
    // SR-244 RG-6: predicates answer whether the skill can fire, but the upstream per-module availableActions()
    // sets also decide whether that action belongs to the current state. Most moving modules inherit Move's set;
    // the bespoke target/throw/block modules do not. Keep both gates so a raw blitzMove in SELECT_BLITZ_TARGET,
    // for example, cannot leak Fumblerooski merely because its skill predicate is otherwise true.
    const fumblerooskiStates = new Set([
      'MOVE', 'PASS', 'PUNT', 'FOUL', 'BLITZ', 'HAND_OVER', 'THROW_TEAM_MATE', 'KICK_TEAM_MATE',
      'GAZE', 'GAZE_MOVE', 'SELECT_GAZE_TARGET', 'KICK_EM_BLITZ',
    ]);
    const wisdomAndRaidingPartyStates = new Set(declaredActionStates.filter((s) => s !== 'PUTRID_REGURGITATION_BLITZ'));
    const putridRegurgitationStates = new Set([
      'MOVE', 'PASS', 'PUNT', 'BLITZ', 'HAND_OVER', 'THROW_TEAM_MATE', 'KICK_TEAM_MATE',
      'GAZE', 'GAZE_MOVE', 'SELECT_GAZE_TARGET', 'PUTRID_REGURGITATION_BLITZ', 'KICK_EM_BLITZ',
    ]);
    const acting = game.actingPlayer as { playerAction?: string | null; hasPassed?: boolean } | undefined;
    const actingAction = String(acting?.playerAction ?? '');
    // U6: PassLogicModule.actionContext (bb2025:190-195) offers HAIL_MARY_PASS in the PASS module iff
    // LogicModule.isHailMaryPassActionAvailable (:635-640: canPassToAnySquare + weather != BLIZZARD),
    // UtilPlayer.hasBall, and !actingPlayer.hasPassed. It does NOT inspect the raw playerAction. Keep that exact
    // gate set here; the server-derived PASS state supplies the module scope and the echoed hasPassed edge owns
    // the pre-CLIENT_PASS lifetime, with no client-side prediction or latch.
    // Task 3 (owner 11-13, pass parity): "Pass Ball (any square)" - bb2025 PassLogicModule.actionContext:186-188;
    // MoveLogicModule.performAvailableAction PASS (:96-100) sends acting(PASS, jumping) from PASS_MOVE with the ball.
    // In PASS a click on any square or player in range throws (playerInteraction:47-49, fieldInteraction:70-79).
    if (state === 'PASS' && passAnySquareAvailable(game, actingId)) {
      out.push({ action: 'passAnySquare', get label() { return t('hud.actions.text.passBallAnySquare'); }, kind: 'declare', enabled: true, ffbAction: 'PASS_ANY_SQUARE' });
    }
    if (state === 'PASS'
        && acting?.hasPassed !== true
        && isBallCarrier(game, actingId)
        && canPassToAnySquare(game, actingId)
        && String(game.fieldModel?.weather ?? '').toLowerCase() !== 'blizzard') {
      out.push({
        action: 'toggleHailMaryPass',
        label: actingAction === 'hailMaryPass' ? 'Cancel Hail Mary Pass' : 'Hail Mary Pass',
        kind: 'declare',
        enabled: true,
      });
    }
    // #236: upstream MoveLogicModule.java:427-428 offers FUMBLEROOSKIE in the mid-activation context alongside
    // END_MOVE; BlitzLogicModule.java:86 includes the same action. It is a no-payload use command, not a declare.
    // Audit 11-12: back from a declared Pass / Hail Mary Pass to the walk - bb2025 PassLogicModule.actionContext offers
    // MOVE while `!hasPassed && !isSufferingAnimosity() && action PASS / HAIL_MARY_PASS`, and MoveLogicModule's MOVE
    // case sends acting(PASS_MOVE, jumping) (MoveLogicModule.java:114-116).
    if (state === 'PASS' && (actingAction === 'pass' || actingAction === 'hailMaryPass') && acting?.hasPassed !== true
        && (game.actingPlayer as { sufferingAnimosity?: boolean } | undefined)?.sufferingAnimosity !== true) {
      out.push({ action: 'passMove', get label() { return t('hud.actions.text.move'); }, kind: 'declare', enabled: true, ffbAction: 'MOVE' }); // PassLogicModule:209 MOVE
    }
    // F1-1 (owner 11-13 "If upstream allows hand off to an opponent, allow it"): the HAND_OVER <-> HAND_OVER_MOVE toggle.
    // bb2025 (and mixed) HandOverLogicModule.actionContext:98-103 adds ClientAction.HAND_OVER while ballInHand()
    // (UtilPlayer.hasBall); MoveLogicModule.performAvailableAction:87-95 sends acting(HAND_OVER, jumping) from
    // HAND_OVER_MOVE and acting(HAND_OVER_MOVE, jumping) from HAND_OVER. Only in HAND_OVER may the ball go to an
    // opponent (canPlayerGetHandOver `|| playerAction == HAND_OVER`). Labels: ClientStateHandOver itemConfigs:89
    // "Hand Over Ball (any player)" / influencedItemConfigs:78-82 (HANDS_OVER_TO_ANYONE) "Regular Hand Over / Move".
    if (state === 'HAND_OVER' && (actingAction === 'handOverMove' || actingAction === 'handOver')
        && isBallCarrier(game, actingId)) {
      const anyone = actingAction === 'handOver';
      out.push({
        action: 'toggleHandOverAnyone',
        get label() { return anyone ? t('hud.actions.text.regularHandOff') : t('hud.actions.text.handOffToAnyPlayer'); },
        kind: 'declare', enabled: true, ffbAction: 'HAND_OVER',
        get reason() { return anyone ? t('hud.actions.reason.regularHandOff') : t('hud.actions.reason.handOffToAnyPlayer'); },
      });
    }
    // Owner 12-28 (g1977859): after Give and Go the server turns the thrower's action into a plain Move with hasPassed
    // still true (bb2025 StepHandOver canMoveAfterHandOff, StepEndPassing canMoveAfterQuickPass). Upstream's menu then
    // holds End only; this Move row sends nothing and only closes the menu, so a click meant to walk him can't end him.
    if (state === 'MOVE' && clickedIsActing && actingAction === 'move' && acting?.hasPassed === true
        && serverMoveSquares(game).length > 0) {
      out.push({ action: 'giveAndGoMove', get label() { return t('hud.actions.text.move'); }, kind: 'declare', enabled: true, ffbAction: 'MOVE' });
    }
    if (fumblerooskiStates.has(state) && fumblerooskieAvailable(game, actingId)) {
      out.push({ action: 'fumblerooskie', get label() { return t('hud.actions.text.fumblerooskiDropBall'); }, kind: 'declare', enabled: true });
    }
    // #221: upstream adds Raiding Party to Move/Block and the declared-action extensions, never the fresh Select
    // declare set. Its pick is CLIENT_USE_SKILL, intercepted by the view rather than sent as CLIENT_ACTING_PLAYER.
    if (wisdomAndRaidingPartyStates.has(state)
        && wideRailPreActionModeForPlayerAction('raidingParty', actingAction) === 'staged'
        && raidingPartyAvailable(game, actingId)) {
      out.push({ action: 'raidingParty', get label() { return t('hud.actions.text.raidingPartyRepositionTeam'); }, kind: 'declare', enabled: true });
    }
    // #310 / owner 08-20: normal play uses the unified exact-ack election. This canonical row also covers
    // SELECT_BLITZ_TARGET so a reconnect snapshot retains an explicit, guarded Catch of the Day route.
    if (wideRailPreActionModeForPlayerAction('catchOfTheDay', actingAction) === 'staged'
        && catchOfTheDayAvailable(game, actingId)) {
      out.push({ action: 'catchOfTheDay', get label() { return t('hud.actions.text.catchOfTheDay'); }, kind: 'declare', enabled: true });
    }
    if (wideRailPreActionModeForPlayerAction('blackInk', actingAction) === 'staged'
        && blackInkAvailable(game, actingId)) {
      out.push({ action: 'blackInk', get label() { return t('hud.actions.text.blackInk'); }, kind: 'declare', enabled: true });
    }
    // #226: upstream offers Wisdom only after an action is declared and before the acting player acts. Its dedicated
    // no-payload command is intercepted by the view; target and skill selection are server-owned dialogs.
    if (wisdomAndRaidingPartyStates.has(state)
        && wideRailPreActionModeForPlayerAction('wisdomOfTheWhiteDwarf', actingAction) === 'staged'
        && wisdomAvailable(game, actingId)) {
      out.push({ action: 'wisdom', get label() { return t('hud.actions.text.wisdomOfTheWhite'); }, kind: 'declare', enabled: true });
    }
    // Star S4 — the gaze trio rides the shared registry-mounted use-skill election (ONE action id; the
    // ruleId selects the STAR_RULE_REGISTRY row and the store's generic sender commits CLIENT_USE_SKILL).
    // State membership mirrors upstream actionContext: MoveLogicModule:452-470 adds all three and every
    // moving module inherits it (Blitz/KickEmBlitz/PutridRegurgitationBlitz/TTM/KTM/Gaze do not override);
    // the bespoke modules add them explicitly (bb2025 Bomb:79-91, ThrowKeg:120-132, Foul (mixed):147-181,
    // BlockLogicExtension:59-82, SynchronousMultiBlock:163-175, SelectBlitzTarget:87-105) — EXCEPT the
    // bb2025 Pass:222/234, HandOver:127/139 and Punt:150/162 overrides, which offer ONLY Hex + Zoat (no
    // Look Into My Eyes: a passer path never steals the ball). Predicates gate the rest (!hasActed ⇒ the
    // rows vanish once the activation acts). Star S7 adds Treacherous through the SAME seam (its own
    // exclusion set: PASS/PUNT — HandOver keeps it upstream).
    {
      const noLimeStates = new Set(['PASS', 'PUNT', 'HAND_OVER']);
      // Owner sequencing override: Treacherous no longer auto-pairs on a fresh Pass/Punt declaration. Keep its
      // canonical context row in PASS/PUNT as the reconnect fallback; locally correlated sessions suppress it in
      // the view and at the store sender. HandOver already shares this same row.
      const mounted: { ruleId: string; predicate: (g: GameJson, id: string) => boolean; excluded?: Set<string> }[] = [
        { ruleId: 'lookIntoMyEyes', predicate: lookIntoMyEyesAvailable, excluded: noLimeStates },
        { ruleId: 'balefulHex', predicate: balefulHexAvailable },
        { ruleId: 'excuseMeAreYouAZoat', predicate: autoGazeZoatAvailable },
        { ruleId: 'treacherous', predicate: treacherousActingAvailable },
      ];
      for (const { ruleId, predicate, excluded } of mounted) {
        if (excluded?.has(state)) continue;
        if (wideRailPreActionModeForPlayerAction(ruleId as WideRailPreActionRuleId, actingAction) !== 'staged') continue;
        if (!predicate(game, actingId)) continue;
        if (ruleId === 'excuseMeAreYouAZoat' && zoatBlitzTargetStageHeld(game)) {
          // S13: usable, but the server would swallow it now. Disabled, never-sent token; replaces the enabled row so
          // the generic "- Not Available" row can never sit beside it.
          out.push({
            action: 'starRuleNotAvailable',
            get label() { return t('hud.actions.text.p0SelectTheBlitz', { p0: starUseSkillElection(ruleId)?.label ?? 'Excuse Me, Are You a Zoat?' }); },
            kind: 'declare',
            enabled: false,
            reason: 'Select the blitz target first',
          });
          continue;
        }
        const election = starUseSkillElection(ruleId);
        if (election) out.push({ action: 'starUseSkill', ruleId, label: election.label, kind: 'declare', enabled: true });
      }
    }
    // Membership: `MoveLogicPlugin.actionContext`; `BlitzLogicModule` / bb2025 `FoulLogicModule`
    // `availableActions` + inherited Move context; bespoke HandOver/Pass/Punt/SelectBlitzTarget `actionContext`.
    const incorporealStates = new Set([
      'MOVE', 'PASS', 'PUNT', 'FOUL', 'BLITZ', 'SELECT_BLITZ_TARGET', 'HAND_OVER',
      'THROW_TEAM_MATE', 'KICK_TEAM_MATE', 'GAZE', 'GAZE_MOVE', 'SELECT_GAZE_TARGET', 'KICK_EM_BLITZ',
    ]);
    if (incorporealStates.has(state)
        && wideRailPreActionModeForPlayerAction('incorporeal', actingAction) === 'staged'
        && incorporealAvailable(game, actingId)) {
      const active = incorporealIsActive(game, actingId);
      // `AbstractClientStateMove.itemConfigs` / `influencedItemConfigs`: Incorporeal / Cancel Incorporeal.
      // SelectBlitzTargetLogicModule.actionContext omits INCORPOREAL_ACTIVE, so that state keeps the base label.
      out.push({
        action: 'incorporeal',
        label: active && state !== 'SELECT_BLITZ_TARGET' ? 'Cancel Incorporeal' : 'Incorporeal',
        kind: 'declare',
        enabled: true,
        ruleId: 'incorporeal',
      });
    }
    // #181 PR-1 (Meero SR-166): mid-activation Putrid Regurgitation — a Putrid carrier who has BLOCKED may declare an
    // ADDITIONAL Projectile Vomit attack, offered ALONGSIDE End Activation (not instead). The predicate reads the RAW
    // acting playerAction (PU-1), so once the vomit is declared it returns false and only End Activation remains — no
    // double-offer. Wire = the generic declareAction; the target click rides the live star-block route (e8bd87b4 + 6e88f4db).
    if (putridRegurgitationStates.has(state) && putridRegurgitationAvailable(game, actingId)) {
      out.push({ action: 'putridRegurgitationBlitz', get label() { return t('hud.actions.text.projectileVomit'); }, kind: 'declare', enabled: true });
    }
    // Star S3: upstream adds ILL_CARRY_YOU in the Move(+plugin)/Blitz/Block/Bomb/Foul/HandOver/Pass/Punt/
    // SelectBlitzTarget modules — the declared rails, never the fresh Select menu. Pick-up (used=true) is the
    // isIllCarryYouAvailable case each module carries; the place-and-end variant (used=false) exists only on
    // the MOVE rail (MoveLogicPlugin(bb2025).performAvailableAction, canPlaceCarriedPlayer branch).
    const illCarryYouStates = new Set(['MOVE', 'BLITZ', 'BLOCK', 'BOMB', 'FOUL', 'HAND_OVER', 'PASS', 'PUNT', 'SELECT_BLITZ_TARGET', 'KICK_EM_BLOCK', 'KICK_EM_BLITZ']);
    if (illCarryYouStates.has(state)
        && wideRailPreActionModeForPlayerAction('illCarryYou', actingAction) === 'staged'
        && illCarryYouAvailable(game, actingId)) {
      out.push({ action: 'illCarryYou', get label() { return t('hud.actions.text.iLlCarryYou'); }, kind: 'declare', enabled: true });
    }
    if (state === 'SELECT_BLITZ_TARGET') {
      if (wideRailPreActionModeForPlayerAction('frenziedRush', actingAction) === 'staged'
          && frenziedRushAvailable(game, actingId)) {
        out.push({ action: 'frenziedRush', get label() { return t('hud.actions.text.frenziedRush'); }, kind: 'declare', enabled: true });
      }
      if (wideRailPreActionModeForPlayerAction('slashingNails', actingAction) === 'staged'
          && slashingNailsAvailable(game, actingId)) {
        out.push({ action: 'slashingNails', get label() { return t('hud.actions.text.slashingNails'); }, kind: 'declare', enabled: true });
      }
    }
    if (state === 'MOVE' && canPlaceCarriedPlayerNow(game, actingId)) {
      out.push({ action: 'placeCarriedPlayer', get label() { return t('hud.actions.text.placeCarriedPlayerAnd'); }, kind: 'declare', enabled: true });
    }
    // In-action escalation mirrors `bb2025/PuntLogicModule.java:116-123`: only PUNT_MOVE while the acting player
    // actually has the ball offers ClientAction.PUNT. The generic declare sender preserves the current jumping flag,
    // matching `PuntLogicModule.java:100-107`, and sends the exact `punt` id (`PlayerAction.java:34`).
    if (state === 'PUNT' && actingAction === 'puntMove' && isBallCarrier(game, actingId)) {
      out.push({ action: 'punt', get label() { return t('hud.actions.text.punt'); }, kind: 'declare', enabled: true });
    }
    // Audit 11-12: back from the kick to the walk - bb2025 PuntLogicModule.actionContext:120-122 offers MOVE while the
    // action is PUNT and UtilPlayer.hasMoveLeft(game, jumping); its plugin sends acting(PUNT_MOVE, jumping)
    // (plugin/bb2025/MoveLogicPlugin:45-48). The shared rule answers hasMoveLeft.
    if (state === 'PUNT' && actingAction === 'punt'
        && hasMoveLeft(game, { jumping: (game.actingPlayer as { jumping?: boolean } | undefined)?.jumping === true })) {
      out.push({ action: 'puntMove', get label() { return t('hud.actions.text.move'); }, kind: 'declare', enabled: true, ffbAction: 'MOVE' }); // PuntLogicModule:120-122 MOVE
    }
    // Spec S15B #3: the store holds a live activate intent for this unmoved mover, so the End row rolls the negatrait.
    const rollsOnEnd = state === 'MOVE' && !!actingId && ctx.bigGuyActivateRollPlayerId === actingId
      && !actingHasActed(game, actingId);
    // Squig Rage forced Block (PR #369 BlockLogicModule.actionContext: early return before END_MOVE): the block-flavor
    // and star rows above stay; no End Activation and no Change action until the server echoes the block.
    if (state === 'BLOCK' && squigBlockForced(game)) return out;
    // FFB 3.5.0 (#379): in Blitz target selection, while the Blitz may still be changed, upstream's End (a self-target)
    // returns the Squig to action selection instead of ending. An "End Activation" row would not end anything, so the
    // one row is Change action (same outcome); the coach ends from the awaiting menu that follows.
    if (state === 'SELECT_BLITZ_TARGET' && clickedIsActing && squigBlitzTargetSelfClickReturns(game)) {
      out.push(squigChangeActionRow());
      return out;
    }
    out.push({ action: '', label: rollsOnEnd ? bigGuyRollEndLabel(game, actingId) : endActivationRowLabel(game, actingId, ctx.commandUnanswered === true), kind: 'endMove', enabled: true });
    // Squig Rage: "Change action" grouped after End in the first menu (ClientStateAwt.menuItems), offered only while
    // the server would accept the withdrawal (SquigRageService.canChangeDeclaredAction). In a declared Blitz this is
    // the one narrow carve-out from the 11-30 "End Activation only" ruling (Q3): StepSelectBlitzTarget:179-188 accepts it.
    if (clickedIsActing && SQUIG_CHANGE_ACTION_STATES.has(state) && squigChangeActionAvailable(game)) {
      out.push(squigChangeActionRow());
    }
    return out;
  }

  return [];
}
