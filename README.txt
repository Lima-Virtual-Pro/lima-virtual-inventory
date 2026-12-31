INVENTORY — INVENTÁRIO DIGITAL LIMA VIRTUAL — V3.1.2
Cofre de versões e releases de software de uma equipe, em piloto assistido.
Endereço oficial: https://inventory.limavirtual.com.br/
Autor: Nailson Rodrigues de Lima — Especialista em Engenharia de Redes e Segurança de Dados.
Suporte e solicitação de piloto: contato@limavirtual.com.br

MODELO DECLARADO (verdade atual do desenho)
- Um inventário compartilhado entre os membros ativos da equipe. Não é cofre
  privado por cliente (tenant isolado é fase seguinte, dependente de schema/RLS).
- Não é repositório de documentos gerais: o recorte é software, versões,
  releases e arquivos de instalação.
- Sem venda aberta e sem checkout: acesso por piloto assistido solicitado por e-mail.
- Licença individual de 30 dias libera escrita (cadastro, edição, novas versões,
  uploads). Após o vencimento, consulta e downloads continuam.

CONTEÚDO DO REPOSITÓRIO
- index.html: interface web (arquivo único) V3.1.2, com painel de
  Administração visível somente para a conta dona.
- manifest.webmanifest + icon-192.png + icon-512.png + icon-192.svg +
  icon-512.svg: metadados e ícones PWA.
- sw.js: service worker network-first para HTML (cache inventory-v3-1-2);
  dados do inventário não funcionam offline.
- docs/BACKEND.md: contrato da Edge Function inventory-api v1.1 (inclui as
  ações do painel), variáveis por nome e o que ainda falta versionar.
- tests/probes.mjs: suíte de regressão das funções puras (node tests/probes.mjs).
- CNAME: domínio inventory.limavirtual.com.br (GitHub Pages, branch main).

BACKEND (função versionada no pacote de entrega; publicar antes do front)
- Projeto Supabase compartilhado Painel-Lima-Virtual (mesmo de outros sistemas
  do autor) + Edge Function inventory-api v1.1 + bucket software-inventory.
- A função valida a licença individual por conta, mantém leitura/download após
  vencimento e exige licença ativa para escrita, arquivamento e ações da
  Lixeira. O inventário é compartilhado entre membros ativos do schema
  inventory; conta sem licença ativa fica em nível demo, sem escrita.
- A conta dona é reconhecida no servidor pela variável INVENTORY_OWNER_EMAIL
  (valor só no Supabase, nunca no código) e as origens do site pela variável
  INVENTORY_ALLOWED_ORIGINS. Ver docs/BACKEND.md.
- Schema completo, policies RLS e definição do bucket ainda NÃO estão neste
  repositório. Ver docs/BACKEND.md.

O QUE A V3.1.2 ADICIONOU (painel administrativo, 31/12/2026)
- Botão/seção "Administração" criado somente para a conta dona (ownerFlag por
  hash no front; autorização real na Edge Function, que exige o dono
  verificado no servidor). Para qualquer outra conta, não há painel na tela
  nem no DOM visível.
- Visão geral: softwares, arquivos, versões, espaço, membros, lixeira e
  purges próximos (com limite declarado da soma de espaço).
- Membros: e-mail, papel, ativo/inativo e desde quando; adicionar por e-mail
  de conta já cadastrada (papel padrão viewer, nunca admin), mudar papel,
  ativar/desativar e remover — tudo com confirmação e sem permitir remover,
  desativar ou rebaixar a conta dona (proteção na tela e no servidor).
- Licenças deste aplicativo em somente leitura, direto da tabela do portal:
  ativas/agendadas e vencidas nos últimos 90 dias, com limite declarado.
  Conceder/revogar continua no portal; o painel não duplica a fonte de
  verdade nem mostra dados de pedido/pagamento.
- Histórico recente com autor (e-mail quando o servidor resolve) e ação;
  cada ação do painel é registrada no histórico.
- Seção interna "Valor estimado" dentro da Administração (prontidão, faixa
  atual e cenários, com premissas): estimativa interna do autor, nunca
  exibida na tela pública/visitante.
- Função v1.1 retrocompatível com o front V3.1.1: CORS restrito às origens
  configuradas, dono por variável de ambiente, destrutivas/arquivar/restaurar/
  purge exigindo licença ativa, download recusando arquivo na lixeira,
  registro de upload conferindo objeto/tamanho reais e formato no servidor,
  sem duplicar o mesmo objeto, e erros internos genéricos ao cliente.

O QUE A V3.1.1 CORRIGIU (troca de conta na mesma guia, 31/12/2026)
- Sair é local (só este navegador, sem revogar outros aparelhos), limpa a tela
  na hora e tem prazo máximo: erro ou demora não prendem o usuário na conta
  anterior nem exigem fechar a guia para entrar com outra conta.
- Entrar com Google volta para o endereço limpo do site (sem resíduo da guia),
  mantendo o seletor de contas; botões mostram "Saindo…" / "Abrindo Google…".
- Consulta do inventário sem duplicidade, com prazo de espera e descarte de
  resposta da conta anterior; tamanhos em pt-BR (16,78 MB).
- Service worker: navegação espera a rede por no máximo 3 segundos antes de
  usar a cópia guardada (cache inventory-v3-1-2).

O QUE A V3.1 CORRIGIU (lote crítico, 31/12/2026)
- Copy alinhada ao modelo real (equipe, compartilhado, piloto assistido);
  removidas promessas de ambiente privado por cliente.
- Botão de compra que caía em 404 substituído por solicitação de piloto por e-mail.
- Versão V3.1 exibida na tela, rodapé, manifest e neste README.
- Busca sem acento; CSV com neutralização de fórmula e status real;
  esc(null) exibe vazio.
- Upload somente de pacotes/instaladores de software (allowlist), com bloqueio
  de arquivos de página/script, aviso de ausência de antivírus, limite de
  250 MB por arquivo e alerta de total armazenado (sem quota dura na interface;
  quota real é do backend, pendente).
- Retry após falha parcial reutiliza o software já criado e não reenvia arquivos
  já registrados; nova versão só é registrada após a seleção de arquivos ou
  confirmação expressa de registrar sem arquivos; anexar arquivo ao editar avisa
  que ele entra na versão atual; ações destrutivas exigem admin + licença ativa
  na interface (autorização real continua no servidor).
- CSP e referrer policy no front; e-mail do administrador fora do código público
  (comparação por hash, controle apenas visual).
- Termos, privacidade e suporte acessíveis do rodapé.
- Campo "tags": a busca cobre tags existentes, mas o formulário não ganhou campo
  de tags porque o contrato atual da API não evidencia aceitar tags no
  create/update — campo que não salva não foi inventado.

LIMITES E VALIDAÇÃO PENDENTE — NÃO É RELEASE FINAL
- Teste A/B logado pendente: membro x não membro x admin x licença vencida,
  provando quem vê, baixa e escreve o quê.
- Upload/download real, restauração, retenção de 30 dias da Lixeira e exclusão
  permanente ainda precisam de prova ponta a ponta no aparelho/contas reais.
- Sem antivírus, sem hash/checksum, sem detecção de duplicados, sem quota total.
- Exportação CSV cobre metadados; não é backup dos arquivos.
- Checkout e ativação automática de licença não existem nesta versão.
