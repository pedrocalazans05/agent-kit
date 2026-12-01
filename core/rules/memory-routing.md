---
trigger: always_on
---

# Roteamento de Memória (`codebase-memory-mcp` vs `memory-decisions`)

Separe estritamente o uso dos dois servidores MCP de memória:

1. **`codebase-memory-mcp` = Código (somente leitura em todos os agentes; ausente em `design`):**
   - Use para arquitetura e impacto multi-hop em repositórios indexados (**Agente principal:** `get_architecture`, `search_graph`; **`dev` e `reviewer`:** `trace_path`, `search_graph`, `get_code_snippet`, `detect_changes`, `get_architecture`; **`design`:** desabilitado).
   - **Fronteira `codebase-memory-mcp` vs `lsp-ctl`:** Use `codebase-memory-mcp` para arquitetura e impacto multi-hop em repositórios indexados; use `lsp-ctl` (`outline`, `hover`, `def`/`refs`) apenas para tipos inferidos (`hover`), código não indexado/sujo ou desambiguação estrita de tipos.
   - **Nunca** armazene regras de negócio ou preferências aqui.

2. **`memory-decisions` (`@modelcontextprotocol/server-memory`) = Regras de negócio, decisões de arquitetura e preferências do projeto:**
   - **Agente principal (Leitura + Escrita):** Consulte antes de planejar e **registre** aqui regras de negócio, decisões de arquitetura (*por que* algo foi feito) e preferências explícitas do usuário/projeto (`create_entities`, `create_relations`, `add_observations`).
   - **Subagentes (`dev`, `reviewer` e `design` — Somente Leitura):** Têm acesso restrito a `search_nodes` e `open_nodes` (nunca `read_graph`) para consultar contexto e decisões sem mutar a memória compartilhada.
