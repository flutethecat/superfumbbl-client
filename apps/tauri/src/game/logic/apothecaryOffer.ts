import {
  NetCommandId,
  buildApothecaryDecline as buildProtocolApothecaryDecline,
} from '@fumbbl40k/ffb-protocol';

export const APOTHECARY_TYPES = ['TEAM', 'WANDERING', 'PLAGUE'] as const;
export type ApothecaryType = typeof APOTHECARY_TYPES[number];
export const APOTHECARY_OUTCOMES = ['stay', 'reserves', 'building'] as const;
export type ApothecaryOutcome = (typeof APOTHECARY_OUTCOMES)[number];
export const APOTHECARY_OFFER_KINDS = ['single', 'multiple'] as const;
export const APOTHECARY_NONE_LABELS = ['Decline', 'None'] as const;
export type ApothecaryAudience = 'player' | 'spectator' | 'replay';

export const APOTHECARY_TYPE_LABELS: Readonly<Record<ApothecaryType, string>> = Object.freeze({
  TEAM: 'Team Apothecary',
  WANDERING: 'Wandering Apothecary',
  PLAGUE: 'Plague Doctor',
});

export interface ApothecaryInjuryOffer {
  playerId: string;
  playerState: unknown;
  seriousInjury: unknown;
  offeredTypes: readonly ApothecaryType[];
  base: number;
  outcome: ApothecaryOutcome;
  injury: string;
  /** FFB 3.6.0 (upstream DialogUseApothecaryParameter / InjuryDescription `inducementType`): the knockout reserve
   *  inducement (Bretonnian Pastries) offered for this injury, the server's wire key verbatim; null when none. */
  inducementType: string | null;
}

export interface ApothecaryOffer {
  kind: (typeof APOTHECARY_OFFER_KINDS)[number];
  dialogId: 'useApothecary' | 'useApothecaries';
  teamId: string | null;
  injuries: readonly ApothecaryInjuryOffer[];
  offerKey: string;
}

export interface ApothecaryElectionPrompt extends ApothecaryOffer {
  key: string;
  occurrenceKey: string;
  mine: boolean;
}

export type ApothecaryDecision =
  | { kind: 'use'; injuryIndex: number; apothecaryType?: ApothecaryType }
  | { kind: 'inducement'; injuryIndex: number }
  | { kind: 'none' };

/** Upstream InducementType("bretonnianPastries").getDescription(), the button text of the Java client. */
export const KNOCKOUT_RESERVE_INDUCEMENT_LABELS: Readonly<Record<string, string>> = Object.freeze({
  bretonnianPastries: 'Bretonnian Pastries',
});
export function knockoutReserveInducementLabel(inducementType: string): string {
  return KNOCKOUT_RESERVE_INDUCEMENT_LABELS[inducementType]
    ?? inducementType.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/^./, (c) => c.toUpperCase());
}

export type ApothecaryCommand =
  | {
      netCommandId: typeof NetCommandId.CLIENT_USE_APOTHECARY;
      playerId: string;
      apothecaryUsed: boolean;
      apothecaryType?: ApothecaryType;
      seriousInjury?: unknown;
      playerState?: unknown;
    }
  | {
      netCommandId: typeof NetCommandId.CLIENT_USE_APOTHECARIES;
      injuryDescriptions: [];
    }
  | {
      /** Upstream DialogUseApothecary(ies)Handler: sendUseInducement(knockoutReserveInducement, [playerId]). */
      netCommandId: typeof NetCommandId.CLIENT_USE_INDUCEMENT;
      inducementType: string;
      playerIds: [string];
      card: null;
    };

export interface ApothecaryAuthorityContext {
  audience: ApothecaryAudience;
  myTeamId: string | null | undefined;
  myPlayerIds: ReadonlySet<string>;
}

const INJURY_LABELS: Readonly<Record<number, string>> = Object.freeze({
  0x04: 'STUNNED',
  0x05: 'KNOCKED OUT',
  0x06: 'BADLY HURT',
  0x07: 'SERIOUS INJURY',
  0x08: 'DEAD',
});

const hasOwn = (value: object, key: string): boolean => Object.prototype.hasOwnProperty.call(value, key);

