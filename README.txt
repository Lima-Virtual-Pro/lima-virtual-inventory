INVENTORY — INVENTÁRIO DIGITAL LIMA VIRTUAL — V3.2.0
Cofre de versões e releases de software por equipe, com acervo isolado
entre equipes, em piloto assistido.
Endereço oficial: https://inventory.limavirtual.com.br/
Autor: Nailson Rodrigues de Lima — Especialista em Engenharia de Redes e Segurança de Dados.
Suporte e solicitação de piloto: contato@limavirtual.com.br

MODELO DECLARADO (tenant por equipe)
- Cada equipe tem o próprio acervo, isolado das outras: conta sem vínculo
  não vê, não baixa e não descobre itens de outra equipe.
- Papéis: viewer (consulta/downloads), member (escreve com assinatura
  ativa), admin (também arquiva, usa a Lixeira e gerencia membros) e owner
  (também muda papéis e transfere o owner).
- A licença que vale é a assinatura da equipe (plano, quota, assentos e
  validade). Vencida ou pendente: consulta e downloads continuam; escrita e
  exclusões param.
- Não é repositório de documentos gerais: o recorte é software, versões,
  releases e arquivos de instalação.
- Sem venda aberta e sem checkout: acesso por piloto assistido solicitado
  por e-mail.

ATENÇÃO — ORDEM DE PUBLICAÇÃO
Este front chama a Edge Function inventory-api v2 (tenant). Ele só deve ser
publicado no domínio junto com a virada planejada da migração e da função
v2 em produção, com backup e janela. Publicar antes quebra o site atual
(V3.1.2 + função v1.1), porque as ações de equipe não existem na v1.1.
O tenant foi ensaiado e provado em projeto de teste separado em 31/12/2026
(matriz A/B zero vazamento, assinatura vencida, rollback e reaplicação).

CONTEÚDO DO REPOSITÓRIO
- index.html: interface web (arquivo único) V3.2.0, com seletor de equipe,
  estado sem equipe (criar/aceitar convite), membros e convites, barra de
  quota/assinatura e painel de Administração somente para a conta dona.
- manifest.webmanifest + icon-192.png + icon-512.png + icon-192.svg +
  icon-512.svg: metadados e ícones PWA.
- sw.js: service worker network-first para HTML (cache inventory-v3-2-0);
  dados do inventário não funcionam offline.
- docs/BACKEND.md: contrato da Edge Function inventory-api v2 (ações do
  acervo, de equipe e do painel), variáveis por nome e limites declarados.
- tests/probes.mjs: suíte de regressão (node tests/probes.mjs).
- CNAME: domínio inventory.limavirtual.com.br (GitHub Pages, branch main).

O QUE A V3.2.0 ADICIONOU (front do tenant, Lote 2B, 31/12/2026)
- Seletor de equipe com seleção lembrada no aparelho por conta; trocar de
  equipe limpa o acervo anterior antes de carregar o novo (sem misturar).
- Estado sem equipe honesto: criar equipe ou aceitar convite por código.
- Tela de membros: listar (owner/admin), convidar por e-mail com papel
  (código exibido uma vez para entrega manual; sem e-mail automático),
  revogar convite criado na sessão, mudar papel (só owner), remover com
  hierarquia e transferir owner.
- Barra de quota (inclui Lixeira) e situação/validade da assinatura, com
  aviso de vencida/pendente mantendo consulta e downloads.
- Todas as ações do acervo escopadas por team_id validado no servidor;
  erros de assinatura vencida, item de outra equipe e quota tratados em
  português, sem vazar metadados.
- Painel do dono adaptado ao tenant: visão geral por equipes/assinaturas,
  membros por equipe, assinaturas das equipes + licenças legadas somente
  leitura, auditoria e valor estimado somente para a conta dona.

HISTÓRICO RESUMIDO
- V3.1.2: painel administrativo do dono (membros, licenças somente
  leitura, histórico legível, valor estimado interno).
- V3.1.1: troca de conta na mesma guia rápida (logout local com prazo,
  sem duplicidade, tamanhos pt-BR).
- V3.1: copy honesta, busca sem acento, CSV anti-fórmula, upload só de
  pacotes/instaladores com aviso sem antivírus, CSP, PWA com ícones/SW,
  termos/privacidade/suporte.

LIMITES DECLARADOS — NÃO É VENDA ABERTA
- Sem listagem de convites pendentes e sem envio automático de e-mail de
  convite nesta versão da função; código é entregue manualmente.
- Sem antivírus, sem checkout/ativação automática de assinatura.
- Exportação CSV cobre metadados da equipe selecionada; não é backup.
- Validação desta tela com contas reais do projeto de teste precede
  qualquer virada de produção.
