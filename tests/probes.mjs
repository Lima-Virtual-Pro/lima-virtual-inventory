// Inventory V3.1.1 — suíte de regressão do index.html e do sw.js.
// Réplica fiel de esc, normalizeText/matchesSearch, csvCell/csvStatus,
// fileExtension/validateFiles, formatBytes e withTimeout, mais sondas
// estáticas das correções de troca de conta. Rode: node tests/probes.mjs
// Origem: sondas da auditoria de 31/12/2026 (17 casos, 2 falhas provadas:
// busca sem acento e CSV sem neutralização de fórmula) — corrigidas na V3.1;
// troca de conta na mesma guia corrigida na V3.1.1.
import { readFileSync } from 'node:fs';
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

// --- V3.1.1: troca de conta na mesma guia ---
t('versão 3.1.1 no código', html.includes("const APP_VERSION = '3.1.1';"));
t('versão 3.1.1 na tela', html.includes('Inventário Digital · V3.1.1'));
t('versão 3.1.1 no rodapé', html.includes('Inventory V3.1.1 · Piloto assistido'));
t('versão 3.1.1 no manifest', manifest.includes('Inventory V3.1.1'));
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
t('sw cache 3.1.1', sw.includes("const CACHE = 'inventory-v3-1-1';"));
t('sw prazo de navegação 3s', sw.includes('NAV_TIMEOUT_MS = 3000') && sw.includes('AbortController'));
t('sw não intercepta externos', sw.includes('url.origin !== self.location.origin'));
t('copy piloto assistido intacta', html.includes('Solicitar piloto assistido'));
t('sem botão 404 de licença', !html.includes('Adquirir licença'));

// withTimeout: resolve rápido e rejeita no prazo (comportamental)
const fast = await withTimeout(Promise.resolve(42), 1000, 'tarde demais');
t('withTimeout resolve', fast===42);
let timedOut=false;
try { await withTimeout(new Promise(()=>{}), 20, 'prazo estourado'); }
catch(e){ timedOut = e.message==='prazo estourado'; }
t('withTimeout rejeita no prazo', timedOut);

console.log(`PASS ${pass} FAIL ${fail.length}${fail.length?': '+fail.join(' | '):''}`);
if(fail.length) process.exit(1);