function diagnosticValue(value: unknown): string {
  try { return JSON.stringify(value); }
  catch { return String(value); }
}

function fail(loud: (message: string) => void, message: string): null {
  loud(`apothecary election: ${message}`);
  return null;
}

export function isApothecaryType(value: unknown): value is ApothecaryType {
  return typeof value === 'string' && (APOTHECARY_TYPES as readonly string[]).includes(value);
}

export function apothecaryTypeLabel(type: ApothecaryType): string {
  return APOTHECARY_TYPE_LABELS[type];
}

export interface ApothecaryOption {
  type: ApothecaryType | null;
  /** Set for the knockout reserve inducement button (Bretonnian Pastries): the wire key sent back. */
  inducementType?: string;
  label: string;
}

/** The buttons of one injury, in upstream's order: the apothecary types, then the inducement (DialogUseApothecary
 *  addPastriesButton puts it before None; DialogUseApothecaries after the type buttons). The legacy untyped "Use"
 *  (upstream's Yes/No dialog) only stands for an offer with no types AND no inducement. */
export function apothecaryTypeOptions(
  types: readonly ApothecaryType[],
  legacyUntyped = false,
  inducementType: string | null = null,
): readonly ApothecaryOption[] {
  const options: ApothecaryOption[] = legacyUntyped && types.length === 0 && !inducementType
    ? [Object.freeze({ type: null, label: 'Use' })]
    : types.map((type) => Object.freeze({ type, label: apothecaryTypeLabel(type) }));
  if (inducementType) options.push(Object.freeze({ type: null, inducementType, label: knockoutReserveInducementLabel(inducementType) }));
  return Object.freeze(options);
}

export function apothecaryNoneLabel(offer: Pick<ApothecaryOffer, 'kind' | 'injuries'>): (typeof APOTHECARY_NONE_LABELS)[number] {
  // Upstream names the decline "None" whenever the dialog offers an inducement (DialogUseApothecary / -ies).
  if (offer.injuries.some((injury) => injury.inducementType)) return 'None';
  return offer.kind === 'single' && (offer.injuries[0]?.offeredTypes.length ?? 0) <= 1 ? 'Decline' : 'None';
}

export function apothecaryPromptVisible(
  playActive: boolean,
  hasMountedSurface: boolean,
): boolean {
  return !playActive || hasMountedSurface;
}

export function playerStateBase(value: unknown): number | null {
  if (typeof value === 'number') return value & 0xff;
  if (value && typeof value === 'object') {
    const state = value as { id?: unknown; base?: unknown };
    const base = state.id ?? state.base;
    if (typeof base === 'number') return base & 0xff;
  }
  return null;
}

function parseTypes(
  value: unknown,
  path: string,
  allowEmpty: boolean,
  loud: (message: string) => void,
): readonly ApothecaryType[] | null {
  if (!Array.isArray(value) || (!allowEmpty && value.length < 1)) {
    return fail(loud, `${path} must be ${allowEmpty ? 'an' : 'a non-empty'} array; got ${diagnosticValue(value)}`);
  }
  const types: ApothecaryType[] = [];
  for (const offered of value) {
    if (!isApothecaryType(offered)) {
      return fail(loud, `${path} contains unknown type ${diagnosticValue(offered)}`);
    }
    if (types.includes(offered)) {
      return fail(loud, `${path} contains duplicate type ${diagnosticValue(offered)}`);
    }
    types.push(offered);
  }
  return Object.freeze(types);
}

