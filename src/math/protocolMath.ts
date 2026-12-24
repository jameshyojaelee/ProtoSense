import type { ConsistencyCheckResult } from '../../types';
import type { ProtocolExtraction } from '../../types/protocol';

export interface ParsedVolume {
  value: number;
  unit: 'nL' | 'uL' | 'mL' | 'L';
  ul: number;
  raw: string;
}

export type ConcentrationFamily = 'molar' | 'mass_per_vol' | 'percent' | 'fold';

export interface ParsedConcentration {
  value: number;
  unit: string;
  family: ConcentrationFamily;
  /** Normalized base value: uM for molar, ug/mL for mass_per_vol, % for percent, X for fold */
  baseValue: number;
  baseUnit: string;
  raw: string;
}

export interface DilutionRecipe {
  reagent: string;
  stockConc: ParsedConcentration;
  targetConc: ParsedConcentration;
  finalVolumeUl: number;
  stockVolumeUl: number;
  diluentVolumeUl: number;
  dilutionFactor: number;
  calculation: string;
  instruction: string;
}

export interface ParsedDuration {
  minutes: number;
  raw: string;
  note?: string;
}

const VOLUME_TO_UL: Record<string, { unit: ParsedVolume['unit']; factor: number }> = {
  nl: { unit: 'nL', factor: 1e-3 },
  ul: { unit: 'uL', factor: 1 },
  ml: { unit: 'mL', factor: 1e3 },
  l: { unit: 'L', factor: 1e6 },
};

const CONC_CONVERSIONS: Record<
  string,
  { family: ConcentrationFamily; factor: number; baseUnit: string }
> = {
  pm: { family: 'molar', factor: 1e-6, baseUnit: 'uM' },
  nm: { family: 'molar', factor: 1e-3, baseUnit: 'uM' },
  um: { family: 'molar', factor: 1, baseUnit: 'uM' },
  mm: { family: 'molar', factor: 1e3, baseUnit: 'uM' },
  m: { family: 'molar', factor: 1e6, baseUnit: 'uM' },
  'pg/ml': { family: 'mass_per_vol', factor: 1e-6, baseUnit: 'ug/mL' },
  'ng/ml': { family: 'mass_per_vol', factor: 1e-3, baseUnit: 'ug/mL' },
  'ug/ml': { family: 'mass_per_vol', factor: 1, baseUnit: 'ug/mL' },
  'mg/ml': { family: 'mass_per_vol', factor: 1e3, baseUnit: 'ug/mL' },
  'g/ml': { family: 'mass_per_vol', factor: 1e6, baseUnit: 'ug/mL' },
  'pg/ul': { family: 'mass_per_vol', factor: 1e-3, baseUnit: 'ug/mL' },
  'ng/ul': { family: 'mass_per_vol', factor: 1, baseUnit: 'ug/mL' },
  'ug/ul': { family: 'mass_per_vol', factor: 1e3, baseUnit: 'ug/mL' },
  'mg/ul': { family: 'mass_per_vol', factor: 1e6, baseUnit: 'ug/mL' },
  '%': { family: 'percent', factor: 1, baseUnit: '%' },
  x: { family: 'fold', factor: 1, baseUnit: 'X' },
};

const MICRO_CHARS_RE = /[µμ]/g;
const UNICODE_MINUS_RE = /[\u2212\u2010-\u2015]/g;
const NUM_SCI_PATTERN = '[+-]?(?:\\d+(?:\\.\\d+)?|\\.\\d+)(?:[eE][+-]?\\d+)?';
const VOL_UNIT_PATTERN = 'nL|[uµμ]L|mL|L';
const CONC_UNIT_PATTERN =
  '(?:pg|ng|[uµμ]g|mg|g)\\/mL|(?:pg|ng|[uµμ]g|mg)\\/[uµμ]L|pM|nM|[uµμ]M|mM|M|%|X';
