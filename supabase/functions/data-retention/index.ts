import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const protectedRoles = new Set([
  "admin",
  "administrador",
  "institutional",
  "institucional",
  "municipal",
  "prefeitura",
  "ong",
  "operator",
  "operacional",
  "staff",
  "test",
  "teste"
]);

function subtractCalendarMonths(date: Date, months: number): Date {
  const result = new Date(date);
  const originalDay = result.getUTCDate();
  result.setUTCDate(1);
  result.setUTCMonth(result.getUTCMonth() - months);
  const lastDay = new Date(Date.UTC(
    result.getUTCFullYear(),
    result.getUTCMonth() + 1,
    0
  )).getUTCDate();
  result.setUTCDate(Math.min(originalDay, lastDay));
  return result;
}

function getReportPhotoPath(photoUrl: string | null, projectUrl: string): string | null {
  if (!photoUrl) return null;

  try {
    const url = new URL(photoUrl);
    if (url.origin !== new URL(projectUrl).origin) return null;
    const marker = "/storage/v1/object/public/report-photos/";
    const markerIndex = url.pathname.indexOf(marker);
    if (markerIndex < 0) return null;
    return decodeURIComponent(url.pathname.slice(markerIndex + marker.length));
  } catch {
    return null;
  }
}

async function archiveExpiredResolvedReports(
  client: ReturnType<typeof createClient>,
  now: Date,
  projectUrl: string
) {
  const cutoff = subtractCalendarMonths(now, 1).toISOString();
  const pageSize = 100;
  let archivedCount = 0;
  let removedPhotoCount = 0;

  while (true) {
    const { data: reports, error: readError } = await client
      .from("reports")
      .select("id")
      .eq("status", "Resolvido")
      .lte("resolved_at", cutoff)
      .is("archived_at", null)
      .order("id", { ascending: true })
      .range(0, pageSize - 1);

    if (readError) throw readError;
    if (!reports?.length) break;

    const ids = reports.map((report) => report.id);
    const { data: archived, error: archiveError } = await client
      .from("reports")
      .update({ archived_at: now.toISOString() })
      .in("id", ids)
      .eq("status", "Resolvido")
      .lte("resolved_at", cutoff)
      .is("archived_at", null)
      .select("id");

    if (archiveError) throw archiveError;
    if (!archived?.length) break;
    archivedCount += archived.length;
  }

  while (true) {
    const { data: reports, error: readError } = await client
      .from("reports")
      .select("id, photo_url")
      .not("archived_at", "is", null)
      .not("photo_url", "is", null)
      .order("id", { ascending: true })
      .range(0, pageSize - 1);

    if (readError) throw readError;
    if (!reports?.length) break;

    const photoPaths = [...new Set(
      reports
        .map((report) => getReportPhotoPath(report.photo_url, projectUrl))
        .filter((path): path is string => !!path)
    )];

    for (let index = 0; index < photoPaths.length; index += 100) {
      const { error } = await client.storage
        .from("report-photos")
        .remove(photoPaths.slice(index, index + 100));
      if (error) throw error;
    }

    const { data: clearedPhotos, error: clearError } = await client
      .from("reports")
      .update({ photo_url: null })
      .in("id", reports.map((report) => report.id))
      .not("archived_at", "is", null)
      .not("photo_url", "is", null)
      .select("id");

    if (clearError) throw clearError;
    if (!clearedPhotos?.length) throw new Error("A limpeza das fotos arquivadas não avançou.");
    removedPhotoCount += clearedPhotos.length;
  }

  return { archived: archivedCount, removedPhotos: removedPhotoCount };
}

async function listInactiveUsers(client: ReturnType<typeof createClient>, cutoff: string) {
  const perPage = 1000;
  const inactiveUsers = [];

  for (let page = 1; ; page += 1) {
    const { data, error } = await client.auth.admin.listUsers({ page, perPage });
    if (error) throw error;
    const users = data.users || [];
    inactiveUsers.push(...users.filter((user) => {
      const lastLogin = user.last_sign_in_at || user.created_at;
      return !!lastLogin && lastLogin < cutoff;
    }));
    if (users.length < perPage) break;
  }

  return inactiveUsers;
}

async function deleteInactiveAccounts(client: ReturnType<typeof createClient>, now: Date) {
  const cutoff = subtractCalendarMonths(now, 12).toISOString();
  const candidates = await listInactiveUsers(client, cutoff);
  let deleted = 0;
  let failed = 0;

  for (let index = 0; index < candidates.length; index += 500) {
    const batch = candidates.slice(index, index + 500);
    const { data: profiles, error: profileError } = await client
      .from("profiles")
      .select("id, role")
      .in("id", batch.map((user) => user.id));

    if (profileError) throw profileError;
    const rolesByUser = new Map((profiles || []).map((profile) => [
      profile.id,
      String(profile.role || "").trim().toLowerCase()
    ]));

    for (const user of batch) {
      if (protectedRoles.has(rolesByUser.get(user.id) || "")) continue;

      try {
        const { data: avatarFiles, error: avatarListError } = await client.storage
          .from("profile-avatars")
          .list(user.id, { limit: 100 });
        if (avatarListError) throw avatarListError;

        const avatarPaths = (avatarFiles || []).map((file) => `${user.id}/${file.name}`);
        if (avatarPaths.length) {
          const { error: avatarRemoveError } = await client.storage
            .from("profile-avatars")
            .remove(avatarPaths);
          if (avatarRemoveError) throw avatarRemoveError;
        }

        const { error: deleteError } = await client.auth.admin.deleteUser(user.id);
        if (deleteError) throw deleteError;
        deleted += 1;
      } catch (error) {
        failed += 1;
        console.error("Falha ao remover uma conta inativa:", error);
      }
    }
  }

  return { deleted, failed };
}

function jsonResponse(body: unknown, status: number) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" }
  });
}

Deno.serve(async (request) => {
  if (request.method !== "POST") {
    return jsonResponse({ error: "Método não permitido." }, 405);
  }

  const projectUrl = Deno.env.get("SUPABASE_URL");
  const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  const functionSecret = Deno.env.get("RETENTION_FUNCTION_SECRET");
  if (!projectUrl || !serviceRoleKey || !functionSecret) {
    console.error("Variáveis obrigatórias da rotina de retenção não estão configuradas.");
    return jsonResponse({ error: "Rotina de retenção não configurada." }, 503);
  }
  if (request.headers.get("authorization") !== `Bearer ${functionSecret}`) {
    return jsonResponse({ error: "Não autorizado." }, 401);
  }

  try {
    const client = createClient(projectUrl, serviceRoleKey, {
      auth: { persistSession: false, autoRefreshToken: false }
    });
    const now = new Date();
    const archivedReports = await archiveExpiredResolvedReports(client, now, projectUrl);
    const deletedAccounts = await deleteInactiveAccounts(client, now);
    return jsonResponse({
      archivedResolvedReports: archivedReports.archived,
      removedReportPhotos: archivedReports.removedPhotos,
      deletedInactiveAccounts: deletedAccounts.deleted,
      failedInactiveAccounts: deletedAccounts.failed
    }, deletedAccounts.failed ? 207 : 200);
  } catch (error) {
    console.error("Falha na rotina de retenção:", error);
    return jsonResponse({ error: "A rotina de retenção falhou; consulte os logs do Supabase." }, 500);
  }
});
