# ProtoSense

ProtoSense is an offline-first reproducibility copilot for biomedical methods. Upload a PDF or paste methods text and the app extracts a structured protocol, scores reproducibility (0–100), highlights missing parameters, runs deterministic timeline and dilution math, and generates practical outputs like runbooks, methods patches, and SVG diagrams.

## What it does
- Extracts structured protocol data (materials, steps, controls, QC, analysis).
- Scores reproducibility with deterministic dimension-level subscores (`src/scoring/reproScore.ts`).
- Runs deterministic timeline summation, unit checks, and `C1*V1 = C2*V2` dilution math (`src/math/protocolMath.ts`) with zero LLM calls required.
- Flags missing fields and ambiguities with fix suggestions.
- Generates a runbook checklist, diff-style methods patch, and local SVG runbook diagrams.
- Benchmarks against reporting standards and shows coverage.
- Supports optional local LLM enrichment via loopback Ollama or a local OSI BYOK proxy.

## Tech stack
- React 19 + Vite
- TypeScript
- Tailwind CSS (bundled locally via PostCSS; zero external CDNs)
- Recharts
- lucide-react

## Run locally
Prerequisites: Node.js 20+

1. Install dependencies:
   `npm install`
2. Start the dev server:
   `npm run dev`
3. Run tests and production build:
   `npm test && npm run build`

The app runs at `http://localhost:3000`.

## Security & LLM configuration
- **Zero bundled API keys**: ProtoSense never embeds cloud API keys in the frontend bundle or `.env.local`.
- **Offline-first by default**: Default mode is `offline_only`, performing all scoring, unit checks, and dilution calculations deterministically in-browser with no network calls.
- **Optional local Ollama (`osi_ollama`)**: Strictly confined to loopback hosts (`127.0.0.1`, `localhost`, or `[::1]`, default `http://127.0.0.1:11434/api/chat`) with HTTP redirects disabled (`redirect: 'error'`).
- **Optional OSI BYOK proxy (`osi_byok_proxy`)**: Routes requests through a local backend proxy (`http://127.0.0.1:47871/v1/chat/completions`) so provider credentials stay exclusively on the server side and never enter the browser bundle.

## Project layout
- `App.tsx`: main app orchestration and layout.
- `services/llmProxy.ts`: strict loopback Ollama / OSI BYOK proxy client.
- `services/geminiService.ts`: deterministic local pipeline with optional OSI proxy hooks.
- `src/math/protocolMath.ts`: deterministic duration, volume, concentration, and `C1*V1 = C2*V2` dilution calculator.
- `src/scoring/reproScore.ts`: reproducibility scoring rubric.
- `components/`: UI modules.
- `types.ts`, `types/protocol.ts`: shared types.
