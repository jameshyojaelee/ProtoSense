/**
 * Protocol analysis & reproducibility service.
 *
 * - Zero client-bundled API keys and zero `@google/genai` CDN/SDK lock-in.
 * - All dilution math and protocol timing run deterministically via `src/math/protocolMath.ts`.
 * - Optional LLM enrichment routes strictly through OSI loopback Ollama / BYOK proxy
 *   (`services/llmProxy.ts`), with full offline deterministic fallback by default.
 */

import type {
  AnalysisResult,
  Checklist,
  ChecklistComparisonResult,
  ConsistencyCheckResult,
  DeepAnalysisResult,
  ExperimentTemplate,
  FileInput,
  Issue,
  MaterialValidation,
  SimulationLog,
  StatisticalAnalysisResult,
} from '../types';
import type {
  ProtocolExtraction,
  ReproScore,
  ReproducibilityCritique,
} from '../types/protocol';
import { runDeterministicConsistencyCheck } from '../src/math/protocolMath';
import { calculateReproScore } from '../src/scoring/reproScore';
import { requestLlmCompletion, type ChatTurn } from './llmProxy';

let chatHistory: ChatTurn[] = [];
let activeExtraction: ProtocolExtraction | null = null;

function mapTemplateToSlug(
  template: string
): ProtocolExtraction['experiment_template'] {
  const lower = template.toLowerCase();
  if (lower.includes('cell')) return 'cell_culture';
  if (lower.includes('seq')) return 'sequencing';
  if (lower.includes('micro')) return 'microscopy';
  if (lower.includes('crispr')) return 'crispr';
  return 'general';
}