function parseInjury(
  value: unknown,
  path: string,
  fallbackBase: number,
  allowEmptyTypes: boolean,
  projectSingleTypes: boolean,
  loud: (message: string) => void,
): ApothecaryInjuryOffer | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return fail(loud, `${path} must be an injury object; got ${diagnosticValue(value)}`);
  }
  const raw = value as Record<string, unknown>;
  const playerId = typeof raw.playerId === 'string' ? raw.playerId : '';
  if (!playerId) return fail(loud, `${path}.playerId is missing`);
  if (!hasOwn(raw, 'playerState')) return fail(loud, `${path}.playerState is missing`);
  if (!hasOwn(raw, 'seriousInjury')) return fail(loud, `${path}.seriousInjury is missing`);
  const inducementType = typeof raw.inducementType === 'string' && /^[A-Za-z][A-Za-z0-9]*$/.test(raw.inducementType.trim())
    ? raw.inducementType.trim() : null;
  if (raw.inducementType != null && !inducementType) {
    return fail(loud, `${path}.inducementType is not an inducement key; got ${diagnosticValue(raw.inducementType)}`);
  }
  // FFB 3.6.0 KnockoutReserveService.offerWithoutApothecary / StepApothecaryMultiple.addKnockoutReserveOffers: an
  // injury the coach is asked about ONLY for the inducement carries `apothecaryTypes: []`.
  const parsedTypes = parseTypes(raw.apothecaryTypes, `${path}.apothecaryTypes`, allowEmptyTypes || !!inducementType, loud);
  if (!parsedTypes) return null;
  // Upstream's single dialog exposes only the first two buttons; the multi dialog renders every received type.
  const offeredTypes = projectSingleTypes ? Object.freeze(parsedTypes.slice(0, 2)) : parsedTypes;
  const base = playerStateBase(raw.playerState) ?? (fallbackBase & 0xff);
  const seriousInjury = typeof raw.seriousInjury === 'string'
    ? raw.seriousInjury
    : raw.seriousInjury && typeof raw.seriousInjury === 'object'
      ? String((raw.seriousInjury as { description?: unknown }).description ?? '')
      : '';
  return Object.freeze({
    playerId,
    playerState: raw.playerState,
    seriousInjury: raw.seriousInjury,
    offeredTypes,
    base,
    outcome: base === 0x05 ? 'stay' : base === 0x06 ? 'reserves' : 'building',
    injury: seriousInjury || INJURY_LABELS[base] || 'INJURED',
    inducementType,
  });
}

function offerIdentity(kind: ApothecaryOffer['kind'], teamId: string | null, injuries: readonly ApothecaryInjuryOffer[]): string {
  return JSON.stringify({
    kind,
    teamId,
    injuries: injuries.map((injury) => ({
      playerId: injury.playerId,
      playerState: injury.playerState,
      seriousInjury: injury.seriousInjury,
      apothecaryTypes: injury.offeredTypes,
      ...(injury.inducementType ? { inducementType: injury.inducementType } : {}),
    })),
  });
}

/** Parse the server dialog as-is. It validates vocabulary and never predicts availability. */
export function parseApothecaryOffer(
  dialog: Record<string, unknown>,
  fallbackBase: number | Readonly<Record<string, number>> = 0,
  loud: (message: string) => void = console.error,
): ApothecaryOffer | null {
  if (dialog.dialogId === 'useApothecary') {
    const playerId = typeof dialog.playerId === 'string' ? dialog.playerId : '';
    const base = typeof fallbackBase === 'number' ? fallbackBase : (fallbackBase[playerId] ?? 0);
    const injury = parseInjury(dialog, 'useApothecary', base, true, true, loud);
    if (!injury) return null;
    const injuries = Object.freeze([injury]);
    return Object.freeze({
      kind: 'single', dialogId: 'useApothecary', teamId: null, injuries,
      offerKey: offerIdentity('single', null, injuries),
    });
  }

  if (dialog.dialogId === 'useApothecaries') {
    const teamId = typeof dialog.teamId === 'string' ? dialog.teamId : '';
    if (!teamId) return fail(loud, 'useApothecaries.teamId is missing');
    if (!Array.isArray(dialog.injuryDescriptions) || dialog.injuryDescriptions.length === 0) {
      return fail(loud, `useApothecaries.injuryDescriptions must be non-empty; got ${diagnosticValue(dialog.injuryDescriptions)}`);
    }
    const injuries: ApothecaryInjuryOffer[] = [];
    for (let index = 0; index < dialog.injuryDescriptions.length; index += 1) {
      const raw = dialog.injuryDescriptions[index] as Record<string, unknown> | null;
      const playerId = typeof raw?.playerId === 'string' ? raw.playerId : '';
      const base = typeof fallbackBase === 'number' ? fallbackBase : (fallbackBase[playerId] ?? 0);
      const injury = parseInjury(raw, `useApothecaries.injuryDescriptions[${index}]`, base, false, false, loud);
      if (!injury) return null;
      injuries.push(injury);
    }
    const frozen = Object.freeze(injuries);
    return Object.freeze({
      kind: 'multiple', dialogId: 'useApothecaries', teamId, injuries: frozen,
      offerKey: offerIdentity('multiple', teamId, frozen),
    });
  }

  return null;
}

