import assert from 'node:assert/strict';
import test from 'node:test';
import {
  computeDilutionC1V1,
  parseConcentration,
  parseDurationMinutes,
  parseVolumeUl,
  runDeterministicConsistencyCheck,
} from '../src/math/protocolMath.ts';
import { calculateReproScore } from '../src/scoring/reproScore.ts';
import type { ProtocolExtraction } from '../types/protocol.ts';

test('parseDurationMinutes handles seconds, minutes, hours, compound times, ranges, and overnight', () => {
  assert.equal(parseDurationMinutes('30 min')?.minutes, 30);
  assert.equal(parseDurationMinutes('1.5 hours')?.minutes, 90);
  assert.equal(parseDurationMinutes('2 h 30 min')?.minutes, 150);
  assert.equal(parseDurationMinutes('90 sec')?.minutes, 1.5);
  assert.equal(parseDurationMinutes('overnight')?.minutes, 960);
  assert.equal(parseDurationMinutes('1 day')?.minutes, 1440);
  assert.equal(parseDurationMinutes('30-60 min')?.minutes, 45);
  assert.equal(parseDurationMinutes('until clear'), null);
});

test('parseVolumeUl and parseConcentration normalize units accurately', () => {
  assert.equal(parseVolumeUl('500 nL')?.ul, 0.5);
  assert.equal(parseVolumeUl('250 µL')?.ul, 250);
  assert.equal(parseVolumeUl('1.5 mL')?.ul, 1500);
  assert.equal(parseVolumeUl('0.5 L')?.ul, 500000);

  const stock = parseConcentration('10 mM');
  assert.ok(stock);
  assert.equal(stock.family, 'molar');
  assert.equal(stock.baseValue, 10000);

  const target = parseConcentration('100 uM');
  assert.ok(target);
  assert.equal(target.baseValue, 100);
});

test('computeDilutionC1V1 computes exact C1V1=C2V2 stock and diluent volumes', () => {
  const recipe = computeDilutionC1V1({
    reagent: 'Doxorubicin',
    stock: '10 mM',
    target: '100 uM',
    finalVolume: '500 uL',
  });
  assert.equal(recipe.dilutionFactor, 100);
  assert.equal(recipe.stockVolumeUl, 5);
  assert.equal(recipe.diluentVolumeUl, 495);

  const bufferRecipe = computeDilutionC1V1({
    reagent: 'PBS',
    stock: '10X',
    target: '1X',
    finalVolume: '1 mL',
  });
  assert.equal(bufferRecipe.stockVolumeUl, 100);
  assert.equal(bufferRecipe.diluentVolumeUl, 900);

  // Impossible dilution (target > stock) and unit family mismatch must throw
  assert.throws(() =>
    computeDilutionC1V1({ reagent: 'Bad', stock: '10 uM', target: '1 mM', finalVolume: 100 })
  );
  assert.throws(() =>
    computeDilutionC1V1({ reagent: 'Mismatch', stock: '10 mM', target: '5 mg/mL', finalVolume: 100 })
  );
});

test('runDeterministicConsistencyCheck sums protocol durations, detects unit conflicts, and computes dilutions', () => {
  const extraction: ProtocolExtraction = {
    doc_title: 'Synthetic Assay',
    experiment_template: 'cell_culture',
    organisms_or_samples: ['HeLa'],
    objective: 'Test',
    materials: [],
    steps: [
      {
        step_id: 's1',
        phase: 'Prep',
        action: 'Dilute buffer',
        parameters: {
          time: '15 min',
          temperature: '37 °C',
          volume: '1 mL',
          concentration: '10X',
          speed: null,
          other: null,
        },
        notes: null,
        evidence: [{ quote: '10X buffer', location: null }],
      },
      {
        step_id: 's2',
        phase: 'Treatment',
        action: 'Add Doxorubicin',
        parameters: {
          time: '2 hours',
          temperature: '98 °F',
          volume: '500 uL',
          concentration: '10 mM stock to 100 uM',
          speed: null,
          other: null,
        },
        notes: null,
        evidence: [{ quote: 'Add Doxorubicin', location: null }],
      },
      {
        step_id: 's3',
        phase: 'Incubation',
        action: 'Incubate overnight',
        parameters: {
          time: 'overnight',
          temperature: '37 °C',
          volume: null,
          concentration: null,
          speed: null,
          other: null,
        },
        notes: null,
        evidence: [{ quote: 'overnight', location: null }],
      },
    ],
    controls_and_replicates: [],
    qc_checks: [
      { measurement: 'RIN', acceptance_criteria: '>= 8', when: 'pre', evidence: [{ quote: 'RIN', location: null }] },
      { measurement: 'Viability', acceptance_criteria: null, when: 'pre', evidence: [{ quote: 'Viab', location: null }] },
    ],
    analysis: {
      software: [
        { name: 'R', version: '4.4.1', evidence: [{ quote: 'R 4.4.1', location: null }] },
        { name: 'ImageJ', version: null, evidence: [{ quote: 'ImageJ', location: null }] },
      ],
      stats: [],
    },
    ambiguities: [],
    missing_fields: [],
    contradictions: [],
  };

  const res = runDeterministicConsistencyCheck(extraction);
  assert.equal(res.timeline_minutes_estimate, 15 + 120 + 960);
  assert.equal(res.computed_dilutions.length, 2);
  assert.ok(res.computed_dilutions[0].instruction.includes('100 uL'));
  assert.ok(res.computed_dilutions[1].instruction.includes('5 uL'));
  assert.ok(
    res.flagged_inconsistencies.some((msg) => msg.includes('Mixed temperature scales')),
    `Expected mixed temperature warning, got: ${JSON.stringify(res.flagged_inconsistencies)}`
  );

  // Fractional QC and analysis scoring (1 of 2 checks/software -> 75, not 100!)
  const score = calculateReproScore(extraction);
  assert.equal(score.subscores.qc, 75);
  assert.equal(score.subscores.analysis, 75);
});


