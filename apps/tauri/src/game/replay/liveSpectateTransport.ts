import {
  ReplayAutoPlayer,
  REAL_TIME_REPLAY_FALLBACK_MS,
  activationCursors,
  activationSkipTarget,
  labelReplayTurnMarkers,
  type ReplaySpeed,
  type ReplayTurnMarker,
} from './replayController';
import { LiveSpectateHistory, type SpectatorSegment } from './liveSpectateHistory';
import { LiveSpectateReview, type SpectatorPresentationAdapter } from './liveSpectateReview';
import { sameSpectatorIdentity, type SpectatorCursor, type SpectatorCheckpoint } from './spectatorCheckpoint';
import type { ReviewControlsBinding } from './reviewControlsBinding';
import { turnSideIsHome } from '../blastinSecondBeat';
import { disposeLive, t } from '../../i18n';

/** i18n 10-23: segment interruptions are English DATA (compared, e.g. the join boundary); only the label is localised. */
const INTERRUPTION_KEYS: Readonly<Record<string, string>> = {
  'Before you joined': 'replay.segment.beforeYouJoined',
  'Connection replaced': 'replay.text.connectionReplaced',
  'Live feed disconnected': 'replay.text.liveFeedDisconnected',
  'New match snapshot': 'replay.text.newMatchSnapshot',
};
function interruptionLabel(interruption: string): string {
  const key = INTERRUPTION_KEYS[interruption];
  return key ? t(key) : interruption;
}

function positionLabel(checkpoint: SpectatorCheckpoint | null): string {
  if (!checkpoint) return t('replay.text.unknownStartingPosition');
  const g = checkpoint.model;
  const side = turnSideIsHome(g) ? 'Home' : 'Away'; // S46
  const turn = (turnSideIsHome(g) ? g.turnDataHome : g.turnDataAway)?.turnNr;
  const half = g.half === 0 ? 'Pre-game' : g.half >= 3 ? 'Overtime' : 'Half ' + g.half;
  const phase = g.turnMode === 'setup' ? ' · Setup' : '';
  return half + ' · ' + side + ' Turn ' + (turn ?? '?') + phase;
}

/** Uses the existing replay speed scheduler while retaining the live-review source
 * at the recorded tail. Only GO TO LIVE switches the presentation source. */