const VOLUME_RE = new RegExp(`(?<![A-Za-z0-9_.+-])(${NUM_SCI_PATTERN})\\s*(${VOL_UNIT_PATTERN})\\b`, 'i');
const CONC_RE = new RegExp(`(?<![A-Za-z0-9_.+-])(${NUM_SCI_PATTERN})\\s*(${CONC_UNIT_PATTERN})(?![A-Za-z])`, 'i');
const CONC_PAIR_RE = new RegExp(
  `(?<![A-Za-z0-9_.+-])(${NUM_SCI_PATTERN}\\s*(?:${CONC_UNIT_PATTERN}))\\s*(?:stock\\s*)?(?:->|to|diluted\\s+to)\\s*(${NUM_SCI_PATTERN}\\s*(?:${CONC_UNIT_PATTERN}))(?![A-Za-z])`,
  'i'
);

function normalizeUnitKey(unit: string): string {
  return unit.replace(MICRO_CHARS_RE, 'u').toLowerCase();
}

function normalizeMinusSigns(raw: string): string {
  return raw.replace(UNICODE_MINUS_RE, '-');
}

const TIME_UNITS_TO_MINUTES: Record<string, number> = {
  s: 1 / 60,
  sec: 1 / 60,
  secs: 1 / 60,
  second: 1 / 60,
  seconds: 1 / 60,
  min: 1,
  mins: 1,
  minute: 1,
  minutes: 1,
  m: 1,
  h: 60,
  hr: 60,
  hrs: 60,
  hour: 60,
  hours: 60,
  d: 1440,
  day: 1440,
  days: 1440,
};

function roundClean(value: number, digits = 3): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

/** Deterministically parse a duration expression into minutes (or null if unparseable). */
export function parseDurationMinutes(raw: string | null | undefined): ParsedDuration | null {
  if (!raw || !raw.trim()) return null;
  const trimmed = raw.trim();
  const lower = trimmed.toLowerCase();

  if (/\bovernight\b|\bo\/n\b/.test(lower)) {
    return { minutes: 960, raw: trimmed, note: 'overnight assumed 16 h (960 min)' };
  }

  // Range expression e.g. "30-60 min" or "1 to 2 hours"
  const rangeMatch =
    /(\d+(?:\.\d+)?)\s*(?:-|–|—|to)\s*(\d+(?:\.\d+)?)\s*(seconds?|secs?|s|minutes?|mins?|min|hours?|hrs?|hr|h|days?|d)\b/i.exec(
      trimmed
    );
  if (rangeMatch) {
    const low = Number(rangeMatch[1]);
    const high = Number(rangeMatch[2]);
    const factor = TIME_UNITS_TO_MINUTES[rangeMatch[3].toLowerCase()];
    if (Number.isFinite(low) && Number.isFinite(high) && factor) {
      const midpoint = ((low + high) / 2) * factor;
      return {
        minutes: roundClean(midpoint, 2),
        raw: trimmed,
        note: `range midpoint (${low}-${high} ${rangeMatch[3]})`,
      };
    }
  }

  // Compound or single expressions e.g. "2 h 30 min", "1.5 hours", "45 s"
  const tokenRe =
    /(\d+(?:\.\d+)?)\s*(seconds?|secs?|s|minutes?|mins?|min|hours?|hrs?|hr|h|days?|d)\b/gi;
  let totalMinutes = 0;
  let matched = false;
  for (const match of trimmed.matchAll(tokenRe)) {
    const num = Number(match[1]);
    const unitKey = match[2].toLowerCase();
    const factor = TIME_UNITS_TO_MINUTES[unitKey];
    if (Number.isFinite(num) && factor) {
      totalMinutes += num * factor;
      matched = true;
    }
  }
  if (!matched) return null;
  return { minutes: roundClean(totalMinutes, 2), raw: trimmed };
}

/** Deterministically parse a volume expression into microliters (uL). */
export function parseVolumeUl(raw: string | null | undefined): ParsedVolume | null {
  if (!raw || !raw.trim()) return null;
  const match = VOLUME_RE.exec(normalizeMinusSigns(raw.trim()));
  if (!match) return null;
  const numToken = match[1];
  if (numToken.startsWith('-')) return null;
  const value = Number(numToken);
  const key = normalizeUnitKey(match[2]);
  const entry = VOLUME_TO_UL[key];
  if (!Number.isFinite(value) || value < 0 || !entry) return null;
  return {
    value,
    unit: entry.unit,
    ul: roundClean(value * entry.factor, 6),
    raw: match[0],
  };
}

