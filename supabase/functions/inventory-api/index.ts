// Inventory — Edge Function inventory-api v1.1 (retrocompatível com o front
// V3.1.1 e com o painel administrativo do front V3.1.2).
//
// Variáveis de ambiente (valores ficam só no Supabase, nunca no código):
//   SUPABASE_URL, SUPABASE_ANON_KEY, SUPABASE_SERVICE_ROLE_KEY (automáticas)
//   INVENTORY_OWNER_EMAIL      — e-mail da conta dona (obrigatória p/ o dono
//                                ser reconhecido; sem ela, ninguém é dono)
//   INVENTORY_ALLOWED_ORIGINS  — origens CORS separadas por vírgula
//                                (padrão: https://inventory.limavirtual.com.br)
//
// Correções desta versão em relação à função anterior:
//   - CORS restrito às origens configuradas (antes: "*").
//   - Dono reconhecido por INVENTORY_OWNER_EMAIL (antes: e-mail no código).
//   - Arquivar/desarquivar, lixeira, restaurar e purge exigem licença ativa
//     (full/admin) além do papel admin — como já exigia a escrita.
//   - Download recusa arquivo na lixeira (deleted_at preenchido).
//   - register-upload confere no servidor: extensão na allowlist de pacotes
//     de software, objeto realmente presente no storage, tamanho real do
//     objeto (é o tamanho gravado) e object_path ainda não registrado.
//   - Erros internos viram mensagem genérica ao cliente (detalhe só no log).
//   - Ações admin-* do painel, exigindo dono verificado no servidor.
//
// Licenças (admin-licenses) — somente leitura, direto da fonte do portal:
//   public.plv_app_licenses filtrada pelo APP_ID deste aplicativo, com
//   service role, juntando o e-mail pela API administrativa de autenticação.
//   Lista licenças ativas/agendadas e as vencidas nos últimos 90 dias, com
//   limite declarado. Conceder/revogar licença continua sendo feito no
//   portal — o painel não escreve nessa tabela nem duplica a fonte de
//   verdade. Colunas de pedido/pagamento nunca são selecionadas nem exibidas.
//   Contexto confirmado na exportação da plv_get_app_access: sem licença
//   ativa a conta cai em nível demo (sem escrita); quem barra não-membro é a
//   tabela members do Inventory.
// Registro em history: cada ação admin-* grava um evento admin_* com
// actor_id do dono. Isso pressupõe history.software_id anulável (ações de
// painel não pertencem a um software) — confirmar na exportação do schema.
// Se a gravação falhar, a ação não é desfeita, mas a resposta declara
// history_recorded:false e o erro fica no log da função.
import { createClient } from "npm:@supabase/supabase-js@2";

const APP_ID = "e9a6c54a-939f-48ca-a4e1-ac2b82f927d2";
const BUCKET = "software-inventory";
const MAX_FILE_BYTES = 262144000; // 250 MB
const ALLOWED_EXTENSIONS = new Set([
  "zip", "7z", "rar", "tar", "gz", "tgz", "bz2", "xz", "msi", "exe", "apk",
  "aab", "ipa", "iso", "img", "deb", "rpm", "dmg", "pkg", "bin", "cab",
  "appimage", "snap", "flatpak", "nupkg", "whl", "jar", "war", "ear",
]);
const MEMBER_ROLES = new Set(["viewer", "member", "admin"]);
const WRITE_ACTIONS = new Set(["create", "update", "add-version", "prepare-upload", "register-upload"]);
const READ_ACTIONS = new Set(["list", "download", "history", "trash-list"]);
const DESTRUCTIVE_ACTIONS = new Set(["trash-software", "trash-file", "restore-trash", "purge-trash"]);
const ADMIN_ACTIONS = new Set([
  "admin-overview", "admin-members", "admin-member-add", "admin-member-role",
  "admin-member-active", "admin-member-remove", "admin-history", "admin-licenses",
]);
// Escrita, arquivamento e destrutivas exigem licença ativa (full/admin).
const LICENSE_REQUIRED_ACTIONS = new Set([
  ...WRITE_ACTIONS, ...DESTRUCTIVE_ACTIONS, "archive", "unarchive",
]);
const AUTH_SCAN_PER_PAGE = 1000;
const AUTH_SCAN_MAX_PAGES = 10;
const EMAIL_LOOKUP_CAP = 50;

const url = Deno.env.get("SUPABASE_URL")!;
const anonKey = Deno.env.get("SUPABASE_ANON_KEY")!;
const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const admin = createClient(url, serviceKey, { auth: { persistSession: false } });

function allowedOrigins(): string[] {
  const raw = Deno.env.get("INVENTORY_ALLOWED_ORIGINS") || "https://inventory.limavirtual.com.br";
  const list = raw.split(",").map((s) => s.trim()).filter(Boolean);
  return list.length ? list : ["https://inventory.limavirtual.com.br"];
}
function corsHeaders(req: Request): Record<string, string> {
  const origins = allowedOrigins();
  const origin = req.headers.get("Origin") || "";
  // Origem permitida é ecoada; qualquer outra recebe a origem oficial, o que
  // faz o navegador bloquear a leitura da resposta (CORS restrito de fato).
  return {
    "Access-Control-Allow-Origin": origins.includes(origin) ? origin : origins[0],
    "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Vary": "Origin",
    "Content-Type": "application/json",
  };
}
const json = (req: Request, data: unknown, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: corsHeaders(req) });