export class LiveSpectateTransport {
  readonly review: LiveSpectateReview;
  private readonly autoPlayer: ReplayAutoPlayer;
  constructor(readonly history: LiveSpectateHistory, private readonly adapter: SpectatorPresentationAdapter) {
    this.review = new LiveSpectateReview(history, adapter);
    this.autoPlayer = new ReplayAutoPlayer({
      step: async (presentationSpeed) => {
        adapter.setPresentationSpeed?.(presentationSpeed);
        const advanced = await this.review.stepForward();
        if (!advanced) adapter.setPresentationSpeed?.(1);
        return advanced;
      },
      nextRealTimeDelayMs: () => this.nextDelay(),
      onState: () => adapter.onChange?.(),
      onError: () => this.review.pausePlayback(),
    });
  }
  get playback() { return this.autoPlayer.state(); }
  controls(): ReviewControlsBinding {
    const visible = this.review.visible;
    const window = this.window;
    const cursor = visible?.cursor.sequence ?? 0;
    const event = visible ? this.history.eventAfter({ ...visible.cursor, sequence: cursor - 1 }) : null;
    const segments = this.history.coverage();
    const head = this.history.head;
    const inLiveSegment = !!visible && !!head && sameSpectatorIdentity(visible.cursor, head.cursor);
    const behind = inLiveSegment ? head!.cursor.sequence - cursor : null;
    const first = window ? this.history.checkpointAt({ ...window.identity, sequence: window.start }) : null;
    // Owner 09-14: the pre-join history's turns are listed the same way as the live ones — every segment, in order,
    // each marker naming its segment so a pick can cross into it.
    const turnMarkers = window ? this.allTurnMarkers() : [];
    return {
      coverageLabel: first ? t('replay.text.historyAvailableFrom') + positionLabel(first) : t('replay.text.earlierHistoryLimitReached'),
      positionLabel: positionLabel(visible),
      turnMarkers,
      liveDistanceLabel: this.history.staleReason ? t('replay.text.liveFeedUnavailable') + this.history.staleReason
        : !inLiveSegment ? t('replay.text.earlierSegmentLivePosition')
        : behind === 0 ? t('replay.text.atLiveEdgeGo') : behind + ' events behind',
      selectedSegment: visible?.cursor.segmentId ?? null,
      // Owner 09-16: the pre-join backfill's start line reads as history only; its "Before you joined" note moves to
      // the last turn it holds (ReplayControls, keyed by joinBoundary) — the line that really is before the join.
      segments: segments.map((segment) => {
        const joinBoundary = segment.interruption === 'Before you joined';
        const start = positionLabel(this.history.checkpointAt({ ...segment.identity, sequence: segment.start }));
        return { id: segment.identity.segmentId, joinBoundary,
          label: joinBoundary ? start + t('replay.segment.earlierHistorySuffix') : start + (segment.interruption ? ' · ' + interruptionLabel(segment.interruption) : t('replay.segment.currentConnectionSuffix')) };
      }),
      selectSegment: (id) => this.selectSegment(id),
      status: { phase: ['paused', 'playing'].includes(this.review.phase) ? 'ready' : this.review.phase,
        cursor, total: this.review.scrubMaximum?.sequence ?? window?.end ?? cursor,
        commandNr: event?.command.commandNr ?? null, failure: this.review.failure ? { message: this.review.failure } : null },
      minimum: window?.start ?? cursor, ...this.playback, pinned: this.review.pinned,
      notice: this.review.pinned ? t('replay.text.thisPositionIsRetained') : this.history.notice ?? null,
      canGoLive: !!this.history.head && !this.history.staleReason && this.review.phase !== 'returning',
      play: () => this.play(), pause: () => this.pause(), stepForward: () => this.stepForward(), stepBackward: () => this.stepBackward(),
      turn: (direction) => this.turn(direction), seek: (sequence) => this.seek(sequence), setSpeed: (speed) => this.setSpeed(speed),
      seekTurn: (marker) => this.seekTurn(marker),
      canTurn: (direction) => this.canTurn(direction),
      activation: (direction) => this.activation(direction),
      canActivation: (direction) => this.canActivation(direction),
      beginScrub: () => this.beginScrub(), endScrub: () => this.endScrub(), goToLive: () => this.goToLive(),
    };
  }
  get window() {
    const cursor = this.review.visible?.cursor;
    return cursor ? this.history.coverage().find((segment) => sameSpectatorIdentity(segment.identity, cursor)) ?? null : null;
  }
  received(): void { this.review.received(); }
  /** `force` enters review even when the history stopped recording (stale feed hand-off); the position is pinned then. */
  async pauseLive(force = false): Promise<void> { this.autoPlayer.pause(); await this.review.pause(force); }
  play(): boolean {
    if (this.review.source !== 'live-review' || this.review.phase !== 'paused' || this.review.pinned) return false;
    const cursor = this.review.visible?.cursor;
    return !!cursor && !!this.history.eventAfter(cursor) && this.autoPlayer.play();
  }
  pause(): void { this.autoPlayer.pause(); this.review.pausePlayback(); }
  setSpeed(speed: ReplaySpeed): void { this.autoPlayer.setSpeed(speed); }
  async seek(sequence: number): Promise<boolean> {
    this.autoPlayer.pause();
    const cursor = this.review.visible?.cursor;
    if (!cursor || !Number.isSafeInteger(sequence)) return false;
    return this.review.seek({ ...cursor, sequence });
  }
  async selectSegment(id: number): Promise<boolean> {
    this.pause();
    this.endScrub();
    const segment = this.history.coverage().find((item) => item.identity.segmentId === id);
    return segment ? this.review.seek({ ...segment.identity, sequence: segment.start }) : false;
  }
  async stepBackward(): Promise<boolean> {
    const cursor = this.review.visible?.cursor;
    return cursor ? this.seek(cursor.sequence - 1) : false;
  }
  async stepForward(): Promise<boolean> {
    this.pause();
    this.adapter.setPresentationSpeed?.(1); // a single step plays at its normal length
    return this.review.stepForward();
  }
  async turn(direction: -1 | 1): Promise<boolean> {
    const cursor = this.review.visible?.cursor;
    const window = this.window;
    if (!cursor || !window || this.review.pinned) return false;
    const boundaries = [...new Set(this.availableTurnMarkers(window).map((marker) => marker.cursor))];
    const target = direction < 0 ? boundaries.filter((n) => n < cursor.sequence).at(-1)
      : boundaries.find((n) => n > cursor.sequence) ?? (cursor.sequence < window.end ? window.end : undefined);
    if (target !== undefined && target !== cursor.sequence) return this.seek(target);
    // Owner 09-14: past this segment's turns, the step continues into the neighbouring segment (the pre-join history
    // behind the live one, or the live one ahead of it) — the same walk the TURNS list shows.
    const neighbour = this.neighbourSegment(window, direction);
    if (!neighbour) return false;
    const markers = this.availableTurnMarkers(neighbour).map((marker) => marker.cursor);
    const landing = direction < 0 ? (markers.at(-1) ?? neighbour.end) : (markers[0] ?? neighbour.start);
    this.pause();
    this.endScrub();
    return this.review.seek({ ...neighbour.identity, sequence: landing });
  }
  /** Whether Previous/Next turn has somewhere to go — inside this segment or in the neighbouring one (Astra 09-14: the
   *  toolbar greyed the buttons at the segment edge, so the crossing could never be pressed). */
  canTurn(direction: -1 | 1): boolean {
    const cursor = this.review.visible?.cursor;
    const window = this.window;
    if (!cursor || !window || this.review.pinned) return false;
    if (direction < 0 ? cursor.sequence > window.start : cursor.sequence < window.end) return true;
    return !!this.neighbourSegment(window, direction);
  }
  /** Owner 09-27: ">>" / "<<" — the next / previous player activation inside the visible segment. */
  async activation(direction: -1 | 1): Promise<boolean> {
    const target = this.activationTarget(direction);
    return target == null ? false : this.seek(target);
  }
  canActivation(direction: -1 | 1): boolean { return this.activationTarget(direction) != null; }
  private activationTarget(direction: -1 | 1): number | null {
    const cursor = this.review.visible?.cursor;
    const window = this.window;
    if (!cursor || !window || this.review.pinned) return null;
    return activationSkipTarget(this.segmentActivations(window), cursor.sequence, direction);
  }
  /** One scan per segment extent: the live tail grows by an event at a time, a sealed segment never rescans. */
  private activationCache: { segmentId: number; start: number; end: number; cursors: number[] } | null = null;
  private segmentActivations(window: SpectatorSegment): readonly number[] {
    const cached = this.activationCache;
    if (cached && cached.segmentId === window.identity.segmentId && cached.start === window.start && cached.end === window.end) return cached.cursors;
    const commands = [];
    for (let sequence = window.start; sequence < window.end; sequence += 1) {
      const event = this.history.eventAfter({ ...window.identity, sequence });
      if (!event) break;
      commands.push(event.command);
    }
    const cursors = activationCursors(commands).map((cursor) => cursor + window.start);
    this.activationCache = { segmentId: window.identity.segmentId, start: window.start, end: window.end, cursors };
    return cursors;
  }
  private neighbourSegment(window: SpectatorSegment, direction: -1 | 1): SpectatorSegment | null {
    const segments = this.history.coverage();
    const index = segments.findIndex((segment) => sameSpectatorIdentity(segment.identity, window.identity));
    return index < 0 ? null : segments[index + direction] ?? null;
  }
  /** A TURNS pick: within the visible segment a plain seek; in another segment a cross-segment seek. */
  async seekTurn(marker: ReplayTurnMarker): Promise<boolean> {
    const cursor = this.review.visible?.cursor;
    if (!cursor) return false;
    if (marker.segmentId === undefined || marker.segmentId === cursor.segmentId) return this.seek(marker.cursor);
    this.pause();
    this.endScrub();
    const segment = this.history.coverage().find((item) => item.identity.segmentId === marker.segmentId);
    return segment ? this.review.seek({ ...segment.identity, sequence: marker.cursor }) : false;
  }
  private allTurnMarkers(): ReplayTurnMarker[] {
    const unlabelled: Omit<ReplayTurnMarker, 'label'>[] = [];
    for (const segment of this.history.coverage()) {
      for (const marker of this.scanTurnMarkers(segment)) unlabelled.push({ ...marker, segmentId: segment.identity.segmentId });
    }
    return labelReplayTurnMarkers(unlabelled);
  }
  beginScrub(): SpectatorCursor | null {
    if (this.review.scrubMaximum) return this.review.scrubMaximum;
    this.pause(); return this.review.beginScrub();
  }
  endScrub(): void { this.review.endScrub(); }
  async goToLive(): Promise<boolean> { this.autoPlayer.pause(); return this.review.goToLive(); }
  dispose(): void { this.autoPlayer.dispose(); this.review.dispose(); disposeLive(this.history); } // + the history's live-switch registrations
  private availableTurnMarkers(window: NonNullable<LiveSpectateTransport['window']>): ReplayTurnMarker[] {
    return labelReplayTurnMarkers(this.scanTurnMarkers(window));
  }
  /** The boundaries the history recorded at admission/preparation, inside the segment's current coverage. */
  private scanTurnMarkers(window: NonNullable<LiveSpectateTransport['window']>): Omit<ReplayTurnMarker, 'label'>[] {
    return window.turnMarkers.filter((marker) => marker.cursor >= window.start && marker.cursor <= window.end);
  }
  private nextDelay(): number {
    const cursor = this.review.visible?.cursor;
    if (!cursor) return REAL_TIME_REPLAY_FALLBACK_MS;
    const next = this.history.eventAfter(cursor);
    const previous = this.history.eventAfter({ ...cursor, sequence: cursor.sequence - 1 });
    return next && previous ? Math.max(0, next.receivedMonotonicAt - previous.receivedMonotonicAt) : REAL_TIME_REPLAY_FALLBACK_MS;
  }
}