function deterministicExtractProtocol(
  rawText: string,
  template: string
): ProtocolExtraction {
  const lines = rawText
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  const titleLine = lines.find((l) => l.startsWith('#'));
  const docTitle = titleLine ? titleLine.replace(/^#+\s*/, '') : null;

  let currentPhase: string | null = null;
  const steps: ProtocolExtraction['steps'] = [];
  const materials: ProtocolExtraction['materials'] = [];
  const controls: ProtocolExtraction['controls_and_replicates'] = [];
  const qcChecks: ProtocolExtraction['qc_checks'] = [];
  const ambiguities: ProtocolExtraction['ambiguities'] = [];
  const missingFields: ProtocolExtraction['missing_fields'] = [];
  const software: ProtocolExtraction['analysis']['software'] = [];
  const stats: ProtocolExtraction['analysis']['stats'] = [];

  const seenMaterials = new Set<string>();
  const addMaterial = (
    name: string,
    category: ProtocolExtraction['materials'][number]['category'],
    quote: string
  ) => {
    const key = name.toLowerCase();
    if (seenMaterials.has(key)) return;
    seenMaterials.add(key);
    const catalogMatch = /\b(?:cat(?:alog)?\.?\s*#?\s*|RRID:)\s*([A-Za-z0-9_-]+)/i.exec(quote);
    materials.push({
      name,
      category,
      vendor: null,
      identifier: catalogMatch ? catalogMatch[1] : null,
      notes: null,
      evidence: [{ quote, location: currentPhase }],
    });
  };

  let stepCounter = 1;
  for (const line of lines) {
    if (line.startsWith('##')) {
      currentPhase = line.replace(/^#+\s*/, '');
      continue;
    }
    if (line.startsWith('#')) {
      continue;
    }

    const sentences = line
      .split(/(?<=[.!?])\s+/)
      .map((s) => s.trim())
      .filter((s) => s.length > 5);

    for (const sentence of sentences) {
      const timeMatch =
        /\b(\d+(?:\.\d+)?(?:\s*(?:-|to)\s*\d+(?:\.\d+)?)?\s*(?:seconds?|secs?|minutes?|mins?|min|hours?|hrs?|hr|days?)|overnight)\b/i.exec(
          sentence
        );
      const tempMatch = /\b(-?\d+(?:\.\d+)?\s*°?\s*[CFK]|room temperature|RT|on ice)\b/i.exec(
        sentence
      );
      const volMatch = /\b(\d+(?:\.\d+)?\s*(?:nL|uL|µL|mL|L))\b/i.exec(sentence);
      const concMatch =
        /\b(\d+(?:\.\d+)?\s*(?:pg\/mL|ng\/mL|ug\/mL|µg\/mL|mg\/mL|pM|nM|uM|µM|mM|M|%|X)(?:\s*(?:stock\s*)?(?:->|to)\s*\d+(?:\.\d+)?\s*(?:pg\/mL|ng\/mL|ug\/mL|µg\/mL|mg\/mL|pM|nM|uM|µM|mM|M|%|X))?)/i.exec(
          sentence
        );
      const speedMatch = /\b(\d+(?:,\d+)?\s*(?:rpm|x\s*g|rcf|g))\b/i.exec(sentence);

      steps.push({
        step_id: `step_${stepCounter++}`,
        phase: currentPhase,
        action: sentence,
        parameters: {
          time: timeMatch ? timeMatch[1] : null,
          temperature: tempMatch ? tempMatch[1] : null,
          volume: volMatch ? volMatch[1] : null,
          concentration: concMatch ? concMatch[1] : null,
          speed: speedMatch ? speedMatch[1] : null,
          other: null,
        },
        notes: null,
        evidence: [{ quote: sentence, location: currentPhase }],
      });

      const reagentKeywords = [
        'DMEM',
        'FBS',
        'PBS',
        'Lipofectamine 2000',
        'Doxorubicin',
        'trypsin',
        'antibiotics',
        'ethanol',
        'Triton X-100',
      ];
      for (const kw of reagentKeywords) {
        if (sentence.toLowerCase().includes(kw.toLowerCase())) {
          addMaterial(kw, 'reagent', sentence);
        }
      }

      if (/\b(control|replicate|triplicate|duplicate|n\s*=|vehicle|blank|ntc)\b/i.test(sentence)) {
        controls.push({
          type: /replicate|triplicate|duplicate|n\s*=/i.test(sentence) ? 'replicate' : 'control',
          description: sentence,
          evidence: [{ quote: sentence, location: currentPhase }],
        });
      }

      if (/\b(qc|quality|rin|viability|purity|a260|standard curve|check)\b/i.test(sentence)) {
        const hasThreshold = /(?:>=|<=|>|<|above|below|at least)\s*\d+/i.test(sentence);
        qcChecks.push({
          measurement: sentence,
          acceptance_criteria: hasThreshold ? sentence : null,
          when: currentPhase,
          evidence: [{ quote: sentence, location: currentPhase }],
        });
      }

      if (/\b(manufacturer'?s instructions|overnight|briefly|appropriately|as needed|confluence)\b/i.test(sentence)) {
        ambiguities.push({
          text: sentence,
          reason: 'Contains underspecified condition (e.g., "manufacturer\'s instructions", "confluence", or imprecise timing/concentration).',
          evidence: [{ quote: sentence, location: currentPhase }],
        });
      }

      if (/\b(t-test|anova|mann-whitney|wilcoxon|wilcox|regression|p\s*<)\b/i.test(sentence)) {
        stats.push({
          test: sentence,
          details: null,
          evidence: [{ quote: sentence, location: currentPhase }],
        });
      }
    }
  }

  if (materials.some((m) => !m.vendor && !m.identifier)) {
    missingFields.push({
      field: 'Reagent vendor & catalog/RRID identifiers',
      severity: 'blocker',
      why_it_matters: 'Unidentified reagents cannot be reproduced across labs due to formulation and lot differences.',
    });
  }
  if (controls.length === 0) {
    missingFields.push({
      field: 'Controls and biological replicates (n)',
      severity: 'blocker',
      why_it_matters: 'Without explicit negative/positive controls and independent biological unit counts, effect validity cannot be established.',
    });
  }
  if (steps.some((s) => !s.parameters.volume && !s.parameters.concentration)) {
    missingFields.push({
      field: 'Explicit working volumes and concentrations',
      severity: 'major',
      why_it_matters: 'Missing reagent concentrations or volumes prevent deterministic bench replication.',
    });
  }

  return {
    doc_title: docTitle,
    experiment_template: mapTemplateToSlug(template),
    organisms_or_samples: /\bHeLa\b/i.test(rawText) ? ['HeLa cells'] : [],
    objective: docTitle,
    materials,
    steps,
    controls_and_replicates: controls,
    qc_checks: qcChecks,
    analysis: { software, stats },
    ambiguities,
    missing_fields: missingFields,
    contradictions: [],
  };
}

function tryParseJson<T>(raw: string | null): T | null {
  if (!raw) return null;
  try {
    const cleaned = raw.replace(/```json\s*/gi, '').replace(/```\s*/g, '').trim();
    return JSON.parse(cleaned) as T;
  } catch {
    return null;
  }
}

export const extractProtocol = async ({
  pdfFile,
  pastedText,
  template,
}: {
  model?: string;
  pdfFile: File | null;
  pdfBase64?: string;
  pastedText: string;
  template: string;
}): Promise<ProtocolExtraction> => {
  const sourceText = pastedText?.trim() || (pdfFile ? `Uploaded PDF: ${pdfFile.name}` : '');
  if (!sourceText) {
    throw new Error('No input provided. Please upload a file or paste protocol text.');
  }

  const llmRaw = await requestLlmCompletion(
    [
      {
        role: 'system',
        content:
          'Extract a structured ProtocolExtraction JSON object using only explicit statements from the protocol. Never invent numbers.',
      },
      {
        role: 'user',
        content: `Template: ${template}\n\nProtocol:\n${sourceText}`,
      },
    ],
    { jsonMode: true }
  ).catch(() => null);

  const parsed = tryParseJson<ProtocolExtraction>(llmRaw);
  if (parsed && Array.isArray(parsed.steps) && Array.isArray(parsed.materials)) {
    return parsed;
  }
  return deterministicExtractProtocol(sourceText, template);
};

export const analyzeProtocol = async (
  input: FileInput,
  template: ExperimentTemplate
): Promise<AnalysisResult> => {
  const extraction = await extractProtocol({
    pdfFile: null,
    pdfBase64: input.type === 'pdf' ? input.content : undefined,
    pastedText: input.type === 'text' ? input.content : '',
    template,
  });
  const score = calculateReproScore(extraction);
  const critique = await critiqueReproducibility({ template, extractionJson: extraction, reproScore: score });
  const runbookGen = await generateRunbook({ template, extractionJson: extraction });
  const patchGen = await generateMethodsPatch({ extractionJson: extraction, critique });
  const consistency = await runConsistencyChecks({ extractionJson: extraction });

  const issues: Issue[] = extraction.missing_fields.map((f) => ({
    severity: (f.severity.charAt(0).toUpperCase() + f.severity.slice(1)) as Issue['severity'],
    description: f.why_it_matters,
    missing_field: f.field,
    evidence_quote: null,
    fix_suggestion: `Specify ${f.field}.`,
  }));

  return {
    overall_score: score.total,
    sub_scores: Object.entries(score.subscores).map(([category, val]) => ({
      category,
      score: val,
      comment: '',
    })),
    issues,
    runbook: extraction.steps.map((s, idx) => ({
      step_number: idx + 1,
      instruction: s.action,
      duration_estimate: s.parameters.time,
      critical_hazards: [],
      reagents_needed: [],
    })),
    methods_patch_summary: `Deterministic audit scored ${score.total}/100 with ${issues.length} missing fields.`,
    critique,
    runbook_markdown: runbookGen.runbook_markdown,
    patch_markdown: patchGen.patch_markdown,
    consistency_check: consistency,
  };
};

export const critiqueReproducibility = async ({
  template,
  extractionJson,
  reproScore,
}: {
  template: string;
  extractionJson: ProtocolExtraction;
  reproScore: ReproScore;
}): Promise<ReproducibilityCritique> => {
  const llmRaw = await requestLlmCompletion(
    [
      {
        role: 'system',
        content: 'Return ReproducibilityCritique JSON (prioritized_questions, suggested_fixes). Do not invent protocol values.',
      },
      {
        role: 'user',
        content: JSON.stringify({ template, reproScore, extractionJson }),
      },
    ],
    { jsonMode: true }
  ).catch(() => null);

  const parsed = tryParseJson<ReproducibilityCritique>(llmRaw);
  if (parsed && Array.isArray(parsed.prioritized_questions)) {
    return parsed;
  }

  return {
    prioritized_questions: extractionJson.missing_fields.map((f) => ({
      severity: f.severity,
      question: `What are the exact specifications for "${f.field}"?`,
      rationale: f.why_it_matters,
    })),
    suggested_fixes: extractionJson.ambiguities.map((a) => ({
      severity: 'major',
      fix_text: `Replace ambiguous phrase in "${a.text.slice(0, 80)}" with explicit numeric parameters.`,
      rationale: a.reason,
    })),
  };
};

export const generateRunbook = async ({
  template,
  extractionJson,
}: {
  template: string;
  extractionJson: ProtocolExtraction;
}): Promise<{ runbook_markdown: string }> => {
  const materialsMd = extractionJson.materials.length
    ? extractionJson.materials
        .map(
          (m) =>
            `- **${m.name}** (${m.category}) — Vendor: ${m.vendor ?? '**TBD (missing in source)**'}, ID: ${m.identifier ?? '**TBD (missing in source)**'}`
        )
        .join('\n')
    : '- **TBD (missing in source)**';

  const stepsMd = extractionJson.steps
    .map((s, idx) => {
      const p = Object.entries(s.parameters)
        .filter(([, v]) => v !== null)
        .map(([k, v]) => `${k}: ${v}`)
        .join('; ');
      return `- [ ] **Step ${idx + 1}**${s.phase ? ` (${s.phase})` : ''}: ${s.action}${p ? ` _[${p}]_` : ''}`;
    })
    .join('\n');

  const qcMd = extractionJson.qc_checks.length
    ? extractionJson.qc_checks
        .map(
          (q) =>
            `- ${q.measurement} — Criteria: ${q.acceptance_criteria ?? '**TBD (missing in source)**'}`
        )
        .join('\n')
    : '- **TBD (missing in source)**';

  const runbook_markdown = [
    `# Overview`,
    `Template: **${template}**${extractionJson.doc_title ? ` — ${extractionJson.doc_title}` : ''}`,
    ``,
    `## Materials`,
    materialsMd,
    ``,
    `## Step-by-step Procedure`,
    stepsMd || '- [ ] **TBD (missing in source)**',
    ``,
    `## QC Checkpoints`,
    qcMd,
    ``,
    `## Analysis Notes`,
    extractionJson.analysis.stats.length
      ? extractionJson.analysis.stats.map((s) => `- ${s.test}`).join('\n')
      : '- Statistical plan: **TBD (missing in source)**',
  ].join('\n');

  return { runbook_markdown };
};

export const generateMethodsPatch = async ({
  extractionJson,
  critique,
}: {
  extractionJson: ProtocolExtraction;
  critique: ReproducibilityCritique;
}): Promise<{ patch_markdown: string }> => {
  const additions = [
    ...extractionJson.missing_fields.map((f) => `+ Add: Specify ${f.field} (${f.why_it_matters})`),
    ...critique.suggested_fixes.map((fix) => `~ Revise: ${fix.fix_text}`),
  ];
  return {
    patch_markdown: additions.length
      ? `# Suggested Methods Patch\n\n${additions.join('\n')}`
      : '# Suggested Methods Patch\n\nNo missing fields detected.',
  };
};

/** Pure deterministic consistency check (C1V1 dilutions + timeline summation + unit checks). */
export const runConsistencyChecks = async ({
  extractionJson,
}: {
  extractionJson: ProtocolExtraction;
}): Promise<ConsistencyCheckResult> => {
  return runDeterministicConsistencyCheck(extractionJson);
};

export const runVirtualSimulation = async ({
  extractionJson,
}: {
  extractionJson: ProtocolExtraction;
}): Promise<SimulationLog[]> => {
  return extractionJson.steps.map((step, idx) => {
    const missingParams = [
      !step.parameters.volume && !step.parameters.concentration ? 'volume/concentration' : null,
      !step.parameters.time ? 'duration' : null,
    ].filter(Boolean);
    const status: SimulationLog['status'] =
      missingParams.length >= 2 ? 'Warning' : 'Success';
    return {
      stepId: idx + 1,
      action: step.action,
      status,
      simulation_note:
        missingParams.length > 0
          ? `Deterministic preflight: missing ${missingParams.join(' and ')}.`
          : 'All key step parameters explicitly populated.',
      state_change: step.phase ? `Completed phase step (${step.phase})` : 'Step executed',
    };
  });
};

export const validateMaterials = async ({
  extractionJson,
}: {
  extractionJson: ProtocolExtraction;
}): Promise<MaterialValidation[]> => {
  return extractionJson.materials.map((m) => ({
    material_name: m.name,
    catalog_number: m.identifier,
    status: m.vendor && m.identifier ? 'Verified' : 'Ambiguous',
    search_finding:
      m.vendor && m.identifier
        ? `Offline check: vendor (${m.vendor}) and identifier (${m.identifier}) are present.`
        : 'Offline check: missing vendor or catalog/RRID identifier (network lookup disabled in strict offline mode).',
  }));
};

export const runStatisticalAnalysis = async ({
  extractionJson,
}: {
  extractionJson: ProtocolExtraction;
}): Promise<StatisticalAnalysisResult> => {
  const hasReplicates = extractionJson.controls_and_replicates.length > 0;
  const hasStats = extractionJson.analysis.stats.length > 0;
  return {
    summary:
      hasReplicates && hasStats
        ? 'Protocol documents controls/replicates and named statistical tests.'
        : 'Protocol is missing explicit biological replicate counts or named statistical methods.',
    findings: [
      {
        aspect: 'Replicates',
        status: hasReplicates ? 'Robust' : 'Critical',
        observation: hasReplicates
          ? `${extractionJson.controls_and_replicates.length} control/replicate statement(s) detected.`
          : 'No biological or technical replicate statements detected.',
        recommendation: 'State independent experimental unit (n) and technical replicates explicitly.',
      },
      {
        aspect: 'Statistical Test',
        status: hasStats ? 'Robust' : 'Warning',
        observation: hasStats
          ? `${extractionJson.analysis.stats.length} statistical test reference(s) detected.`
          : 'No statistical test named.',
        recommendation: 'Specify exact test, multiple-testing correction, and prespecified primary endpoint.',
      },
    ],
  };
};

export const runDeepAnalysis = async ({
  extractionJson,
}: {
  extractionJson: ProtocolExtraction;
}): Promise<DeepAnalysisResult> => {
  const [simulation_logs, material_validations, statistical_analysis] = await Promise.all([
    runVirtualSimulation({ extractionJson }),
    validateMaterials({ extractionJson }),
    runStatisticalAnalysis({ extractionJson }),
  ]);
  return { simulation_logs, material_validations, statistical_analysis };
};

export const generateRunbookInfographic = async ({
  runbookMarkdown,
  scorecard,
}: {
  runbookMarkdown: string;
  scorecard: ReproScore;
  topIssues: Issue[];
  quality: 'fast' | 'pro';
  aspectRatio?: '16:9' | '9:16' | '1:1' | '4:3' | '3:4';
  imageSize?: '1K' | '2K' | '4K';
}): Promise<string> => {
  const stepLines = runbookMarkdown
    .split('\n')
    .filter((l) => l.trim().startsWith('- [ ]'))
    .slice(0, 6)
    .map((l) => l.replace(/^- \[ \]\s*/, '').replace(/\*\*/g, '').slice(0, 64));

  const boxes = stepLines
    .map(
      (line, i) =>
        `<rect x="40" y="${110 + i * 70}" width="880" height="52" rx="8" fill="#f8fafc" stroke="#0072B2" stroke-width="1.5"/>` +
        `<text x="60" y="${142 + i * 70}" font-family="Arimo, Arial, sans-serif" font-size="14" fill="#1e293b">${line.replace(/[<>&]/g, '')}</text>`
    )
    .join('');

  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="960" height="560" viewBox="0 0 960 560">
    <rect width="960" height="560" fill="#ffffff"/>
    <text x="40" y="54" font-family="Arimo, Arial, sans-serif" font-size="24" font-weight="bold" fill="#0f172a">ProtoSense Offline Runbook Summary</text>
    <text x="40" y="82" font-family="Arimo, Arial, sans-serif" font-size="15" fill="#475569">Reproducibility Score: ${scorecard.total}/100 (Export to FigSmith for publication layout)</text>
    ${boxes}
  </svg>`;

  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
};

export const editRunbookInfographic = async ({
  imageBase64,
}: {
  imageBase64: string;
  prompt: string;
  quality: 'fast' | 'pro';
  aspectRatio?: '16:9' | '9:16' | '1:1' | '4:3' | '3:4';
}): Promise<string> => {
  return imageBase64;
};

export const cleanupSketchToDiagram = async ({
  imageBase64,
  mimeType,
}: {
  imageBase64: string;
  mimeType: string;
  userIntent?: string;
}): Promise<{ cleanedDiagramPng: string; questions: string[] }> => {
  return {
    cleanedDiagramPng: `data:${mimeType};base64,${imageBase64}`,
    questions: [
      'Offline mode active: hand off vector diagram editing to FigSmith or configure local OSI Ollama/BYOK proxy.',
    ],
  };
};

export const initializeChat = async (input: FileInput): Promise<void> => {
  chatHistory = [
    {
      role: 'system',
      content:
        'You are ProtoSense, a local scientific protocol reproducibility assistant. Cite only explicit protocol details.',
    },
    {
      role: 'user',
      content:
        input.type === 'text'
          ? `Protocol text:\n${input.content}`
          : `Uploaded PDF protocol: ${input.name ?? 'document.pdf'}`,
    },
  ];
};

export const updateChatWithExtraction = async (extraction: ProtocolExtraction): Promise<void> => {
  activeExtraction = extraction;
  chatHistory.push({
    role: 'user',
    content: `Structured extraction: ${JSON.stringify(extraction)}`,
  });
};

export const sendMessageToChat = async (message: string): Promise<string> => {
  chatHistory.push({ role: 'user', content: message });
  const reply = await requestLlmCompletion(chatHistory).catch(() => null);
  if (reply) {
    chatHistory.push({ role: 'assistant', content: reply });
    return reply;
  }

  // Deterministic offline response grounded in activeExtraction
  const ext = activeExtraction;
  if (!ext) {
    return 'Offline mode active: analyze a protocol first, or enable the local OSI Ollama / BYOK proxy (127.0.0.1) for interactive chat.';
  }
  const lower = message.toLowerCase();
  if (lower.includes('control') || lower.includes('missing')) {
    const missing = ext.missing_fields.map((f) => `${f.field} (${f.severity})`).join('; ');
    return missing
      ? `Offline audit flagged missing items: ${missing}.`
      : 'No missing fields were flagged in the current extraction.';
  }
  if (lower.includes('time') || lower.includes('duration') || lower.includes('timeline')) {
    const check = runDeterministicConsistencyCheck(ext);
    return check.timeline_explanation;
  }
  return `Offline summary: ${ext.steps.length} step(s), ${ext.materials.length} material(s), ${ext.controls_and_replicates.length} control/replicate note(s), ${ext.missing_fields.length} missing field(s). Enable loopback Ollama (127.0.0.1:11434) for free-form Q&A.`;
};

const OFFLINE_CHECKLISTS: Record<string, Checklist> = {
  miqe: {
    checklistName: 'MIQE (Minimum Information for Publication of Quantitative Real-Time PCR Experiments)',
    items: [
      { id: 'MIQE-1', requirement: 'Experimental design & biological unit n', whyItMatters: 'Defines independent replicates.', severity: 'Essential' },
      { id: 'MIQE-2', requirement: 'Primer/probe sequences or validated assay IDs', whyItMatters: 'Required to verify amplicon specificity.', severity: 'Essential' },
      { id: 'MIQE-3', requirement: 'Calibration curve slope, PCR efficiency (90-110%), and R²', whyItMatters: 'Quantifies assay linearity.', severity: 'Essential' },
      { id: 'MIQE-4', requirement: 'NTC and no-RT negative controls reported', whyItMatters: 'Detects gDNA or reagent contamination.', severity: 'Essential' },
      { id: 'MIQE-5', requirement: 'Melt curve or gel specificity verification', whyItMatters: 'Confirms single amplicon.', severity: 'Recommended' },
    ],
    citations: [{ uri: 'https://doi.org/10.1373/clinchem.2008.112797', title: 'Bustin et al., Clinical Chemistry (2009) - The MIQE Guidelines' }],
  },
  arrive: {
    checklistName: 'ARRIVE 2.0 (Animal Research: Reporting of In Vivo Experiments)',
    items: [
      { id: 'ARRIVE-1', requirement: 'Study design & experimental unit definition', whyItMatters: 'Prevents pseudoreplication.', severity: 'Essential' },
      { id: 'ARRIVE-2', requirement: 'Exact sample size (n) and power justification', whyItMatters: 'Supports statistical validity.', severity: 'Essential' },
      { id: 'ARRIVE-3', requirement: 'Inclusion and exclusion criteria prespecified', whyItMatters: 'Prevents selective reporting.', severity: 'Essential' },
      { id: 'ARRIVE-4', requirement: 'Randomization and blinding procedures', whyItMatters: 'Mitigates allocation and assessment bias.', severity: 'Essential' },
      { id: 'ARRIVE-5', requirement: 'Statistical methods and software versions', whyItMatters: 'Ensures analytical reproducibility.', severity: 'Essential' },
    ],
    citations: [{ uri: 'https://doi.org/10.1371/journal.pbio.3000410', title: 'Percie du Sert et al., PLOS Biology (2020) - ARRIVE Guidelines 2.0' }],
  },
};

export const fetchReportingChecklist = async ({
  guidelineType,
}: {
  guidelineType: string;
}): Promise<Checklist> => {
  const lower = guidelineType.toLowerCase();
  if (lower.includes('miqe') || lower.includes('qpcr')) return OFFLINE_CHECKLISTS.miqe;
  if (lower.includes('arrive') || lower.includes('animal')) return OFFLINE_CHECKLISTS.arrive;
  return {
    checklistName: `${guidelineType} (MDAR Core Reproducibility Checklist)`,
    items: [
      { id: 'MDAR-1', requirement: 'Unique reagent/material identifiers (vendor + catalog/RRID)', whyItMatters: 'Enables unambiguous sourcing.', severity: 'Essential' },
      { id: 'MDAR-2', requirement: 'Explicit controls and biological replicate counts (n)', whyItMatters: 'Establishes experimental validity.', severity: 'Essential' },
      { id: 'MDAR-3', requirement: 'Complete step parameters (time, temperature, volume, concentration)', whyItMatters: 'Enables bench replication.', severity: 'Essential' },
      { id: 'MDAR-4', requirement: 'Quantitative QC acceptance criteria', whyItMatters: 'Defines pass/fail quality gates.', severity: 'Essential' },
      { id: 'MDAR-5', requirement: 'Named statistical tests and software versions', whyItMatters: 'Ensures computational reproducibility.', severity: 'Recommended' },
    ],
    citations: [{ uri: 'https://doi.org/10.1073/pnas.2102483118', title: 'Macleod et al., PNAS (2021) - MDAR Framework' }],
  };
};

export const compareProtocolToChecklist = async ({
  checklistJson,
  extractionJson,
}: {
  checklistJson: Checklist;
  extractionJson: ProtocolExtraction;
}): Promise<ChecklistComparisonResult> => {
  const items = checklistJson.items.map((item) => {
    const req = item.requirement.toLowerCase();
    if (req.includes('reagent') || req.includes('identifier') || req.includes('primer')) {
      const identified = extractionJson.materials.filter((m) => m.vendor || m.identifier).length;
      const status =
        extractionJson.materials.length > 0 && identified === extractionJson.materials.length
          ? 'Covered'
          : identified > 0
            ? 'Partial'
            : 'Missing';
      return {
        itemId: item.id,
        requirement: item.requirement,
        status: status as 'Covered' | 'Partial' | 'Missing',
        evidence: `${identified}/${extractionJson.materials.length} materials carry vendor or catalog ID.`,
        fixSuggestion: status === 'Covered' ? null : 'Add vendor and catalog/RRID for every reagent.',
      };
    }
    if (req.includes('control') || req.includes('replicate') || req.includes('sample size') || req.includes('unit')) {
      const covered = extractionJson.controls_and_replicates.length > 0;
      return {
        itemId: item.id,
        requirement: item.requirement,
        status: (covered ? 'Covered' : 'Missing') as 'Covered' | 'Partial' | 'Missing',
        evidence: covered ? extractionJson.controls_and_replicates[0].description : null,
        fixSuggestion: covered ? null : 'Specify negative/positive controls and independent biological unit n.',
      };
    }
    if (req.includes('qc') || req.includes('efficiency') || req.includes('melt')) {
      const withCriteria = extractionJson.qc_checks.filter((q) => q.acceptance_criteria !== null).length;
      const status =
        withCriteria > 0 ? 'Covered' : extractionJson.qc_checks.length > 0 ? 'Partial' : 'Missing';
      return {
        itemId: item.id,
        requirement: item.requirement,
        status: status as 'Covered' | 'Partial' | 'Missing',
        evidence: extractionJson.qc_checks[0]?.measurement ?? null,
        fixSuggestion: status === 'Covered' ? null : 'Add numeric QC acceptance thresholds.',
      };
    }
    if (req.includes('stat') || req.includes('software')) {
      const covered =
        extractionJson.analysis.stats.length > 0 || extractionJson.analysis.software.length > 0;
      return {
        itemId: item.id,
        requirement: item.requirement,
        status: (covered ? 'Covered' : 'Missing') as 'Covered' | 'Partial' | 'Missing',
        evidence: extractionJson.analysis.stats[0]?.test ?? extractionJson.analysis.software[0]?.name ?? null,
        fixSuggestion: covered ? null : 'Document statistical tests and exact software versions.',
      };
    }
    const detailedSteps = extractionJson.steps.filter(
      (s) => Object.values(s.parameters).filter((v) => v !== null).length >= 2
    ).length;
    const status =
      extractionJson.steps.length > 0 && detailedSteps === extractionJson.steps.length
        ? 'Covered'
        : detailedSteps > 0
          ? 'Partial'
          : 'Missing';
    return {
      itemId: item.id,
      requirement: item.requirement,
      status: status as 'Covered' | 'Partial' | 'Missing',
      evidence: `${detailedSteps}/${extractionJson.steps.length} steps have >=2 explicit parameters.`,
      fixSuggestion: status === 'Covered' ? null : 'Populate explicit time, temperature, volume, and concentration.',
    };
  });

  return { checklistName: checklistJson.checklistName, items };
};
