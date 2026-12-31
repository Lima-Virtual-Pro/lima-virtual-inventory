# Inventory V3.1.1 — Backend: contrato conhecido e o que falta versionar

Este documento registra somente o que o front-end (`index.html`) evidencia.
**Nenhum schema foi inventado aqui.** O backend real (schema, RLS, bucket e
código da Edge Function) ainda não está neste repositório e precisa ser
exportado do Supabase pelo dono do projeto (roteiro no fim).

## Arquitetura conhecida

- Front estático no GitHub Pages: https://inventory.limavirtual.com.br/
- Projeto Supabase compartilhado **Painel-Lima-Virtual** (mesmo de outros
  sistemas do autor — não é projeto dedicado do Inventory).
- Edge Function **`inventory-api`**: porteira de todas as operações.
  O front invoca com `sb.functions.invoke('inventory-api', { body })` e
  espera `{ error, detail? }` em caso de falha.
- Bucket de storage **`software-inventory`**: upload por URL assinada
  (`prepare-upload` devolve `path` + `token`; o front usa
  `uploadToSignedUrl`); download via ação `download`, que devolve `url`.
- Auth: Google OAuth (sessão persistente).
- Sessão no front (V3.1.1): logout com escopo **local** (sai só deste
  navegador; não revoga sessões de outros aparelhos), retorno do Google para
  o endereço limpo do site com seletor de contas, e consulta `list` com prazo
  de espera no cliente. Nenhuma ação da API mudou por isso.
- A chave no front é a publicável (`sb_publishable_...`), própria para navegador; nenhuma chave de serviço
  deve ir para o front nem para este repositório.
- Licença individual de 30 dias validada no servidor: libera escrita;
  leitura e download continuam após o vencimento.
- Modelo atual: **um inventário compartilhado entre membros ativos**
  (schema `inventory`, segundo o README da V3.0). Tenant privado por
  cliente **não** está provado nem desenhado no front.

## Contrato das 14 ações (inferido do front — confirmar na exportação)

| Ação | Envia | Espera de volta |
|---|---|---|
| `list` | — | `{ items[], role, access: { access_level, plan_code, expires_at } }`; item com `software_files[]`, `software_versions[]`, `tags[]` |
| `create` | `name, description, category, platform, version, release_notes` | `{ item: { id, initial_version: { id } } }` |
| `update` | `id, name, description, category, platform` | confirmação |
| `archive` | `id` | confirmação |
| `add-version` | `software_id, version, release_notes` | `{ version: { id } }` |
| `prepare-upload` | `software_id, file_name, size_bytes` | `{ path, token }` |
| `register-upload` | `software_id, version_id, path, file_name, mime_type, size_bytes` | confirmação |
| `download` | `file_id` | `{ url }` |
| `history` | `software_id` | `{ events[]: { action, details, created_at } }` |
| `trash-file` | `file_id` | confirmação |
| `trash-software` | `id` | confirmação |
| `trash-list` | — | `{ items[]: { id, kind, name/original_name, deleted_at, purge_at } }` |
| `restore-trash` | `id, kind` | confirmação |
| `purge-trash` | `id, kind` | confirmação (só após retenção de 30 dias) |

Observações honestas:

- O front **não envia `tags`** em `create`/`update` e não há evidência de que
  a API aceite esse campo; por isso a V3.1 não criou campo de tags no formulário.
- Papéis conhecidos no front: `role` (`admin`/`viewer`) e
  `access.access_level` (`full`/`admin`/outro). Quem vira membro/admin e o que
  uma conta Google qualquer enxerga depende só da Edge Function — **não provado**.
- A migração da Lixeira citada no README da V3.0
  (`supabase/migrations/20261114_inventory_v3_trash.sql`) **não existe** neste
  repositório.

## O que falta versionar neste repositório

1. Schema do schema `inventory` (tabelas, colunas, constraints, índices).
2. Policies RLS e grants de cada tabela.
3. Definição do bucket `software-inventory` (público/privado, limites, policies de storage).
4. Código-fonte da Edge Function `inventory-api` (e suas variáveis **por nome**, nunca valores).
5. A migração da Lixeira (retenção de 30 dias, `deleted_at`, `purge_at`).
6. Regra de licença (`plv_get_app_access` ou equivalente) e quem concede/revoga.

## Roteiro de exportação (somente leitura, em partes pequenas)

Execute no SQL Editor do projeto Supabase **Painel-Lima-Virtual**, uma parte
por vez, limpando o editor entre elas. São consultas `SELECT` — não alteram nada.
Confira o resultado antes de compartilhar e **nunca cole segredos**
(chaves `sb_secret_`/`service_role`, tokens) em chat ou neste repositório.

**Parte 1 — tabelas e RLS ligado/desligado**

```sql
select schemaname, tablename, rowsecurity
from pg_tables
where schemaname = 'inventory'
order by tablename;
```

**Parte 2 — colunas**

```sql
select table_name, column_name, data_type, is_nullable, column_default
from information_schema.columns
where table_schema = 'inventory'
order by table_name, ordinal_position;
```

**Parte 3 — policies**

```sql
select schemaname, tablename, policyname, roles, cmd, qual, with_check
from pg_policies
where schemaname = 'inventory'
order by tablename, policyname;
```

**Parte 4 — bucket de storage (sem segredos)**

```sql
select id, name, public, file_size_limit, allowed_mime_types
from storage.buckets
where id = 'software-inventory';
```

**Parte 5 — policies de storage**

```sql
select policyname, roles, cmd, qual, with_check
from pg_policies
where schemaname = 'storage' and tablename = 'objects'
order by policyname;
```

**Parte 6 — código da Edge Function**

Baixe pelo painel (Edge Functions → `inventory-api` → código) ou pela CLI
autenticada na sua máquina (`supabase functions download inventory-api`) e
adicione a pasta `supabase/functions/inventory-api/` a este repositório,
removendo qualquer valor de segredo que apareça no código (segredo vai em
variável de ambiente, nunca no fonte).

Com essas seis partes no repositório, o backend passa a ser auditável e o
teste A/B (membro × não membro × admin × licença vencida) fecha a prova de
isolamento. Tenant privado por cliente é a fase seguinte, sobre esse schema real.