/** Backward-compatible single-dialog adapter; now preserves every ordered offered type. */
export function useApothecaryPrompt(
  dialog: Record<string, unknown>,
  fallbackBase = 0,
  loud: (message: string) => void = console.error,
): ApothecaryInjuryOffer | null {
  return parseApothecaryOffer(dialog, fallbackBase, loud)?.injuries[0] ?? null;
}

export function ownsApothecaryOffer(
  offer: ApothecaryOffer,
  authority: ApothecaryAuthorityContext,
): boolean {
  if (authority.audience !== 'player') return false;
  if (offer.kind === 'multiple') return !!authority.myTeamId && offer.teamId === authority.myTeamId;
  return authority.myPlayerIds.has(offer.injuries[0]!.playerId);
}

function buildDecisionCommand(offer: ApothecaryOffer, decision: ApothecaryDecision): ApothecaryCommand | null {
  if (decision.kind === 'none') {
    return buildProtocolApothecaryDecline(offer.kind === 'multiple'
      ? { dialogId: offer.dialogId }
      : { dialogId: offer.dialogId, playerId: offer.injuries[0]!.playerId });
  }

  const injury = offer.injuries[decision.injuryIndex];
  if (!injury) return null;
  if (decision.kind === 'inducement') {
    // Upstream DialogUseApothecaryHandler / DialogUseApothecariesHandler: the injured player's id only.
    if (!injury.inducementType) return null;
    return {
      netCommandId: NetCommandId.CLIENT_USE_INDUCEMENT,
      inducementType: injury.inducementType,
      playerIds: [injury.playerId],
      card: null,
    };
  }
  // A pastries-only offer (no types, an inducement) has no apothecary to use: the legacy "Use" never applies to it.
  const untypedLegacySingle = offer.kind === 'single' && injury.offeredTypes.length === 0 && !injury.inducementType
    && decision.apothecaryType == null;
  if (!untypedLegacySingle && (!decision.apothecaryType || !injury.offeredTypes.includes(decision.apothecaryType))) return null;
  if (offer.kind === 'single') {
    return {
      netCommandId: NetCommandId.CLIENT_USE_APOTHECARY,
      playerId: injury.playerId,
      apothecaryUsed: true,
      ...(decision.apothecaryType ? { apothecaryType: decision.apothecaryType } : {}),
    };
  }
  return {
    netCommandId: NetCommandId.CLIENT_USE_APOTHECARY,
    playerId: injury.playerId,
    apothecaryUsed: true,
    apothecaryType: decision.apothecaryType!,
    seriousInjury: injury.seriousInjury,
    playerState: injury.playerState,
  };
}

/**
 * Owner 12-10 ("option 2"): how a headless seat answers an apothecary election.
 *  - 'decline': a headless client nobody declared (store harnesses, an undeclared driver) sends upstream's decline.
 *  - 'use': a seat DECLARED automation-driven (bots, rigs, the coach brain) uses what the server offers.
 * A human seat never reaches this: the store arms its card instead.
 */
export type HeadlessApothecaryPolicy = 'decline' | 'use';

/** An automated seat's pick: Bretonnian Pastries before the apothecary when one injury offers both. FFB 3.6.0
 *  (upstream d1e3d62d8): the pair is only ever offered for a Knocked Out player, and on a failed roll
 *  KnockoutReserveService.use calls KnockoutReserveService.resetOffer, which puts WAIT_FOR_APOTHECARY_USE back to
 *  DO_REQUEST - the step re-offers the SAME dialog with the apothecary still on it. So trying the Pastries first never
 *  forfeits the apothecary; using the apothecary first would forfeit the Pastries for that KO and spend the apothecary
 *  on the least severe injury. Flip to false to prefer the apothecary outright. */
