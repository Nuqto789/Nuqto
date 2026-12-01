// Worker Nuqto — melayani aset statis + upload & hapus foto ke R2
const R2_PUBLIC_URL = "https://pub-ba64decb48ad4940bbb5c68f90bd597e.r2.dev";
const SUPA_URL = "https://xiszpsqmroynihbfijwa.supabase.co";
const SUPA_ANON = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6Inhpc3pwc3Ftcm95bmloYmZpandhIiwicm9sZSI6ImFub24iLCJpYXQiOjE3ODU2NjM1MjIsImV4cCI6MjEwMTIzOTUyMn0.Z9Qz5GWG8UWY47JhLvD7_4ym7rnpl5lyPWrQJCvPXR0";

// App Links Android (login Google di app kembali ke app lewat https://nuqto.my.id/app-login).
// Sidik jari SHA-256: [0] kunci App signing Google (Play Console → App integrity) — app dari Play Store,
// [1] kunci upload nuqto-upload.jks (dibaca dari Nuqto-v1.0.2-FINAL.aab), [2] kunci debug laptop (APK uji).
const ANDROID_PACKAGE = "id.my.nuqto.app";
const ANDROID_SHA256 = [
  "3F:16:96:D8:B8:DD:B3:DF:A9:AE:7E:46:C9:4B:B2:49:86:36:74:AF:19:B3:77:85:46:83:C2:9F:4C:F0:58:DC",   // App signing "In use" (quantum-ready, classical)
  // App signing lama (26 Agu 2026, 100% pemasangan) = sama dengan kunci upload di bawah
  "9C:4B:65:E9:40:13:24:43:68:45:05:D9:04:3E:F0:EE:B2:8E:9C:68:11:A2:D2:F6:E2:42:E3:96:A7:42:9A:17",
  "C8:93:4D:AB:A0:5F:89:85:EF:60:B8:A1:47:3A:11:6D:0D:E2:82:B2:C5:75:7E:D1:92:46:69:1B:15:17:7D:F7"
];

// Semua tabel yang bisa menyimpan photo_url — dipakai untuk memastikan foto sudah "yatim"
const PHOTO_TABLES = ["info_posts", "maqom_pins", "blacklist_pins", "razia_reports"];

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    // Digital Asset Links → Android memverifikasi App Link nuqto.my.id/app-login milik app Nuqto
    if (url.pathname === "/.well-known/assetlinks.json") {
      const body = [{
        relation: ["delegate_permission/common.handle_all_urls"],
        target: { namespace: "android_app", package_name: ANDROID_PACKAGE, sha256_cert_fingerprints: ANDROID_SHA256.filter(s => /^([0-9A-F]{2}:){31}[0-9A-F]{2}$/.test(s)) }
      }];
      return new Response(JSON.stringify(body), { headers: { "Content-Type": "application/json", "Cache-Control": "public, max-age=3600" } });
    }

    if (url.pathname === "/api/upload") {
      if (request.method === "OPTIONS") return new Response(null, { headers: corsHeaders() });
      if (request.method === "POST") return handleUpload(request, env);
      return new Response("Method not allowed", { status: 405, headers: corsHeaders() });
    }

    if (url.pathname === "/api/delete-photo") {
      if (request.method === "OPTIONS") return new Response(null, { headers: corsHeaders() });
      if (request.method === "POST") return handleDeletePhoto(request, env);
      return new Response("Method not allowed", { status: 405, headers: corsHeaders() });
    }

    return env.ASSETS.fetch(request);
  }
};

async function handleUpload(request, env) {
  try {
    const formData = await request.formData();
    const file = formData.get("photo");
    if (!file || typeof file === "string") return json({ error: "Tidak ada file foto" }, 400);
    if (!file.type || !file.type.startsWith("image/")) return json({ error: "File harus berupa gambar" }, 400);
    if (file.size > 8 * 1024 * 1024) return json({ error: "Ukuran foto maksimal 8MB" }, 400);

    const extMatch = /\.([a-zA-Z0-9]+)$/.exec(file.name || "");
    const ext = extMatch ? extMatch[1].toLowerCase() : "jpg";
    const key = `pins/${crypto.randomUUID()}.${ext}`;
    await env.PHOTOS.put(key, file.stream(), { httpMetadata: { contentType: file.type } });
    return json({ url: `${R2_PUBLIC_URL}/${key}` }, 200);
  } catch (err) {
    return json({ error: err.message || "Upload gagal" }, 500);
  }
}

async function handleDeletePhoto(request, env) {
  try {
    // Jalur pembersihan terjadwal (pg_cron): dipercaya lewat secret, lewati cek login.
    const purgeSecret = request.headers.get("X-Purge-Secret");
    const isPurge = purgeSecret && env.PURGE_SECRET && purgeSecret === env.PURGE_SECRET;

    if (!isPurge) {
      // Jalur normal (dari app) — wajib login, verifikasi JWT ke Supabase
      const auth = request.headers.get("Authorization") || "";
      const jwt = auth.replace(/^Bearer\s+/i, "").trim();
      if (!jwt) return json({ error: "Tidak berwenang" }, 401);
      const ures = await fetch(`${SUPA_URL}/auth/v1/user`, {
        headers: { Authorization: `Bearer ${jwt}`, apikey: SUPA_ANON }
      });
      if (!ures.ok) return json({ error: "Sesi tidak valid" }, 401);
    }

    // 2) Ambil & validasi URL foto → jadikan key R2
    const body = await request.json().catch(() => ({}));
    const photoUrl = ((body && body.url) || "").trim();
    if (!photoUrl.startsWith(R2_PUBLIC_URL + "/")) return json({ error: "URL tidak valid" }, 400);
    const key = decodeURIComponent(photoUrl.slice(R2_PUBLIC_URL.length + 1));
    if (!key.startsWith("pins/") || key.includes("..")) return json({ error: "Key tidak valid" }, 400);

    // 3) Pastikan foto sudah yatim — tak ada baris yang masih memakainya (cegah hapus foto yang dipakai)
    for (const t of PHOTO_TABLES) {
      const q = `${SUPA_URL}/rest/v1/${t}?select=id&photo_url=eq.${encodeURIComponent(photoUrl)}&limit=1`;
      const r = await fetch(q, { headers: { apikey: SUPA_ANON, Authorization: `Bearer ${SUPA_ANON}` } });
      if (r.ok) {
        const rows = await r.json();
        if (Array.isArray(rows) && rows.length) return json({ error: "Foto masih dipakai", skipped: true }, 409);
      }
    }

    // 4) Hapus objek dari R2
    await env.PHOTOS.delete(key);
    return json({ ok: true }, 200);
  } catch (err) {
    return json({ error: err.message || "Gagal hapus foto" }, 500);
  }
}

function json(obj, status) {
  return new Response(JSON.stringify(obj), { status, headers: corsHeaders() });
}

function corsHeaders() {
  return {
    "Content-Type": "application/json",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization"
  };
}