const cleanName = (s: string) =>
  s.split(/[\\/]/).pop()!.replace(/[^\p{L}\p{N}._ -]/gu, "_").slice(0, 180) || "arquivo";
function fileExtension(name: string): string {
  const lower = String(name || "").toLowerCase();
  if (lower.endsWith(".tar.gz")) return "gz";
  if (lower.endsWith(".tar.bz2")) return "bz2";
  if (lower.endsWith(".tar.xz")) return "xz";
  const parts = lower.split(".");
  return parts.length > 1 ? parts.pop()! : "";
}
const normEmail = (s: unknown) => String(s || "").trim().toLowerCase();

// Varre auth.users via API administrativa (paginado, com teto declarado).
// Para cedo quando `done` fica satisfeito. Retorna mapa id -> usuário.
async function scanAuthUsers(done?: (found: Map<string, any>) => boolean) {
  const found = new Map<string, any>();
  let pagesScanned = 0;
  let truncated = false;
  for (let page = 1; page <= AUTH_SCAN_MAX_PAGES; page++) {
    const { data, error } = await admin.auth.admin.listUsers({ page, perPage: AUTH_SCAN_PER_PAGE });
    if (error) throw error;
    pagesScanned = page;
    const users = data?.users || [];
    for (const u of users) found.set(u.id, u);
    if (done && done(found)) break;
    if (users.length < AUTH_SCAN_PER_PAGE) break;
    if (page === AUTH_SCAN_MAX_PAGES) truncated = true;
  }
  return { found, pagesScanned, truncated };
}

// Resolve e-mails de um conjunto de user_ids: varredura paginada e, para os
// que faltarem, getUserById individual (com teto). Limite sempre declarado.
async function resolveEmails(userIds: string[]) {
  const wanted = [...new Set(userIds.filter(Boolean))];
  const emails = new Map<string, string | null>();
  if (!wanted.length) {
    return { emails, limit: { pages_scanned: 0, per_page: AUTH_SCAN_PER_PAGE, max_pages: AUTH_SCAN_MAX_PAGES, truncated: false, unresolved: 0 } };
  }
  const { found, pagesScanned, truncated } = await scanAuthUsers(
    (map) => wanted.every((id) => map.has(id)),
  );
  const missing: string[] = [];
  for (const id of wanted) {
    const u = found.get(id);
    if (u) emails.set(id, u.email || null);
    else missing.push(id);
  }
  for (const id of missing.slice(0, EMAIL_LOOKUP_CAP)) {
    const { data, error } = await admin.auth.admin.getUserById(id);
    emails.set(id, !error && data?.user ? (data.user.email || null) : null);
  }
  for (const id of missing.slice(EMAIL_LOOKUP_CAP)) emails.set(id, null);
  const unresolved = wanted.filter((id) => !emails.get(id)).length;
  return {
    emails,
    limit: {
      pages_scanned: pagesScanned,
      per_page: AUTH_SCAN_PER_PAGE,
      max_pages: AUTH_SCAN_MAX_PAGES,
      truncated,
      unresolved,
    },
  };
}

// Membros do inventário com e-mail resolvido e o dono marcado/incluído.
// O dono pode não ter linha em members: nesse caso entra como registro
// sintético protegido (source: "owner"), para o painel mostrar quem é.
async function membersWithOwner(db: any, ownerUser: any) {
  const { data, error } = await db.from("members")
    .select("user_id,role,is_active,created_at").order("created_at", { ascending: true });
  if (error) throw error;
  const rows = data || [];
  const { emails, limit } = await resolveEmails(rows.map((r: any) => r.user_id));
  const ownerEmail = normEmail(Deno.env.get("INVENTORY_OWNER_EMAIL"));
  const members = rows.map((r: any) => {
    const email = emails.get(r.user_id) || null;
    const isOwner = r.user_id === ownerUser.id || (Boolean(ownerEmail) && normEmail(email) === ownerEmail);
    return {
      user_id: r.user_id,
      email,
      role: r.role,
      is_active: Boolean(r.is_active),
      created_at: r.created_at || null,
      is_owner: isOwner,
      source: "members",
    };
  });
  if (!members.some((m: any) => m.is_owner)) {
    members.unshift({
      user_id: ownerUser.id,
      email: ownerUser.email || null,
      role: "admin",
      is_active: true,
      created_at: null,
      is_owner: true,
      source: "owner",
    });
  }
  return { members, limit };
}

// Registra ação do painel em history. Melhor esforço declarado: falha não
// desfaz a ação, mas volta history_recorded:false e fica no log.
async function logAdmin(db: any, ownerUser: any, action: string, details: Record<string, unknown>) {
  const { error } = await db.from("history").insert({
    software_id: null, actor_id: ownerUser.id, action, details,
  });
  if (error) {
    console.error("inventory-api: falha ao registrar history", action, error.message);
    return false;
  }
  return true;
}