export const AUTOMATED_SEAT_PASTRIES_BEFORE_APOTHECARY = true;

/** The knockout reserve inducements an automated seat may use by itself (the only one FFB 3.6.0 has). */
export const AUTOMATED_SEAT_KNOCKOUT_RESERVE_INDUCEMENTS: ReadonlySet<string> = new Set(['bretonnianPastries']);

/** Sol 6.1 P2 (12-11): an inducement an automated seat may use on this injury - a supported key on a Knocked Out
 *  player (KnockoutReserveService.isEligible). */
function automaticallyUsableInducement(injury: ApothecaryInjuryOffer): boolean {
  return !!injury.inducementType && AUTOMATED_SEAT_KNOCKOUT_RESERVE_INDUCEMENTS.has(injury.inducementType)
    && playerStateBase(injury.playerState) === 0x05;
}

/** Rank of an injury by its player state base (FFB PlayerState): Dead > Serious Injury > Badly Hurt > Knocked Out;
 *  anything that is not an injury (Reserve, Standing, Prone, Stunned) ranks 0. */
export function injurySeverityRank(playerState: unknown): number {
  switch (playerStateBase(playerState)) {
    case 0x08: return 4;
    case 0x07: return 3;
    case 0x06: return 2;
    case 0x05: return 1;
    default: return 0;
  }
}

export interface HeadlessApothecaryAnswer {
  command: ApothecaryCommand;
  decision: ApothecaryDecision;
  /** The injury the answer uses something on; null for a decline. */
  injury: ApothecaryInjuryOffer | null;
}

/** The automated seat's decision for one parsed offer, or null when nothing in it is usable. One answer per dialog
 *  (upstream DialogUseApothecariesHandler sends one player's choice; StepApothecaryMultiple asks again for the rest),
 *  so a multi dialog answers the most severe usable injury first (server order breaks ties).
 *  'inconsistent' (Sol 6.1 P2, 12-11): the offer names a player outside `ownPlayerIds`, or carries an inducement this
 *  seat may not use by itself (unknown key, or a player who is not Knocked Out) - the caller sends nothing at all. */
export function automatedSeatApothecaryDecision(
  offer: ApothecaryOffer,
  ownPlayerIds?: ReadonlySet<string>,
): ApothecaryDecision | 'inconsistent' | null {
  if (ownPlayerIds && offer.injuries.some((injury) => !ownPlayerIds.has(injury.playerId))) return 'inconsistent';
  if (offer.injuries.some((injury) => injury.inducementType && !automaticallyUsableInducement(injury))) return 'inconsistent';
  let best: { index: number; rank: number } | null = null;
  offer.injuries.forEach((injury, index) => {
    const legacyUntyped = offer.kind === 'single' && injury.offeredTypes.length === 0 && !injury.inducementType;
    if (injury.offeredTypes.length === 0 && !injury.inducementType && !legacyUntyped) return;
    const rank = injurySeverityRank(injury.playerState);
    if (!best || rank > best.rank) best = { index, rank };
  });
  if (!best) return null;
  const injuryIndex = (best as { index: number }).index;
  const injury = offer.injuries[injuryIndex]!;
  if (injury.inducementType && (injury.offeredTypes.length === 0 || AUTOMATED_SEAT_PASTRIES_BEFORE_APOTHECARY)) {
    return { kind: 'inducement', injuryIndex };
  }
  // the server's first offered type (upstream button order); an untyped legacy single offer is upstream's Yes
  return injury.offeredTypes.length
    ? { kind: 'use', injuryIndex, apothecaryType: injury.offeredTypes[0]! }
    : { kind: 'use', injuryIndex };
}

