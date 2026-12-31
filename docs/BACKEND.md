# Inventory V3.1.2 — Backend: contrato da inventory-api v1.1

Front estático no GitHub Pages (https://inventory.limavirtual.com.br/) e
backend no projeto Supabase compartilhado **Painel-Lima-Virtual**: Edge
Function **`inventory-api`** (porteira de todas as operações, com service
role), schema `inventory` sem policies RLS de leitura direta, bucket privado
`software-inventory` (250 MB por arquivo) e licenças do portal em
`public.plv_app_licenses`. A chave no front é a publicável; nenhuma chave de
serviço vai para o front nem para este repositório.

## Variáveis da função (por nome; valores só no Supabase)

| Variável | Para quê |
|---|---|
| `SUPABASE_URL`, `SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY` | automáticas do Supabase |
| `INVENTORY_OWNER_EMAIL` | e-mail da conta dona; sem ela, ninguém é dono |
| `INVENTORY_ALLOWED_ORIGINS` | origens CORS separadas por vírgula (padrão: `https://inventory.limavirtual.com.br`) |

## Regras de acesso

- Dono: e-mail igual ao de `INVENTORY_OWNER_EMAIL` e confirmado. Acesso
  total, sem licença nem linha em `members`.
- Não-dono: precisa da licença do portal permitida para este aplicativo
  (`plv_get_app_access`) **e** de linha ativa em `inventory.members`.
  Sem licença ativa, a conta fica em nível demo: consulta e downloads
  continuam; escrita, arquivamento e ações da Lixeira exigem licença
  ativa (full/admin) e papel `admin` em `members`.
- Papéis de membro: `viewer` e `member` (sem escrita) e `admin` (escrita
  com licença ativa). Adicionar membro nunca usa `admin` como padrão.
- Upload: somente pacotes/instaladores de software (allowlist conferida
  também no servidor), até 250 MB; o registro confere o objeto e o tamanho
  reais no storage e não duplica o mesmo objeto. Sem antivírus.
- Download recusa arquivo na lixeira. Erros internos voltam genéricos.

## Ações atuais (contrato preservado da V3.1.1)

`list`, `create`, `update`, `archive`, `unarchive`, `add-version`,
`prepare-upload`, `register-upload`, `download`, `history`, `trash-file`,
`trash-software`, `trash-list`, `restore-trash`, `purge-trash` — mesmos
campos de entrada e mesmo formato de resposta de antes; o front V3.1.1
continua compatível com a função v1.1.

## Ações do painel (somente dono verificado no servidor)

| Ação | Faz |
|---|---|
| `admin-overview` | contagens de softwares/arquivos/versões/membros, espaço somado (limite declarado), lixeira e purges próximos |
| `admin-members` | membros com e-mail resolvido pela API administrativa (varredura paginada, limite declarado), papel, ativo/inativo, desde quando; dono marcado/incluído como protegido |
| `admin-member-add` | adiciona conta já cadastrada pelo e-mail; conta inexistente recebe erro pedindo entrar uma vez com Google; papel validado, padrão `viewer` |
| `admin-member-role` | muda o papel (dono protegido) |
| `admin-member-active` | ativa/desativa (dono protegido) |
| `admin-member-remove` | remove a linha de membro (dono protegido; a conta continua existindo) |
| `admin-history` | histórico recente com e-mail do autor quando resolvível |
| `admin-licenses` | **somente leitura** de `public.plv_app_licenses` filtrada por este aplicativo: ativas/agendadas e vencidas nos últimos 90 dias, até 200 registros, com e-mail, plano, início, validade e status calculado. Conceder/revogar continua no portal; dados de pedido/pagamento nunca são selecionados nem exibidos |

Cada ação do painel grava um evento `admin_*` em `inventory.history` com o
`actor_id` do dono (pressupõe `history.software_id` anulável; se a gravação
falhar, a resposta declara `history_recorded: false`).

## O que ainda falta versionar

1. Schema completo do schema `inventory` (tabelas, colunas, constraints).
2. Policies RLS e grants de cada tabela e do storage.
3. Definição do bucket `software-inventory`.
4. Migração da Lixeira (retenção de 30 dias) citada na V3.0.
5. Tenant privado por equipe é a fase seguinte, sobre o schema real —
   hoje o inventário é compartilhado entre os membros ativos.
