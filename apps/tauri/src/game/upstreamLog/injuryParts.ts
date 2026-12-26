/** The parts of a ReportInjury every reader needs the same way: which rolls the report shows (SkipInjuryParts) and the
 *  size of the modifiers it lists by name (the wire carries names only; the sizes are upstream's own modifier tables). */
import type { GameJson } from '@fumbbl40k/ffb-protocol';
import { num, playerById, skillIntValue, strings, tablesOf, type Report } from './model';

/** SkipInjuryParts (report/logcontrol): which parts an injury report leaves to its twin. */
export function skipParts(value: unknown): { armour: boolean; injury: boolean; cas: boolean } {
  switch (value) {
    case 'ARMOUR': return { armour: true, injury: false, cas: false };
    case 'ARMOUR_AND_CAS': return { armour: true, injury: false, cas: true };
    case 'ARMOUR_AND_INJURY': return { armour: true, injury: true, cas: true };
    case 'EVERYTHING_BUT_CAS': return { armour: true, injury: true, cas: false };
    case 'INJURY': return { armour: false, injury: true, cas: true };
    case 'CAS': return { armour: false, injury: false, cas: true };
    default: return { armour: false, injury: false, cas: false };
  }
}

export interface InjuryReportModifier<Row> {
  name: string;
  /** Upstream's table row; undefined = a modifier this client does not know (its size counts as 0 in `value`). */
  row: Row | undefined;
  value: number;
  /** `value` is the size upstream uses. False = an unknown modifier, or one this client cannot size (Dwarfen Scourge is
   *  1 or 2 by the defender's position, the attacker is not on the roster ...); the log still prints `value` as is. */
  known: boolean;
}
type ArmourRow = ReturnType<typeof tablesOf>['armourModifiers'][string];
type InjuryRow = ReturnType<typeof tablesOf>['injuryModifiers'][string];

/** Player.getSkillIntValue gives the modifier's size only for a rostered player and a skill that carries a number. */
function skillSizeKnown(game: GameJson | null, playerId: unknown, skill: string | undefined): boolean {
  const row = skill ? tablesOf(game).skills[skill] : undefined;
  return !!row && !!playerById(game, playerId) && (row.evaluator === 'MODIFIER' || row.evaluator === 'ROLL' || row.defaultValue !== 0);
}

export function armourModifierRows(r: Report, game: GameJson | null): InjuryReportModifier<ArmourRow>[] {
  const table = tablesOf(game).armourModifiers;
  return strings(r.armorModifiers).map((name) => {
    const row: ArmourRow | undefined = table[name];
    const value = !row ? 0 : row.kind === 'variableAttacker' ? skillIntValue(game, playerById(game, r.attackerId), row.registeredTo ?? null) : num(row.value);
    const known = !!row && (row.kind !== 'variableAttacker' || skillSizeKnown(game, r.attackerId, row.registeredTo));
    return { name, row, value, known };
  });
}

export function injuryModifierRows(r: Report, game: GameJson | null): InjuryReportModifier<InjuryRow>[] {
  const table = tablesOf(game).injuryModifiers;
  return strings(r.injuryModifiers).map((name) => {
    const row: InjuryRow | undefined = table[name];
    const value = !row ? 0
      : row.kind === 'variableAttacker' ? skillIntValue(game, playerById(game, r.attackerId), row.registeredTo ?? null)
      : row.kind === 'variableDefender' ? skillIntValue(game, playerById(game, r.defenderId), row.registeredTo ?? null)
      : num(row.value);
    const known = !!row && row.kind !== 'variableOther'
      && (row.kind === 'static' || skillSizeKnown(game, row.kind === 'variableDefender' ? r.defenderId : r.attackerId, row.registeredTo));
    return { name, row, value, known };
  });
}
