// Inventory V3.1.2 — suíte de regressão do index.html, do sw.js, do painel
// administrativo (somente dono) e, quando presente no pacote de entrega,
// da Edge Function inventory-api v1.1 (sondas estáticas).
// Réplica fiel de esc, normalizeText/matchesSearch, csvCell/csvStatus,
// fileExtension/validateFiles, formatBytes e withTimeout, mais sondas
// estáticas das correções de troca de conta. Rode: node tests/probes.mjs
// Origem: sondas da auditoria de 31/12/2026 (17 casos, 2 falhas provadas:
// busca sem acento e CSV sem neutralização de fórmula) — corrigidas na V3.1;
// troca de conta na mesma guia corrigida na V3.1.1.
import { readFileSync, existsSync } from 'node:fs';
const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
const sw = readFileSync(new URL('../sw.js', import.meta.url), 'utf8');
const manifest = readFileSync(new URL('../manifest.webmanifest', import.meta.url), 'utf8');

function esc(value='') {
  if(value===null||value===undefined) return '';
  return String(value).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
}
function normalizeText(value='') {
  return String(value??'').normalize('NFD').replace(/[\u0300-\u036f]/g,'').toLocaleLowerCase('pt-BR');
}
function matchesSearch(item, query) {
  const q = normalizeText(query).trim();
  if(!q) return true;
  const hay = normalizeText([item.name,item.description,item.category,item.platform,item.current_version,(item.tags||[]).join(' ')].join(' '));
  return hay.includes(q);
}
function csvCell(value) {
  let text = String(value??'');
  if(/^[=+\-@\t\r]/.test(text)) text = "'" + text;
  return '"' + text.replace(/"/g,'""') + '"';
}
function csvStatus(item) {
  if(item.deleted_at) return 'Na lixeira';
  if(item.archived_at) return 'Arquivado';
  const st = String(item.status||'').toLocaleLowerCase('pt-BR');
  if(st==='archived'||st==='arquivado') return 'Arquivado';
  if(st==='deleted'||st==='excluido'||st==='excluído') return 'Na lixeira';
  return 'Ativo';
}
const ALLOWED_EXTENSIONS = ['zip','7z','rar','tar','gz','tgz','bz2','xz','msi','exe','apk','aab','ipa','iso','img','deb','rpm','dmg','pkg','bin','cab','appimage','snap','flatpak','nupkg','whl','jar','war','ear'];
const BLOCKED_EXTENSIONS = ['html','htm','js','mjs','cjs','svg','php','asp','aspx','jsp','py','sh','bat','cmd','ps1','vbs','wsf','hta','xhtml','xml','json','css'];
function fileExtension(name='') {
  const lower = String(name).toLocaleLowerCase('pt-BR');
  if(lower.endsWith('.tar.gz')) return 'gz';
  if(lower.endsWith('.tar.bz2')) return 'bz2';
  if(lower.endsWith('.tar.xz')) return 'xz';
  const parts = lower.split('.');
  return parts.length>1 ? parts.pop() : '';
}
function validateFiles(selected) {
  for(const file of selected) {
    if(file.size>250*1024*1024) return `O arquivo "${file.name}" excede o limite de 250 MB.`;
    const ext = fileExtension(file.name);
    if(BLOCKED_EXTENSIONS.includes(ext)) return `O arquivo "${file.name}" é de página/script e não é aceito no cofre de versões. Envie o pacote de instalação (zip, msi, exe, apk, iso etc.).`;
    if(!ALLOWED_EXTENSIONS.includes(ext)) return `O arquivo "${file.name}" tem formato não aceito. Formatos de software aceitos: ${ALLOWED_EXTENSIONS.join(', ')}.`;
  }
  return '';
}
function formatBytes(n=0) {
  if (!n) return '0 MB';
  const units=['B','KB','MB','GB']; let i=0,v=n;
  while(v>=1024&&i<units.length-1){v/=1024;i++;}
  return `${v.toLocaleString('pt-BR',{minimumFractionDigits:i===0?0:2,maximumFractionDigits:i===0?0:2})} ${units[i]}`;
}

function withTimeout(promise, ms, timeoutMessage) {
  let timer;
  const timeout = new Promise((_,reject)=>{
    timer=setTimeout(()=>reject(new Error(timeoutMessage)),ms);
  });
  return Promise.race([promise,timeout]).finally(()=>clearTimeout(timer));
}

let pass=0; const fail=[];
const t=(name,cond)=>{ if(cond) pass++; else fail.push(name); };

// esc / XSS
t('esc script', esc('<script>alert(1)</script>')==='&lt;script&gt;alert(1)&lt;/script&gt;');
t('esc attr breakout', esc('"><img src=x onerror=alert(1)>').includes('&quot;&gt;'));
t('esc null exibe vazio', esc(null)==='');
t('esc undefined exibe vazio', esc(undefined)==='');
t('esc aspas simples', esc("a'b")==='a&#39;b');

// busca sem acento (falha da auditoria, corrigida)
const item={name:'Inventário Ágil',description:'Gestão de versões',category:'Ferramenta',platform:'Web',current_version:'3.1.0',tags:['release']};
t('busca com acento', matchesSearch(item,'inventário'));
t('busca sem acento', matchesSearch(item,'inventario'));
t('busca descrição sem acento', matchesSearch(item,'gestao'));
t('busca maiúsculas', matchesSearch(item,'INVENTARIO'));
t('busca versão', matchesSearch(item,'3.1.0'));
t('busca tag', matchesSearch(item,'release'));
t('busca vazia lista tudo', matchesSearch(item,''));
t('busca sem resultado', !matchesSearch(item,'xyz-inexistente'));

// CSV anti-fórmula e status (falha da auditoria, corrigida)
t('csv aspas', csvCell('a"b')==='"a""b"');
t('csv fórmula = neutralizada', csvCell('=2+2')==='"\'=2+2"');
t('csv fórmula + neutralizada', csvCell('+2+2').startsWith('"\''));
t('csv fórmula - neutralizada', csvCell('-2+2').startsWith('"\''));
t('csv fórmula @ neutralizada', csvCell('@SUM(A1)').startsWith('"\''));
t('csv tab inicial neutralizado', csvCell('\t=2+2').startsWith('"\''));
t('csv texto comum intacto', csvCell('Inventário')==='"Inventário"');
t('csv null vazio', csvCell(null)==='""');
t('csv quebra de linha mantida', csvCell('a\nb').includes('\n'));
t('csv status ativo', csvStatus({})==='Ativo');
t('csv status arquivado por data', csvStatus({archived_at:'2026-12-31'})==='Arquivado');
t('csv status arquivado por campo', csvStatus({status:'archived'})==='Arquivado');
t('csv status lixeira', csvStatus({deleted_at:'2026-12-31'})==='Na lixeira');

// allowlist de upload
const f=(name,size=1024)=>({name,size});
t('upload zip aceito', validateFiles([f('sistema.zip')])==='');
t('upload msi aceito', validateFiles([f('instalador.msi')])==='');
t('upload apk aceito', validateFiles([f('app.apk')])==='');
t('upload tar.gz aceito', validateFiles([f('pacote.tar.gz')])==='');
t('upload exe maiúsculo aceito', validateFiles([f('SETUP.EXE')])==='');
t('upload html recusado', validateFiles([f('pagina.html')])!=='');
t('upload js recusado', validateFiles([f('script.js')])!=='');
t('upload svg recusado', validateFiles([f('vetor.svg')])!=='');
t('upload php recusado', validateFiles([f('shell.php')])!=='');
t('upload pdf recusado (não é pacote de software)', validateFiles([f('manual.pdf')])!=='');
t('upload sem extensão recusado', validateFiles([f('arquivo')])!=='');
t('upload 250 MB exato aceito', validateFiles([f('grande.zip',250*1024*1024)])==='');
t('upload 250 MB + 1 byte recusado', validateFiles([f('grande.zip',250*1024*1024+1)])!=='');
t('extensão tar.gz', fileExtension('a.tar.gz')==='gz');
t('extensão simples', fileExtension('a.ZIP')==='zip');

// formatBytes (casos que já passavam)
t('bytes 0', formatBytes(0)==='0 MB');
t('bytes 500', formatBytes(500)==='500 B');
t('bytes 250MB pt-BR', formatBytes(250*1024*1024)==='250,00 MB');
t('bytes 1GB pt-BR', formatBytes(1024*1024*1024)==='1,00 GB');
t('bytes 16,78 MB pt-BR', formatBytes(16.78*1024*1024)==='16,78 MB');

// --- regressão V3.1.1 (troca de conta) + versão V3.1.2 ---
t('versão 3.1.2 no código', html.includes("const APP_VERSION = '3.1.2';"));
t('versão 3.1.2 na tela', html.includes('Inventário Digital · V3.1.2'));
t('versão 3.1.2 no rodapé', html.includes('Inventory V3.1.2 · Piloto assistido'));
t('versão 3.1.2 no manifest', manifest.includes('Inventory V3.1.2'));
t('logout local', html.includes("signOut({scope:'local'})"));
t('logout sem escopo global implícito', !/signOut\(\)/.test(html));
t('logout mostra Saindo…', html.includes("textContent='Saindo…'"));
t('logout limpa estado na hora', html.includes('clearAccountState();') && html.includes('function clearAccountState()'));
t('logout com prazo máximo', html.includes('LOGOUT_TIMEOUT_MS') && html.includes('withTimeout('));
t('login redirect limpo', html.includes('location.origin+location.pathname'));
t('login sem redirectTo sujo', !html.includes('redirectTo:location.href'));
t('login mantém seletor de contas', html.includes("prompt:'select_account'"));
t('login mostra Abrindo Google…', html.includes("textContent='Abrindo Google…'"));
t('limpa resíduo OAuth após sessão', html.includes('history.replaceState') && html.includes('cleanOAuthUrl()'));
t('dedupe de consulta em andamento', html.includes('loadPromiseGeneration===generation'));
t('guarda de geração descarta conta anterior', html.includes('generation!==authGeneration'));
t('listagem com timeout', html.includes('LIST_TIMEOUT_MS') && html.includes("api({action:'list'},LIST_TIMEOUT_MS)"));
t('callback auth sem await interno', html.includes('sb.auth.onAuthStateChange((_event,session)=>{'));
t('callback auth adia trabalho', html.includes('setTimeout(()=>{ handleAuth(session); },0)'));
t('sw cache 3.1.2 renovado', sw.includes("const CACHE = 'inventory-v3-1-2b';"));
t('sw prazo de navegação 3s', sw.includes('NAV_TIMEOUT_MS = 3000') && sw.includes('AbortController'));
t('sw não intercepta externos', sw.includes('url.origin !== self.location.origin'));
t('copy piloto assistido intacta', html.includes('Solicitar piloto assistido'));
t('sem botão 404 de licença', !html.includes('Adquirir licença'));


// --- V3.1.2: painel administrativo somente para o dono ---
const staticHtml = html.slice(0, html.indexOf('<script type="module">'));
t('painel ausente do HTML estático (não-dono não vê no DOM)',
  !staticHtml.includes('admin-panel') && !staticHtml.includes('admin-open')
  && !staticHtml.includes('Administração'));
t('painel só monta com ownerFlag', html.includes('if(!ownerFlag || document.getElementById(\'admin-open\')) return;'));
t('sessionUI monta só p/ dono e desmonta p/ os demais',
  html.includes('if(owner && session) mountAdminUI(); else unmountAdminUI();'));
t('limpeza de conta desmonta painel', html.includes('unmountAdminUI();\n  updateStats();'));
t('botão Administração criado dinamicamente', html.includes("button.textContent = 'Administração';"));
for(const action of ['admin-overview','admin-members','admin-member-add','admin-member-role','admin-member-active','admin-member-remove','admin-history','admin-licenses']) {
  t('front chama ' + action, html.includes("action:'" + action + "'"));
}
t('adicionar membro padrão viewer', html.includes('<option value="viewer" selected>'));
t('adicionar membro nunca admin por padrão', !html.includes('<option value="admin" selected>'));
t('proteção do dono na UI (sem controles)', html.includes('isProtectedMember(m)') && html.includes('não pode ser removida, desativada nem ter o papel alterado pelo painel'));
t('confirmação antes de adicionar membro', html.includes('confirm(`Adicionar ${email} como membro'));
t('confirmação antes de remover membro', html.includes('confirm(`Remover ${member.email'));
t('confirmação antes de mudar papel', html.includes('confirm(`Mudar o papel de'));
t('estados de carregando do painel', html.includes("el.innerHTML = '<div class=\"admin-empty\">Carregando…</div>';"));
t('estado vazio de membros', html.includes('Nenhum membro cadastrado.'));
t('estado de erro com tentar de novo', html.includes('data-admin-retry'));
t('histórico do painel mostra autor sem id cru', html.includes("ev.actor_email || 'autor não identificado'"));
t('licenças somente leitura na tela', html.includes('<b>Somente leitura.</b> Conceder ou revogar licença continua sendo feito no portal'));
t('licenças com limite declarado na tela',
  html.includes('limit.expired_window_days') && html.includes('limit.max_licenses') && html.includes('limit.truncated'));
t('licenças sem inventar nível', !html.includes('não consultável ainda'));
t('sem e-mail do dono no front (só hash)', !/@gmail\.com/.test(html) && html.includes('OWNER_EMAIL_SHA256'));

// Valor estimado: dentro da Administração, nunca na tela pública/visitante.
const adminStart = html.indexOf('// ---------- Painel administrativo');
const adminEnd = html.indexOf('function sessionUI(session)');
const adminArea = html.slice(adminStart, adminEnd);
const publicArea = html.slice(0, adminStart) + html.slice(adminEnd);
const valuationValues = ['R$ 35–70 mil', 'R$ 50–85 mil', 'R$ 70–115 mil', 'R$ 90–160 mil', '5,6/10'];
t('valor estimado dentro da área admin', adminArea.includes('Valor estimado')
  && valuationValues.every(v => adminArea.includes(v)));
t('nenhum valor de valuation na tela pública', valuationValues.every(v => !publicArea.includes(v))
  && !publicArea.includes('Valor estimado'));
t('valuation em constantes nomeadas sem chamada externa',
  adminArea.includes('const ADMIN_VALUATION_TODAY') && adminArea.includes('const ADMIN_VALUATION_SCENARIOS')
  && !/fetch\(|api\(\{action:'admin-valuation/.test(adminArea.slice(adminArea.indexOf('ADMIN_VALUATION_DATE'), adminArea.indexOf('let adminOpen'))));
t('valuation com data e premissas', adminArea.includes("ADMIN_VALUATION_DATE = '31/12/2026'")
  && adminArea.includes('Estimativa interna, não laudo') && adminArea.includes('Sem receita recorrente comprovada'));

// --- função v1.1: sondas estáticas (puladas na extração só do front) ---
let skippedGroups = 0;
const fnUrl = new URL('../../supabase/functions/inventory-api/index.ts', import.meta.url);
if(existsSync(fnUrl)) {
  const fn = readFileSync(fnUrl, 'utf8');
  const forbiddenColumn = 'order_id' + '_sha256';
  t('função sem CORS curinga', !fn.includes('"Access-Control-Allow-Origin": "*"'));
  t('função CORS restrito por variável', fn.includes('INVENTORY_ALLOWED_ORIGINS')
    && fn.includes('https://inventory.limavirtual.com.br'));
  t('função dono por variável de ambiente', fn.includes('INVENTORY_OWNER_EMAIL'));
  t('função sem e-mail do dono no código', !/@gmail\.com/.test(fn));
  t('função destrutivas exigem licença ativa', fn.includes('LICENSE_REQUIRED_ACTIONS')
    && fn.includes('...DESTRUCTIVE_ACTIONS, "archive", "unarchive"'));
  t('função download recusa lixeira', fn.includes('.eq("id", body.file_id).is("deleted_at", null)'));
  t('função allowlist de extensões no servidor',
    ['zip','7z','msi','exe','apk','iso','deb','rpm','dmg','appimage','nupkg','whl','jar','war','ear']
      .every(ext => fn.includes('"' + ext + '"')) && fn.includes('ALLOWED_EXTENSIONS.has(fileExtension'));
  t('função confere objeto real no storage', fn.includes('.list(softwareId') && fn.includes('object.metadata?.size'));
  t('função não duplica object_path', fn.includes('.eq("object_path", objectPath)') && fn.includes('já foi registrado'));
  t('função erros internos genéricos', fn.includes('Erro interno. Tente novamente')
    && !fn.includes('detail:accessError.message'));
  t('função admin exige dono no servidor', fn.includes('ADMIN_ACTIONS.has(action) && !isInventoryOwner'));
  t('função protege dono de remoção/desativação/rebaixamento',
    fn.includes('targetId === user.id') && fn.includes('não pode ser removida, desativada nem ter o papel alterado'));
  t('função adicionar membro padrão viewer', fn.includes('body.role || "viewer"'));
  t('função conta inexistente pede entrar com Google',
    fn.includes('Peça para a pessoa entrar uma vez com Google'));
  t('função registra ações admin no histórico', fn.includes('logAdmin(db, user, "admin_member_added"')
    && fn.includes('actor_id: ownerUser.id'));
  t('licenças leem plv_app_licenses no schema public',
    fn.includes('admin.schema("public").from("plv_app_licenses")'));
  t('licenças filtradas pelo aplicativo', fn.includes('.eq("app_id", APP_ID)'));
  t('licenças somente leitura (sem escrita na tabela)',
    !/plv_app_licenses"\)\s*\.(insert|update|delete|upsert)/.test(fn)
    && fn.includes('readonly: true'));
  t('licenças sem coluna de pedido', !fn.includes(forbiddenColumn));
  t('licenças janela de vencidas e limite declarados',
    fn.includes('EXPIRED_WINDOW_DAYS = 90') && fn.includes('LICENSE_LIMIT = 200')
    && fn.includes('expired_window_days'));
  t('licenças status calculado ativa/vencida/agendada',
    fn.includes('"vencida"') && fn.includes('"agendada"') && fn.includes('"ativa"'));
  t('sem desenho configurável de licença', !fn.includes('INVENTORY_LICENSE_LOOKUP')
    && !fn.includes('INVENTORY_LICENSE_RPC') && !fn.includes('service_rpc'));
  t('front sem coluna de pedido', !html.includes(forbiddenColumn));
} else {
  skippedGroups++;
  console.log('SKIP sondas da função v1.1 (arquivo da função não está nesta extração só do front)');
}

// Histórico legível: extrai os ajudantes reais do index.html e exercita.
{
  const start = html.indexOf('const HISTORY_LABELS');
  const end = html.indexOf('function isProtectedMember');
  t('histórico ajudantes presentes', start >= 0 && end > start);
  const adminDate = (v) => v ? new Date(v).toLocaleString('pt-BR') : '—';
  const { historyLabel, historyDetail } = new Function('formatBytes', 'adminDate',
    html.slice(start, end) + '; return { historyLabel, historyDetail };')(formatBytes, adminDate);
  t('rótulo licenças consultadas', historyLabel('admin_licenses_viewed') === 'Consultou as licenças');
  t('rótulo membro removido', historyLabel('admin_member_removed') === 'Removeu um membro');
  t('rótulo software na lixeira', historyLabel('software_trashed') === 'Enviou um software para a lixeira');
  t('rótulo arquivo enviado', historyLabel('file_uploaded') === 'Enviou um arquivo');
  t('rótulo desconhecido sem underscore', !historyLabel('acao_nova_qualquer').includes('_'));
  t('detalhe licenças humano', historyDetail({licenses:1, ativas:0, vencidas:1, agendadas:0})
    === 'Licenças: 0 ativas, 1 vencida, 0 agendadas');
  t('detalhe membros humano', historyDetail({members:4}) === '4 membros na lista');
  t('detalhe arquivo com bytes pt-BR', historyDetail({file:'app.zip', bytes:17563648})
    .startsWith('Arquivo: app.zip · 16,75 MB'));
  t('detalhe papel traduzido', historyDetail({email:'a@b.com', from_role:'viewer', to_role:'admin'})
    === 'Membro: a@b.com · Papel: consulta → administrador');
  t('detalhe vazio sem linha', historyDetail({}) === '' && historyDetail(null) === '');
  t('detalhe nunca JSON cru', !historyDetail({members:2}).includes('{'));
  t('tela sem JSON de detalhes', !html.includes('JSON.stringify(ev.details'));
  t('tela sem ação crua', !html.includes('${esc(ev.action)}'));
  t('cache do SW renovado na mesma versão', sw.includes("inventory-v3-1-2b"));
}

// withTimeout: resolve rápido e rejeita no prazo (comportamental)
const fast = await withTimeout(Promise.resolve(42), 1000, 'tarde demais');
t('withTimeout resolve', fast===42);
let timedOut=false;
try { await withTimeout(new Promise(()=>{}), 20, 'prazo estourado'); }
catch(e){ timedOut = e.message==='prazo estourado'; }
t('withTimeout rejeita no prazo', timedOut);

console.log(`PASS ${pass} FAIL ${fail.length}${skippedGroups?' SKIP-GRUPOS '+skippedGroups:''}${fail.length?': '+fail.join(' | '):''}`);
if(fail.length) process.exit(1);
