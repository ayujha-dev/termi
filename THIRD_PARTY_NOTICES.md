# Third-Party Notices

## Shx (`shx-cli` 0.3.1) — MIT License

`termi` adapts Shx's prompt templates, context-gathering approach, suggestion JSON contract, parsing/fallback rules, risk guardrail predicates, and secret-detection rules natively in Rust (`src-tauri/src/ai/{prompts,guardrail,command,redact}.rs`). No Python runtime, CLI binary, shell alias, or dotfile integration is shipped.

```text
MIT License

Copyright (c) 2026 Yuvraj

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## `terminal-helper-bot` — Clean-Room Concept Credit

Visual motion concepts and look-dev math for the Dual-State Orb (`src/components/orb/Orb.tsx`, `OrbShaderCanvas.tsx`, `orbShader.ts`, `orbPhysics.ts`, and orb styling in `src/styles/index.css`) are inspired by high-level interaction concepts and rendering techniques from `unmesh9073-ops/terminal-helper-bot` (no LICENSE file in upstream repository): layered volumetric bands, warm amber heat ramp, Display-P3 AgX tonemapping, soft bloom and red-amber optical halation, RK4 spring choreography (idle breath, thinking velocity surge, emerald success rim pulse, attentive damped tilt, shockwave ring, pointerdown squash, cursor-proximity tilt), and reduced-motion compliance.

`termi` ships an original clean-room implementation: all GLSL ES 3.00 shaders, TypeScript spring physics, and rendering code were written from scratch for the web/Tauri runtime and reproduce only the visual math and choreography. No Swift, Metal, Python, shader, or visual asset source code from `terminal-helper-bot` is copied, linked, or redistributed. The dormant blue Git/GitHub color ramp and status-ring states are an original `termi` design.

## Monochrome Brand Marks

`src/components/icons.tsx` includes single-color (`currentColor`) vector paths for `BrandGitHub`, `BrandGitLab`, and `BrandBitbucket`, rendered strictly to identify remote Git hosts inside `OrbDormantPanel`. All trademarks remain the property of their respective owners.
