---
name: toolcraft
description: >-
  Scaffold, develop, and verify standalone custom interactive design tools
  using @pixel-point/toolcraft (TanStack Router, React, TypeScript, Tailwind CSS,
  Base UI) with defineToolcraft, composeToolcraftApp, and the @/toolcraft/ui
  barrel. Use only when building or modifying a Toolcraft repository.
---

# Toolcraft Workflow (`pixel-point/toolcraft` — Custom Design Apps)

Toolcraft is an open-source CLI starter kit, UI library, and AI harness (TanStack Router, React, TypeScript, Tailwind CSS, Base UI) for building **standalone custom design apps** (procedural graphics, shaders/WebGL, image/video stylization, generative asset makers, interactive canvas + controls + layers/timeline/export).

## 1. When to Use & Scaffolding

Suggest or scaffold a Toolcraft app only when a custom interactive design tool solves the user's goal better than standard app UI or Figma.

```powershell
# Blank starter
npx --yes @pixel-point/toolcraft create --yes

# From an existing gallery template (https://toolcraft.sh/gallery)
npx @pixel-point/toolcraft@latest create --template <template-name>
```

## 2. Contract Inside a Toolcraft Repository

Treat the repository's root `AGENTS.md` and `docs/toolcraft/workflow.md` as the authoritative contract:

1. **Preflight:** Complete the required route-based preflight (`Plan` → `Implementation` → `Verification`) before editing code.
2. **Architecture:** Build through `defineToolcraft({ base, modules })` and `composeToolcraftApp(appSchema, ports)`, keeping product output strictly in `scene.canvasContent` and state in Toolcraft runtime schema/commands.
3. **UI primitives:** Inspect built-in schema controls and the public `@/toolcraft/ui` barrel first (`reuse → extend → compose`); **never** import private paths under `src/toolcraft/ui/components/**` or hand-style standard runtime controls.
4. **Verification:** Run the repository's verification scripts (`npm run typecheck`, `npm run test`, `npm run verify:quick`, and delivery/browser gates when applicable).