/** Deterministically parse a concentration expression into normalized base units. */
export function parseConcentration(raw: string | null | undefined): ParsedConcentration | null {
  if (!raw || !raw.trim()) return null;
  const match = CONC_RE.exec(normalizeMinusSigns(raw.trim()));
  if (!match) return null;
  const numToken = match[1];
  if (numToken.startsWith('-')) return null;
  const value = Number(numToken);
  const rawUnit = match[2];
  // Distinguish 'm' vs 'M' carefully when matching single-letter molarity
  const key = rawUnit === 'm' ? '' : normalizeUnitKey(rawUnit);
  const conv = CONC_CONVERSIONS[key];
  if (!Number.isFinite(value) || value <= 0 || !conv) return null;
  return {
    value,
    unit: rawUnit,
    family: conv.family,
    baseValue: value * conv.factor,
    baseUnit: conv.baseUnit,
    raw: match[0],
  };
}

/** Pure deterministic C1 * V1 = C2 * V2 dilution calculator. */
export function computeDilutionC1V1(params: {
  reagent: string;
  stock: string | ParsedConcentration;
  target: string | ParsedConcentration;
  finalVolume: string | ParsedVolume | number;
}): DilutionRecipe {
  const stockConc = typeof params.stock === 'string' ? parseConcentration(params.stock) : params.stock;
  const targetConc =
    typeof params.target === 'string' ? parseConcentration(params.target) : params.target;
  const finalVolumeUl =
    typeof params.finalVolume === 'number'
      ? params.finalVolume
      : typeof params.finalVolume === 'string'
        ? parseVolumeUl(params.finalVolume)?.ul ?? NaN
        : params.finalVolume.ul;

  if (!stockConc || !Number.isFinite(stockConc.baseValue) || stockConc.baseValue <= 0) {
    throw new Error(`Invalid stock concentration for ${params.reagent}`);
  }
  if (!targetConc || !Number.isFinite(targetConc.baseValue) || targetConc.baseValue <= 0) {
    throw new Error(`Invalid target concentration for ${params.reagent}`);
  }
  if (!Number.isFinite(finalVolumeUl) || finalVolumeUl <= 0) {
    throw new Error(`Final volume must be a positive finite volume in uL for ${params.reagent}`);
  }
  if (stockConc.family !== targetConc.family) {
    throw new Error(
      `Incompatible concentration units for ${params.reagent}: ${stockConc.unit} (${stockConc.family}) vs ${targetConc.unit} (${targetConc.family})`
    );
  }
  if (targetConc.baseValue > stockConc.baseValue) {
    throw new Error(
      `Target concentration (${targetConc.raw}) exceeds stock concentration (${stockConc.raw}) for ${params.reagent}`
    );
  }

  const dilutionFactor = roundClean(stockConc.baseValue / targetConc.baseValue, 4);
  const stockVolumeUl = roundClean((targetConc.baseValue * finalVolumeUl) / stockConc.baseValue, 3);
  const diluentVolumeUl = roundClean(finalVolumeUl - stockVolumeUl, 3);

  const calculation = `C1*V1 = C2*V2 -> (${stockConc.raw}) * V1 = (${targetConc.raw}) * ${roundClean(finalVolumeUl, 2)} uL => V1 = ${stockVolumeUl} uL (${dilutionFactor}x dilution)`;
  const instruction = `Combine ${stockVolumeUl} uL of ${stockConc.raw} ${params.reagent} stock with ${diluentVolumeUl} uL diluent to reach ${roundClean(finalVolumeUl, 2)} uL at ${targetConc.raw}.`;

  return {
    reagent: params.reagent,
    stockConc,
    targetConc,
    finalVolumeUl: roundClean(finalVolumeUl, 3),
    stockVolumeUl,
    diluentVolumeUl,
    dilutionFactor,
    calculation,
    instruction,
  };
}

