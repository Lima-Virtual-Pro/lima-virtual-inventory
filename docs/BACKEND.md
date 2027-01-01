# Inventory V3.2.0 — Backend: contrato da inventory-api v2 (tenant por equipe)

Front estático no GitHub Pages (https://inventory.limavirtual.com.br/) e
backend no Supabase: Edge Function **`inventory-api`** (porteira de todas as
operações, com service role), schema `inventory` com RLS por equipe como
defesa em profundidade, bucket privado `software-inventory` (250 MB por
arquivo). A chave no front é a publicável; nenhuma chave de serviço vai para
o front nem para este repositório.

> Estado em 31/12/2026: o tenant foi **ensaiado e provado em projeto de
> teste separado** (matriz A/B zero vazamento, assinatura vencida, rollback
> e reaplicação). Este front V3.2.0 só deve ir ao domínio **junto** com a
> virada planejada da função v2 e da migração em produção — nunca antes,
> porque ele chama ações que a função v1.1 atual não conhece.

## Variáveis da função (por nome; valores só no Supabase)

| Variável | Para quê |
|---|---|
| `SUPABASE_URL`, `SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY` | automáticas do Supabase |
| `INVENTORY_OWNER_EMAIL` | e-mail da conta dona da plataforma; sem ela, ninguém é dono |
| `INVENTORY_ALLOWED_ORIGINS` | origens CORS separadas por vírgula (padrão: `https://inventory.limavirtual.com.br`) |
| `INVENTORY_TRIAL_QUOTA_BYTES`, `INVENTORY_TRIAL_DAYS`, `INVENTORY_TRIAL_SEATS` | opcionais: equipe nova nasce em piloto (`trialing`) só se quota e dias estiverem definidos; senão nasce `pending`, sem escrita até liberação |

Pré-requisitos do projeto (provados no ensaio): schema `inventory` exposto
na API e grants de `service_role` no schema/tabelas/sequências.

## Regras de acesso

- Cada equipe tem acervo isolado: conta sem vínculo não vê, não baixa e não
  descobre itens de outra equipe (resposta genérica "não encontrado").
- `team_id` enviado pelo cliente é só seleção; o servidor valida a
  associação ativa do usuário e as policies RLS repetem a regra.
- Papéis: `viewer` (consulta/downloads), `member` (escreve com assinatura
  ativa), `admin` (também arquiva, usa a Lixeira, convida e remove
  member/viewer), `owner` (também muda papéis, remove admin e transfere o
  owner).
- A licença que vale é a **assinatura da equipe** (`team_subscriptions`:
  plano, status, quota, assentos, validade). Vencida/pendente: consulta e
  downloads continuam; escrita e exclusões são recusadas com
  `403 license_expired`.
- Quota conta também a Lixeira. Upload: somente pacotes/instaladores
  (allowlist também no servidor), até 250 MB; registro confere objeto e
  tamanho reais. Sem antivírus.
- Convite: código de uso único, só hash no banco, validade de 7 dias,
  vinculado ao e-mail convidado. **Não há envio automático de e-mail nem
  listagem de convites pendentes nesta versão da função** — o código aparece
  uma vez para quem convida entregar, e revogar exige o id devolvido na
  criação (o front guarda os convites criados na sessão). Gerar novo convite
  para o mesmo e-mail invalida o pendente anterior.

## Ações do acervo (escopadas por `team_id`)

`list` (devolve itens, papel, `can_write`, equipe, equipes e assinatura;
sem equipe devolve `needs_team: true`), `create`, `update`, `archive`,
`unarchive`, `add-version`, `prepare-upload`, `register-upload`,
`download`, `history`, `trash-file`, `trash-software`, `trash-list`,
`restore-trash`, `purge-trash`.

## Ações de equipe

| Ação | Faz |
|---|---|
| `teams-list` | equipes da conta com papel e assinatura de cada uma |
| `team-create` | cria equipe (quem cria vira owner) + assinatura inicial |
| `team-members-list` | membros da equipe (owner/admin) com e-mail, papel e estado |
| `team-invite-create` | gera convite e devolve o código uma única vez |
| `team-invite-accept` | aceita convite pelo código (e-mail confirmado e igual ao convidado) |
| `team-invite-revoke` | revoga convite pendente pelo id |
| `team-member-role` | muda papel (só owner; nunca o do owner) |
| `team-member-remove` | remove membro (admin não remove admin; ninguém remove o owner nem a si mesmo) |
| `team-transfer-owner` | transfere o owner para outro membro ativo |
| `team-usage` | bytes usados (com Lixeira), quota, assinatura e contagens/assentos |

## Ações do painel (somente dono da plataforma verificado no servidor)

| Ação | Faz |
|---|---|
| `admin-overview` | equipes, membros ativos, softwares/arquivos/versões, espaço total, lixeira, assinaturas por status e purges próximos |
| `admin-members` | membros de todas as equipes (paginado, limite declarado) com equipe, e-mail, papel e estado |
| `admin-member-add` | adiciona conta já cadastrada a uma equipe pelo e-mail (`team_id` obrigatório) |
| `admin-member-role` / `admin-member-active` / `admin-member-remove` | papel, ativar/desativar e remover por equipe, com proteção do dono da plataforma e do último owner |
| `admin-history` | auditoria recente (`team_audit_events`), filtrável por equipe |
| `admin-licenses` | **somente leitura**: assinaturas das equipes + licenças individuais legadas do portal para conferência da transição. Conceder/revogar legada continua no portal; dados de pedido/pagamento nunca são selecionados nem exibidos |

## Limites declarados

1. Sem listagem de convites pendentes e sem e-mail automático de convite.
2. Transferência de owner sem transação (janela breve tratada com desfazer
   em caso de falha; RPC transacional é melhoria futura).
3. Sem antivírus, sem checkout/ativação automática de assinatura.
4. Exportação CSV cobre metadados da equipe selecionada; não é backup.