async function countRows(db: any, table: string, apply?: (q: any) => any) {
  let q = db.from(table).select("*", { count: "exact", head: true }); // members não tem coluna id
  if (apply) q = apply(q);
  const { count, error } = await q;
  if (error) throw error;
  return count || 0;
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders(req) });
  try {
    const token = req.headers.get("Authorization")?.replace(/^Bearer\s+/i, "");
    if (!token) return json(req, { error: "Autenticação obrigatória." }, 401);
    const authClient = createClient(url, anonKey, { auth: { persistSession: false } });
    const { data: authData, error: authError } = await authClient.auth.getUser(token);
    if (authError || !authData.user) return json(req, { error: "Sessão inválida ou expirada." }, 401);
    const user = authData.user;
    // Dono: e-mail configurado em variável de ambiente + e-mail confirmado.
    // Sem INVENTORY_OWNER_EMAIL, ninguém é dono (falha fechada).
    const ownerEmail = normEmail(Deno.env.get("INVENTORY_OWNER_EMAIL"));
    const isInventoryOwner = Boolean(ownerEmail)
      && normEmail(user.email) === ownerEmail
      && Boolean(user.email_confirmed_at);
    let access: any;
    if (isInventoryOwner) {
      access = { allowed: true, access_level: "admin", plan_code: "administrador", expires_at: null };
    } else {
      const userClient = createClient(url, anonKey, {
        auth: { persistSession: false },
        global: { headers: { Authorization: "Bearer " + token } },
      });
      const { data: accessData, error: accessError } = await userClient.rpc("plv_get_app_access", { p_app_id: APP_ID });
      if (accessError) {
        console.error("inventory-api: plv_get_app_access falhou", accessError.message);
        return json(req, { error: "Não foi possível validar a licença." }, 403);
      }
      access = accessData || { allowed: false, access_level: "none" };
      if (!access.allowed) return json(req, { error: "Aplicativo indisponível para esta conta." }, 403);
    }
    let member: any;
    if (isInventoryOwner) {
      member = { role: "admin", is_active: true };
    } else {
      const { data: memberData, error: memberError } = await admin.schema("inventory").from("members")
        .select("role,is_active").eq("user_id", user.id).maybeSingle();
      if (memberError) throw memberError;
      if (!memberData || !memberData.is_active) {
        return json(req, { error: "Conta sem acesso ao inventário compartilhado." }, 403);
      }
      member = memberData;
    }
    const body = req.method === "GET"
      ? Object.fromEntries(new URL(req.url).searchParams)
      : await req.json();
    const action = String(body.action || "list");
    const db = admin.schema("inventory");
    const full = ["full", "admin"].includes(access.access_level);

    if (!READ_ACTIONS.has(action) && !WRITE_ACTIONS.has(action)
      && !DESTRUCTIVE_ACTIONS.has(action) && !ADMIN_ACTIONS.has(action)
      && !["archive", "unarchive"].includes(action)) {
      return json(req, { error: "Ação não reconhecida." }, 400);
    }
    // Painel administrativo: só o dono verificado no servidor.
    if (ADMIN_ACTIONS.has(action) && !isInventoryOwner) {
      return json(req, { error: "Esta operação é exclusiva da conta administradora do inventário." }, 403);
    }
    if (LICENSE_REQUIRED_ACTIONS.has(action) && !full) {
      return json(req, {
        error: WRITE_ACTIONS.has(action)
          ? "Sua licença venceu. Consulta e downloads continuam disponíveis; renove para cadastrar ou atualizar softwares, arquivos e versões."
          : "Sua licença venceu. Consulta e downloads continuam disponíveis; arquivar, enviar à Lixeira, restaurar e excluir permanentemente exigem licença ativa.",
        access,
      }, 403);
    }
    if (!READ_ACTIONS.has(action) && !ADMIN_ACTIONS.has(action) && member.role !== "admin") {
      return json(req, { error: "Esta operação exige perfil administrador." }, 403);
    }

    // ---------- Ações atuais (contrato e respostas preservados) ----------
    if (action === "list") {
      const { data, error } = await db.from("softwares").select("*,software_versions(*),software_files(*)")
        .is("archived_at", null).is("deleted_at", null).order("updated_at", { ascending: false });
      if (error) throw error;
      return json(req, { items: data || [], role: member.role, access });
    }
    if (action === "create") {
      const name = String(body.name || "").trim();
      if (!name) return json(req, { error: "Informe o nome do software." }, 400);
      const { data: item, error } = await db.from("softwares").insert({
        name, description: String(body.description || ""), category: String(body.category || "Não categorizado"),
        platform: body.platform || null, current_version: body.version || null,
        tags: Array.isArray(body.tags) ? body.tags.map(String).slice(0, 30) : [], created_by: user.id,
      }).select().single();
      if (error) throw error;
      let initial_version = null;
      if (body.version) {
        const { data: v, error: ve } = await db.from("software_versions").insert({
          software_id: item.id, version: String(body.version), release_notes: String(body.release_notes || ""), created_by: user.id,
        }).select().single();
        if (ve) throw ve;
        initial_version = v;
      }
      await db.from("history").insert({ software_id: item.id, actor_id: user.id, action: "software_created", details: { name } });
      return json(req, { item: { ...item, initial_version }, access }, 201);
    }
    if (action === "update") {
      const id = String(body.id || ""), name = String(body.name || "").trim();
      if (!id || !name) return json(req, { error: "ID e nome são obrigatórios." }, 400);
      const { data: item, error } = await db.from("softwares").update({
        name, description: String(body.description || ""), category: String(body.category || "Não categorizado"),
        platform: body.platform || null, tags: Array.isArray(body.tags) ? body.tags.map(String).slice(0, 30) : [],
        updated_at: new Date().toISOString(),
      }).eq("id", id).is("deleted_at", null).select().single();
      if (error) throw error;
      await db.from("history").insert({ software_id: id, actor_id: user.id, action: "software_updated", details: { name } });
      return json(req, { item, access });
    }
    if (action === "add-version") {
      const id = String(body.software_id || ""), version = String(body.version || "").trim();
      if (!id || !version) return json(req, { error: "Software e versão são obrigatórios." }, 400);
      const { data: v, error } = await db.from("software_versions").insert({
        software_id: id, version, release_notes: String(body.release_notes || ""), created_by: user.id,
      }).select().single();
      if (error) throw error;
      const { error: ue } = await db.from("softwares").update({ current_version: version, updated_at: new Date().toISOString() })
        .eq("id", id).is("deleted_at", null);
      if (ue) throw ue;
      await db.from("history").insert({ software_id: id, actor_id: user.id, action: "version_created", details: { version } });
      return json(req, { version: v, access }, 201);
    }
    if (action === "prepare-upload") {
      const softwareId = String(body.software_id || ""), fileName = cleanName(String(body.file_name || "arquivo"));
      const size = Number(body.size_bytes || 0);
      if (!softwareId || size <= 0 || size > MAX_FILE_BYTES) {
        return json(req, { error: "Arquivo inválido. Limite: 250 MB." }, 400);
      }
      if (!ALLOWED_EXTENSIONS.has(fileExtension(fileName))) {
        return json(req, { error: "Formato não aceito. Envie somente pacotes e instaladores de software (zip, 7z, msi, exe, apk, iso, deb, rpm, dmg e afins)." }, 400);
      }
      const { data: software, error: se } = await db.from("softwares").select("id").eq("id", softwareId).is("deleted_at", null).maybeSingle();
      if (se) throw se;
      if (!software) return json(req, { error: "Software não encontrado." }, 404);
      const path = softwareId + "/" + crypto.randomUUID() + "-" + fileName;
      const { data, error } = await admin.storage.from(BUCKET).createSignedUploadUrl(path);
      if (error) throw error;
      return json(req, { path, token: data.token, bucket: BUCKET, access });
    }
    if (action === "register-upload") {
      const softwareId = String(body.software_id || ""), versionId = body.version_id || null;
      const objectPath = String(body.path || "");
      const originalName = cleanName(String(body.file_name || ""));
      if (!softwareId || !objectPath || !body.file_name) {
        return json(req, { error: "Dados do arquivo incompletos." }, 400);
      }
      if (!ALLOWED_EXTENSIONS.has(fileExtension(originalName))) {
        return json(req, { error: "Formato não aceito. Envie somente pacotes e instaladores de software (zip, 7z, msi, exe, apk, iso, deb, rpm, dmg e afins)." }, 400);
      }
      const { data: software, error: se } = await db.from("softwares").select("id").eq("id", softwareId).is("deleted_at", null).maybeSingle();
      if (se) throw se;
      if (!software || !objectPath.startsWith(softwareId + "/")) {
        return json(req, { error: "Caminho não pertence ao software." }, 403);
      }
      const objectName = objectPath.slice(softwareId.length + 1);
      if (!objectName || objectName.includes("/")) {
        return json(req, { error: "Caminho não pertence ao software." }, 403);
      }
      if (versionId) {
        const { data: v, error: ve } = await db.from("software_versions").select("id").eq("id", versionId).eq("software_id", softwareId).maybeSingle();
        if (ve) throw ve;
        if (!v) return json(req, { error: "Versão não pertence a este software." }, 400);
      }
      // Mesmo objeto não é registrado duas vezes.
      const { data: existing, error: ee } = await db.from("software_files")
        .select("id").eq("object_path", objectPath).maybeSingle();
      if (ee) throw ee;
      if (existing) return json(req, { error: "Este arquivo já foi registrado no inventário." }, 409);
      // O objeto precisa existir de fato no storage; o tamanho gravado é o
      // tamanho real do objeto, não o declarado pelo cliente.
      const { data: listed, error: le } = await admin.storage.from(BUCKET)
        .list(softwareId, { limit: 1000, search: objectName });
      if (le) throw le;
      const object = (listed || []).find((o: any) => o.name === objectName);
      if (!object) {
        return json(req, { error: "O arquivo não foi encontrado no armazenamento. Envie o arquivo novamente." }, 400);
      }
      const realSize = Number(object.metadata?.size ?? object.metadata?.contentLength ?? NaN);
      if (!Number.isFinite(realSize) || realSize <= 0) {
        return json(req, { error: "Não foi possível confirmar o tamanho do arquivo no armazenamento. Envie o arquivo novamente." }, 400);
      }
      if (realSize > MAX_FILE_BYTES) {
        return json(req, { error: "Arquivo inválido. Limite: 250 MB." }, 400);
      }
      const { data: file, error } = await db.from("software_files").insert({
        software_id: softwareId, version_id: versionId, bucket_id: BUCKET, object_path: objectPath,
        original_name: originalName,
        mime_type: object.metadata?.mimetype || body.mime_type || "application/octet-stream",
        size_bytes: realSize, checksum_sha256: body.checksum_sha256 || null, uploaded_by: user.id,
      }).select().single();
      if (error) throw error;
      await db.from("history").insert({ software_id: softwareId, actor_id: user.id, action: "file_uploaded", details: { file: file.original_name, bytes: file.size_bytes } });
      return json(req, { file, access }, 201);
    }
    if (action === "download") {
      // Arquivo na lixeira não baixa.
      const { data: file, error } = await db.from("software_files").select("*")
        .eq("id", body.file_id).is("deleted_at", null).maybeSingle();
      if (error) throw error;
      if (!file) return json(req, { error: "Arquivo não encontrado." }, 404);
      const { data, error: se } = await admin.storage.from(file.bucket_id || BUCKET)
        .createSignedUrl(file.object_path, 300, { download: file.original_name });
      if (se) throw se;
      return json(req, { url: data.signedUrl, expires_in: 300, access });
    }
    if (action === "history") {
      const { data, error } = await db.from("history").select("*").eq("software_id", body.software_id)
        .order("created_at", { ascending: false }).limit(200);
      if (error) throw error;
      return json(req, { events: data || [], access });
    }
    if (action === "archive" || action === "unarchive") {
      const id = String(body.id || "");
      const { error } = await db.from("softwares").update({
        archived_at: action === "archive" ? new Date().toISOString() : null,
        updated_at: new Date().toISOString(),
      }).eq("id", id).is("deleted_at", null);
      if (error) throw error;
      await db.from("history").insert({ software_id: id, actor_id: user.id, action: action === "archive" ? "software_archived" : "software_restored", details: {} });
      return json(req, { ok: true, access });
    }
    if (action === "trash-software") {
      const id = String(body.id || ""), now = new Date(), purge = new Date(now.getTime() + 30 * 86400000).toISOString();
      const { data: sw, error } = await db.from("softwares").select("id,name").eq("id", id).is("deleted_at", null).maybeSingle();
      if (error) throw error;
      if (!sw) return json(req, { error: "Software não encontrado." }, 404);
      const { error: fe } = await db.from("software_files").update({ deleted_at: now.toISOString(), purge_at: purge, deleted_by: user.id }).eq("software_id", id).is("deleted_at", null);
      if (fe) throw fe;
      const { error: se } = await db.from("softwares").update({ deleted_at: now.toISOString(), purge_at: purge, deleted_by: user.id }).eq("id", id);
      if (se) throw se;
      await db.from("history").insert({ software_id: id, actor_id: user.id, action: "software_trashed", details: { name: sw.name, purge_at: purge } });
      return json(req, { ok: true, purge_at: purge });
    }
    if (action === "trash-file") {
      const now = new Date(), purge = new Date(now.getTime() + 30 * 86400000).toISOString();
      const { data: f, error } = await db.from("software_files").update({ deleted_at: now.toISOString(), purge_at: purge, deleted_by: user.id })
        .eq("id", body.file_id).is("deleted_at", null).select().maybeSingle();
      if (error) throw error;
      if (!f) return json(req, { error: "Arquivo não encontrado." }, 404);
      await db.from("history").insert({ software_id: f.software_id, actor_id: user.id, action: "file_trashed", details: { file: f.original_name, purge_at: purge } });
      return json(req, { ok: true, purge_at: purge });
    }
    if (action === "trash-list") {
      const [sw, fl] = await Promise.all([
        db.from("softwares").select("id,name,deleted_at,purge_at").not("deleted_at", "is", null).order("deleted_at", { ascending: false }),
        db.from("software_files").select("id,original_name,software_id,deleted_at,purge_at").not("deleted_at", "is", null).order("deleted_at", { ascending: false }),
      ]);
      if (sw.error) throw sw.error;
      if (fl.error) throw fl.error;
      const items = [
        ...(sw.data || []).map((x: any) => ({ ...x, kind: "software" })),
        ...(fl.data || []).map((x: any) => ({ ...x, name: x.original_name, kind: "file" })),
      ];
      return json(req, { items, access });
    }
    if (action === "restore-trash") {
      const id = String(body.id || ""), kind = String(body.kind || "");
      if (kind === "software") {
        const { data: sw, error } = await db.from("softwares").update({ deleted_at: null, purge_at: null, deleted_by: null, archived_at: null, updated_at: new Date().toISOString() })
          .eq("id", id).not("deleted_at", "is", null).select().maybeSingle();
        if (error) throw error;
        if (!sw) return json(req, { error: "Software não encontrado na Lixeira." }, 404);
        await db.from("software_files").update({ deleted_at: null, purge_at: null, deleted_by: null }).eq("software_id", id);
        await db.from("history").insert({ software_id: id, actor_id: user.id, action: "software_restored_from_trash", details: {} });
      } else if (kind === "file") {
        const { data: f, error } = await db.from("software_files").update({ deleted_at: null, purge_at: null, deleted_by: null })
          .eq("id", id).not("deleted_at", "is", null).select().maybeSingle();
        if (error) throw error;
        if (!f) return json(req, { error: "Arquivo não encontrado na Lixeira." }, 404);
        await db.from("history").insert({ software_id: f.software_id, actor_id: user.id, action: "file_restored_from_trash", details: { file: f.original_name } });
      } else return json(req, { error: "Tipo de item inválido." }, 400);
      return json(req, { ok: true });
    }
    if (action === "purge-trash") {
      const id = String(body.id || ""), kind = String(body.kind || "");
      if (kind === "file") {
        const { data: f, error } = await db.from("software_files").select("*").eq("id", id).not("deleted_at", "is", null).maybeSingle();
        if (error) throw error;
        if (!f) return json(req, { error: "Arquivo não encontrado na Lixeira." }, 404);
        if (!f.purge_at || new Date(f.purge_at) > new Date()) return json(req, { error: "A retenção de 30 dias ainda não terminou." }, 409);
        const { error: re } = await admin.storage.from(f.bucket_id || BUCKET).remove([f.object_path]);
        if (re) throw re;
        const { error: de } = await db.from("software_files").delete().eq("id", id);
        if (de) throw de;
        await db.from("history").insert({ software_id: f.software_id, actor_id: user.id, action: "file_permanently_deleted", details: { file: f.original_name } });
      } else if (kind === "software") {
        const { data: sw, error } = await db.from("softwares").select("id,purge_at").eq("id", id).not("deleted_at", "is", null).maybeSingle();
        if (error) throw error;
        if (!sw) return json(req, { error: "Software não encontrado na Lixeira." }, 404);
        if (!sw.purge_at || new Date(sw.purge_at) > new Date()) return json(req, { error: "A retenção de 30 dias ainda não terminou." }, 409);
        const { data: files, error: fe } = await db.from("software_files").select("id,object_path,bucket_id").eq("software_id", id);
        if (fe) throw fe;
        for (const f of files || []) {
          const { error: re } = await admin.storage.from(f.bucket_id || BUCKET).remove([f.object_path]);
          if (re) throw re;
        }
        await db.from("software_files").delete().eq("software_id", id);
        await db.from("software_versions").delete().eq("software_id", id);
        await db.from("history").insert({ software_id: id, actor_id: user.id, action: "software_permanently_deleted", details: {} });
        const { error: de } = await db.from("softwares").delete().eq("id", id);
        if (de) throw de;
      } else return json(req, { error: "Tipo de item inválido." }, 400);
      return json(req, { ok: true });
    }

    // ---------- Painel administrativo (somente dono) ----------
    if (action === "admin-overview") {
      const nowIso = new Date().toISOString();
      const [
        swTotal, swActive, swArchived, swTrashed,
        filesTotal, filesActive, filesTrashed, versionsTotal,
        membersTotal, membersActive, purgeDueSw, purgeDueFiles,
      ] = await Promise.all([
        countRows(db, "softwares"),
        countRows(db, "softwares", (q) => q.is("deleted_at", null).is("archived_at", null)),
        countRows(db, "softwares", (q) => q.is("deleted_at", null).not("archived_at", "is", null)),
        countRows(db, "softwares", (q) => q.not("deleted_at", "is", null)),
        countRows(db, "software_files"),
        countRows(db, "software_files", (q) => q.is("deleted_at", null)),
        countRows(db, "software_files", (q) => q.not("deleted_at", "is", null)),
        countRows(db, "software_versions"),
        countRows(db, "members"),
        countRows(db, "members", (q) => q.eq("is_active", true)),
        countRows(db, "softwares", (q) => q.not("deleted_at", "is", null).lte("purge_at", nowIso)),
        countRows(db, "software_files", (q) => q.not("deleted_at", "is", null).lte("purge_at", nowIso)),
      ]);
      // Espaço: soma dos tamanhos registrados (teto declarado de leitura).
      const SIZE_SCAN_LIMIT = 10000;
      const { data: sizeRows, error: sizeError } = await db.from("software_files")
        .select("size_bytes,deleted_at").limit(SIZE_SCAN_LIMIT);
      if (sizeError) throw sizeError;
      let totalBytes = 0, activeBytes = 0, trashedBytes = 0;
      for (const r of sizeRows || []) {
        const bytes = Number(r.size_bytes) || 0;
        totalBytes += bytes;
        if (r.deleted_at) trashedBytes += bytes;
        else activeBytes += bytes;
      }
      const [trashSw, trashFiles] = await Promise.all([
        db.from("softwares").select("id,name,deleted_at,purge_at").not("deleted_at", "is", null)
          .order("purge_at", { ascending: true }).limit(10),
        db.from("software_files").select("id,original_name,software_id,deleted_at,purge_at").not("deleted_at", "is", null)
          .order("purge_at", { ascending: true }).limit(10),
      ]);
      if (trashSw.error) throw trashSw.error;
      if (trashFiles.error) throw trashFiles.error;
      const upcoming = [
        ...(trashSw.data || []).map((x: any) => ({ id: x.id, kind: "software", name: x.name, deleted_at: x.deleted_at, purge_at: x.purge_at })),
        ...(trashFiles.data || []).map((x: any) => ({ id: x.id, kind: "file", name: x.original_name, deleted_at: x.deleted_at, purge_at: x.purge_at })),
      ].sort((a, b) => String(a.purge_at || "").localeCompare(String(b.purge_at || ""))).slice(0, 10);
      const history_recorded = await logAdmin(db, user, "admin_overview_viewed", {});
      return json(req, {
        overview: {
          softwares: { total: swTotal, active: swActive, archived: swArchived, trashed: swTrashed },
          files: {
            total: filesTotal, active: filesActive, trashed: filesTrashed,
            total_bytes: totalBytes, active_bytes: activeBytes, trashed_bytes: trashedBytes,
            size_scan_limit: SIZE_SCAN_LIMIT,
            size_scan_truncated: (sizeRows || []).length >= SIZE_SCAN_LIMIT,
          },
          versions: { total: versionsTotal },
          members: { total: membersTotal, active: membersActive, inactive: membersTotal - membersActive },
          trash: {
            items: swTrashed + filesTrashed,
            purge_due: purgeDueSw + purgeDueFiles,
            next_purge_at: upcoming[0]?.purge_at || null,
            upcoming,
          },
        },
        history_recorded,
        access,
      });
    }
    if (action === "admin-members") {
      const { members, limit } = await membersWithOwner(db, user);
      const history_recorded = await logAdmin(db, user, "admin_members_viewed", { members: members.length });
      return json(req, { members, limit, history_recorded, access });
    }
    if (action === "admin-member-add") {
      const email = normEmail(body.email);
      // Papel padrão nunca é admin: sem papel informado, entra como viewer.
      const role = String(body.role || "viewer").trim().toLowerCase();
      if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        return json(req, { error: "Informe um e-mail válido." }, 400);
      }
      if (!MEMBER_ROLES.has(role)) {
        return json(req, { error: "Papel inválido. Use viewer, member ou admin." }, 400);
      }
      if (ownerEmail && email === ownerEmail) {
        return json(req, { error: "Esta é a conta administradora do inventário; ela já tem acesso total e não entra como membro comum." }, 409);
      }
      const { found, truncated } = await scanAuthUsers(
        (map) => [...map.values()].some((u) => normEmail(u.email) === email),
      );
      const target = [...found.values()].find((u) => normEmail(u.email) === email);
      if (!target) {
        return json(req, {
          error: "Conta não encontrada. Peça para a pessoa entrar uma vez com Google no Inventory e tente de novo.",
          auth_scan_truncated: truncated,
        }, 404);
      }
      const { data: existing, error: ee } = await db.from("members")
        .select("user_id,role,is_active").eq("user_id", target.id).maybeSingle();
      if (ee) throw ee;
      if (existing) {
        return json(req, { error: "Esta conta já é membro do inventário. Altere o papel ou reative o acesso na lista de membros." }, 409);
      }
      const { data: inserted, error } = await db.from("members")
        .insert({ user_id: target.id, role, is_active: true })
        .select("user_id,role,is_active,created_at").single();
      if (error) throw error;
      const history_recorded = await logAdmin(db, user, "admin_member_added", {
        target_user_id: target.id, email, role,
      });
      return json(req, {
        member: { ...inserted, email: target.email || email, is_owner: false, source: "members" },
        history_recorded,
        access,
      }, 201);
    }
    if (action === "admin-member-role" || action === "admin-member-active" || action === "admin-member-remove") {
      const targetId = String(body.user_id || body.member_user_id || "").trim();
      if (!targetId) return json(req, { error: "Informe o membro." }, 400);
      // Proteção do dono: nunca remover, desativar ou rebaixar a conta dona.
      if (targetId === user.id) {
        return json(req, { error: "A conta administradora do inventário não pode ser removida, desativada nem ter o papel alterado pelo painel." }, 403);
      }
      const { data: target, error: te } = await db.from("members")
        .select("user_id,role,is_active,created_at").eq("user_id", targetId).maybeSingle();
      if (te) throw te;
      if (!target) return json(req, { error: "Membro não encontrado." }, 404);
      const { data: targetAuth } = await admin.auth.admin.getUserById(targetId);
      const targetEmail = targetAuth?.user?.email || null;
      if (ownerEmail && normEmail(targetEmail) === ownerEmail) {
        return json(req, { error: "A conta administradora do inventário não pode ser removida, desativada nem ter o papel alterado pelo painel." }, 403);
      }
      if (action === "admin-member-role") {
        const role = String(body.role || "").trim().toLowerCase();
        if (!MEMBER_ROLES.has(role)) {
          return json(req, { error: "Papel inválido. Use viewer, member ou admin." }, 400);
        }
        const { data: updated, error } = await db.from("members")
          .update({ role }).eq("user_id", targetId)
          .select("user_id,role,is_active,created_at").single();
        if (error) throw error;
        const history_recorded = await logAdmin(db, user, "admin_member_role_changed", {
          target_user_id: targetId, email: targetEmail, from_role: target.role, to_role: role,
        });
        return json(req, {
          member: { ...updated, email: targetEmail, is_owner: false, source: "members" },
          history_recorded, access,
        });
      }
      if (action === "admin-member-active") {
        if (typeof body.is_active !== "boolean") {
          return json(req, { error: "Informe se o membro fica ativo ou inativo." }, 400);
        }
        const { data: updated, error } = await db.from("members")
          .update({ is_active: body.is_active }).eq("user_id", targetId)
          .select("user_id,role,is_active,created_at").single();
        if (error) throw error;
        const history_recorded = await logAdmin(db, user, body.is_active ? "admin_member_activated" : "admin_member_deactivated", {
          target_user_id: targetId, email: targetEmail,
        });
        return json(req, {
          member: { ...updated, email: targetEmail, is_owner: false, source: "members" },
          history_recorded, access,
        });
      }
      const { error } = await db.from("members").delete().eq("user_id", targetId);
      if (error) throw error;
      const history_recorded = await logAdmin(db, user, "admin_member_removed", {
        target_user_id: targetId, email: targetEmail, role: target.role,
      });
      return json(req, { ok: true, removed_user_id: targetId, history_recorded, access });
    }
    if (action === "admin-history") {
      const limit = Math.min(200, Math.max(1, Number(body.limit || 50) || 50));
      const { data, error } = await db.from("history").select("*")
        .order("created_at", { ascending: false }).limit(limit);
      if (error) throw error;
      const events = data || [];
      const { emails, limit: emailLimit } = await resolveEmails(events.map((e: any) => e.actor_id));
      const enriched = events.map((e: any) => ({
        ...e,
        actor_email: e.actor_id ? (emails.get(e.actor_id) || null) : null,
      }));
      // Registra depois da consulta: esta leitura aparece na próxima abertura.
      const history_recorded = await logAdmin(db, user, "admin_history_viewed", { limit });
      return json(req, {
        events: enriched,
        limit: { events_limit: limit, email_lookup: emailLimit },
        history_recorded,
        access,
      });
    }
    if (action === "admin-licenses") {
      // Somente leitura da fonte de verdade do portal: public.plv_app_licenses
      // filtrada por este aplicativo. Conceder/revogar é no portal, não aqui.
      // Seleciona só o necessário para exibir; nada de dados de pedido.
      const LICENSE_LIMIT = 200;
      const EXPIRED_WINDOW_DAYS = 90;
      const cutoff = new Date(Date.now() - EXPIRED_WINDOW_DAYS * 86400000).toISOString();
      const { data: rows, error } = await admin.schema("public").from("plv_app_licenses")
        .select("user_id,plan_code,starts_at,expires_at,status")
        .eq("app_id", APP_ID)
        .or(`expires_at.is.null,expires_at.gte.${cutoff}`)
        .order("expires_at", { ascending: false, nullsFirst: false })
        .limit(LICENSE_LIMIT);
      if (error) {
        console.error("inventory-api: leitura de plv_app_licenses falhou", error.message);
        return json(req, {
          error: "Não foi possível ler as licenças do portal (tabela plv_app_licenses). Confira se a tabela e as colunas conferem com a exportação do backend.",
        }, 500);
      }
      const licenseRows = rows || [];
      const { emails, limit: emailLimit } = await resolveEmails(licenseRows.map((r: any) => r.user_id));
      const now = Date.now();
      const licenses = licenseRows.map((r: any) => {
        const starts = r.starts_at ? new Date(r.starts_at).getTime() : null;
        const expires = r.expires_at ? new Date(r.expires_at).getTime() : null;
        const status = expires !== null && expires <= now
          ? "vencida"
          : starts !== null && starts > now
            ? "agendada"
            : "ativa";
        return {
          user_id: r.user_id,
          email: emails.get(r.user_id) || null,
          plan_code: r.plan_code || null,
          starts_at: r.starts_at || null,
          expires_at: r.expires_at || null,
          status,
          license_status: r.status || null,
        };
      });
      const history_recorded = await logAdmin(db, user, "admin_licenses_viewed", {
        licenses: licenses.length,
        ativas: licenses.filter((l: any) => l.status === "ativa").length,
        vencidas: licenses.filter((l: any) => l.status === "vencida").length,
        agendadas: licenses.filter((l: any) => l.status === "agendada").length,
      });
      return json(req, {
        licenses,
        limit: {
          max_licenses: LICENSE_LIMIT,
          expired_window_days: EXPIRED_WINDOW_DAYS,
          truncated: licenseRows.length >= LICENSE_LIMIT,
          email_lookup: emailLimit,
        },
        readonly: true,
        history_recorded,
        access,
      });
    }

    return json(req, { error: "Ação não reconhecida." }, 400);
  } catch (e) {
    // Detalhe só no log da função; ao cliente, mensagem genérica.
    console.error("inventory-api: erro interno", e instanceof Error ? e.message : String(e));
    return json(req, { error: "Erro interno. Tente novamente em instantes; se persistir, avise o suporte." }, 500);
  }
});