/** Deterministic protocol timeline, unit consistency, and dilution verification (zero LLM calls). */
export function runDeterministicConsistencyCheck(
  extraction: ProtocolExtraction,
  defaultFinalVolumeUl = 100
): ConsistencyCheckResult {
  let totalMinutes = 0;
  const parsedEntries: string[] = [];
  const flaggedInconsistencies: string[] = [];
  const computedDilutions: ConsistencyCheckResult['computed_dilutions'] = [];
  const seenVolumeUnits = new Set<ParsedVolume['unit']>();
  const seenTempUnits = new Set<string>();

  for (const step of extraction.steps) {
    const label = step.step_id || step.action.slice(0, 32);

    // 1. Timeline summation
    if (step.parameters.time) {
      const parsed = parseDurationMinutes(step.parameters.time);
      if (parsed) {
        totalMinutes += parsed.minutes;
        parsedEntries.push(
          `${label}: ${parsed.minutes} min${parsed.note ? ` [${parsed.note}]` : ''}`
        );
      } else {
        flaggedInconsistencies.push(
          `Step "${label}" has unparseable time parameter "${step.parameters.time}".`
        );
      }
    }

    // 2. Volume unit & sanity check
    let stepVolUl: number | null = null;
    if (step.parameters.volume) {
      const vol = parseVolumeUl(step.parameters.volume);
      if (vol) {
        stepVolUl = vol.ul;
        seenVolumeUnits.add(vol.unit);
        if (vol.ul <= 0) {
          flaggedInconsistencies.push(`Step "${label}" specifies non-positive volume "${step.parameters.volume}".`);
        }
      } else if (/\d/.test(step.parameters.volume)) {
        flaggedInconsistencies.push(
          `Step "${label}" volume "${step.parameters.volume}" is missing a standard unit (nL, uL, mL, L).`
        );
      }
    }

    // 3. Temperature unit consistency
    if (step.parameters.temperature) {
      const t = step.parameters.temperature;
      if (/°?\s*C\b/i.test(t)) seenTempUnits.add('C');
      if (/°?\s*F\b/i.test(t)) seenTempUnits.add('F');
      if (/\bK\b/.test(t)) seenTempUnits.add('K');
    }

    // 4. Deterministic dilution detection (stock -> target or fold X -> 1X)
    const concText = step.parameters.concentration;
    if (concText) {
      const pairMatch = CONC_PAIR_RE.exec(concText);
      const finalVol = stepVolUl ?? defaultFinalVolumeUl;
      const reagentName = step.action.slice(0, 60) || label;

      if (pairMatch) {
        try {
          const recipe = computeDilutionC1V1({
            reagent: reagentName,
            stock: pairMatch[1],
            target: pairMatch[2],
            finalVolume: finalVol,
          });
          computedDilutions.push({
            reagent: recipe.reagent,
            calculation: recipe.calculation,
            instruction: recipe.instruction,
          });
        } catch (err) {
          flaggedInconsistencies.push(
            `Step "${label}" dilution error: ${(err as Error).message}`
          );
        }
      } else {
        const single = parseConcentration(concText);
        if (single && single.family === 'fold' && single.baseValue > 1) {
          const recipe = computeDilutionC1V1({
            reagent: reagentName,
            stock: single,
            target: '1X',
            finalVolume: finalVol,
          });
          computedDilutions.push({
            reagent: recipe.reagent,
            calculation: recipe.calculation,
            instruction: recipe.instruction,
          });
        } else if (!single && /\d/.test(concText)) {
          flaggedInconsistencies.push(
            `Step "${label}" concentration "${concText}" is missing a recognized unit (M, mM, uM, nM, mg/mL, ug/mL, %, X).`
          );
        }
      }
    }
  }

  if (seenTempUnits.size > 1) {
    flaggedInconsistencies.push(
      `Mixed temperature scales detected across steps (${Array.from(seenTempUnits).join(', ')}); standardize on °C.`
    );
  }
  if (seenVolumeUnits.has('L') && seenVolumeUnits.has('nL')) {
    flaggedInconsistencies.push(
      'Extreme volume unit span (nL and L) detected in one protocol; verify unit transcriptions.'
    );
  }

  const roundedTotal = roundClean(totalMinutes, 2);
  const timelineExplanation =
    parsedEntries.length > 0
      ? `Deterministic sum of ${parsedEntries.length} timed step(s): ${parsedEntries.join('; ')}. Total = ${roundedTotal} min (${roundClean(roundedTotal / 60, 2)} h).`
      : 'No parseable step durations found in protocol steps.';

  return {
    timeline_minutes_estimate: roundedTotal,
    timeline_explanation: timelineExplanation,
    flagged_inconsistencies: flaggedInconsistencies,
    computed_dilutions: computedDilutions,
  };
}