/** Automatic response for a non-UI seat (see HeadlessApothecaryPolicy). Invalid server payloads fail closed. */
export function buildHeadlessApothecaryAnswer(
  dialog: Record<string, unknown>,
  policy: HeadlessApothecaryPolicy,
  loud: (message: string) => void = console.error,
  /** 'use' only: the seat's own player ids; an offer naming anyone else gets no answer. */
  ownPlayerIds?: ReadonlySet<string>,
): HeadlessApothecaryAnswer | null {
  const offer = parseApothecaryOffer(dialog, 0, loud);
  if (!offer) return null;
  const picked = policy === 'use' ? automatedSeatApothecaryDecision(offer, ownPlayerIds) : null;
  if (picked === 'inconsistent') {
    loud('apothecary election: automated seat sends nothing for an offer naming a foreign player or an inducement it may not use');
    return null;
  }
  const decision: ApothecaryDecision = picked ?? { kind: 'none' };
  if (decision.kind !== 'none') {
    const command = buildDecisionCommand(offer, decision);
    if (command) return { command, decision, injury: offer.injuries[decision.injuryIndex] ?? null };
  }
  const decline = buildProtocolApothecaryDecline(dialog, loud);
  return decline ? { command: decline, decision: { kind: 'none' }, injury: null } : null;
}

/** An automated seat's answer to `apothecaryChoice` (the apothecary's re-rolled injury vs the original): keep the
 *  less severe result; on a tie keep the new one (the earlier headless answer). Reads the dialog's own fields
 *  (DialogApothecaryChoiceParameter playerStateOld/New, seriousInjuryOld/New). */
export function lessSevereApothecaryResult(dialog: Record<string, unknown>): 'old' | 'new' {
  const oldRank = injurySeverityRank(dialog.playerStateOld);
  const newRank = injurySeverityRank(dialog.playerStateNew);
  if (oldRank !== newRank) return oldRank < newRank ? 'old' : 'new';
  // same state: a result with no lasting injury beats one with
  const hasSerious = (value: unknown) => value != null && value !== '';
  if (hasSerious(dialog.seriousInjuryOld) !== hasSerious(dialog.seriousInjuryNew)) {
    return hasSerious(dialog.seriousInjuryOld) ? 'new' : 'old';
  }
  return 'new';
}

/** Owns one live election and rejects duplicate, stale, replaced, or unauthorized answers. */
export class ApothecaryElectionController {
  private active: ApothecaryElectionPrompt | null = null;
  private answeredKey: string | null = null;

  arm(
    dialog: Record<string, unknown>,
    occurrenceKey: string,
    authority: ApothecaryAuthorityContext,
    fallbackBase: number | Readonly<Record<string, number>> = 0,
    loud: (message: string) => void = console.error,
  ): ApothecaryElectionPrompt | null {
    const offer = parseApothecaryOffer(dialog, fallbackBase, loud);
    if (!offer || !occurrenceKey) {
      this.active = null;
      return null;
    }
    const key = `${occurrenceKey}|${offer.offerKey}`;
    if (this.answeredKey === key) return null;
    this.active = Object.freeze({
      ...offer,
      key,
      occurrenceKey,
      mine: ownsApothecaryOffer(offer, authority),
    });
    return this.active;
  }

  answer(
    promptKey: string,
    decision: ApothecaryDecision,
    liveDialog: Record<string, unknown> | null | undefined,
    liveOccurrenceKey: string | null | undefined,
    authority: ApothecaryAuthorityContext,
    loud: (message: string) => void = console.error,
  ): ApothecaryCommand | null {
    const active = this.active;
    if (!active || active.key !== promptKey || this.answeredKey === active.key) return null;
    if (!active.mine || !ownsApothecaryOffer(active, authority)) return null;
    if (!liveDialog || liveOccurrenceKey !== active.occurrenceKey) return null;
    const live = parseApothecaryOffer(liveDialog, 0, loud);
    if (!live || live.offerKey !== active.offerKey) return null;
    const command = buildDecisionCommand(active, decision);
    if (!command) return null;
    return command;
  }

  /** Commit the one-shot latch only after the caller confirms transport accepted the command. */
  commitAnswered(promptKey: string): boolean {
    if (!this.active || this.active.key !== promptKey || this.answeredKey === promptKey) return false;
    this.answeredKey = promptKey;
    return true;
  }

  clear(): void {
    this.active = null;
    this.answeredKey = null;
  }

  current(): ApothecaryElectionPrompt | null {
    return this.active;
  }
}