test('parseVolumeUl, parseConcentration, and computeDilutionC1V1 reject negative values', () => {
  assert.equal(parseVolumeUl('-100 uL'), null);
  assert.equal(parseVolumeUl('-0.5 mL'), null);
  assert.equal(parseVolumeUl('-1e-3 L'), null);
  assert.equal(parseConcentration('-5 mM'), null);
  assert.equal(parseConcentration('-100 uM'), null);
  assert.equal(parseConcentration('-1e-3 M'), null);

  assert.throws(() =>
    computeDilutionC1V1({ reagent: 'NegStock', stock: '-5 mM', target: '1 mM', finalVolume: '100 uL' })
  );
  assert.throws(() =>
    computeDilutionC1V1({ reagent: 'NegTarget', stock: '10 mM', target: '-5 mM', finalVolume: '100 uL' })
  );
  assert.throws(() =>
    computeDilutionC1V1({ reagent: 'NegVol', stock: '10 mM', target: '1 mM', finalVolume: '-100 uL' })
  );
  assert.throws(() =>
    computeDilutionC1V1({ reagent: 'NegVolNum', stock: '10 mM', target: '1 mM', finalVolume: -50 })
  );
});

test('parseVolumeUl and parseConcentration handle scientific notation accurately', () => {
  const oneMm = parseConcentration('1e-3 M');
  assert.ok(oneMm);
  assert.equal(oneMm.family, 'molar');
  assert.equal(oneMm.value, 1e-3);
  assert.equal(oneMm.baseValue, 1000); // 1 mM = 1000 uM, never 3 M!

  // Unicode minus (U+2212) in negative concentrations/volumes and scientific exponents
  assert.equal(parseConcentration('\u22125 mM'), null);
  assert.equal(parseVolumeUl('\u2212100 uL'), null);
  const unicodeOneMm = parseConcentration('1e\u22123 M');
  assert.ok(unicodeOneMm);
  assert.equal(unicodeOneMm.baseValue, 1000);

  const sciUm = parseConcentration('2.5E+2 uM');
  assert.ok(sciUm);
  assert.equal(sciUm.baseValue, 250);

  const sciVol = parseVolumeUl('5e-6 L');
  assert.ok(sciVol);
  assert.equal(sciVol.ul, 5);

  const recipe = computeDilutionC1V1({
    reagent: 'ATP',
    stock: '1e-3 M',
    target: '1e+1 uM',
    finalVolume: '5e-4 L',
  });
  assert.equal(recipe.dilutionFactor, 100);
  assert.equal(recipe.stockVolumeUl, 5);
  assert.equal(recipe.diluentVolumeUl, 495);
});

test('parseVolumeUl and parseConcentration support Greek mu (U+03BC) alongside micro sign (U+00B5)', () => {
  // Greek small letter mu (U+03BC): μ
  const greekMassPerVol = parseConcentration('50 \u03bcg/\u03bcL');
  assert.ok(greekMassPerVol);
  assert.equal(greekMassPerVol.family, 'mass_per_vol');
  assert.equal(greekMassPerVol.baseValue, 50000); // 50 ug/uL = 50,000 ug/mL

  // Micro sign (U+00B5): µ
  const microMassPerVol = parseConcentration('50 \u00b5g/\u00b5L');
  assert.ok(microMassPerVol);
  assert.equal(microMassPerVol.baseValue, 50000);

  const greekNgPerUl = parseConcentration('25 ng/\u03bcL');
  assert.ok(greekNgPerUl);
  assert.equal(greekNgPerUl.baseValue, 25);

  const greekVol = parseVolumeUl('20 \u03bcL');
  assert.ok(greekVol);
  assert.equal(greekVol.ul, 20);

  const recipe = computeDilutionC1V1({
    reagent: 'Antibody',
    stock: '50 \u03bcg/\u03bcL',
    target: '50 ng/\u03bcL',
    finalVolume: '100 \u03bcL',
  });
  assert.equal(recipe.dilutionFactor, 1000);
  assert.equal(recipe.stockVolumeUl, 0.1);
  assert.equal(recipe.diluentVolumeUl, 99.9);
});
