const { spawn } = require("child_process");
const net = require("net");
const { Pool } = require("pg");
const { drizzle } = require("drizzle-orm/node-postgres");
const { migrate } = require("drizzle-orm/node-postgres/migrator");

const env = process.env;
const log = (msg) => console.log(`[railway-start] ${msg}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(fn, tries, what) {
  for (let i = 1; ; i++) {
    try { return await fn(); } catch (e) {
      if (i >= tries) throw new Error(`${what}: ${e.message}`);
      await sleep(2000);
    }
  }
}

// First boot: sign the admin up through Kan's own API on a side port, with
// sign-up switched on for that process only. Railway's healthcheck hits PORT,
// so the public URL isn't live until the real server starts. Kan's bootstrap
// starts its API as a second process, so this one runs in its own process group
// and the whole group is stopped: a leftover API would keep running unseen.
async function createAdmin() {
  const port = "3999";
  const base = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, ["/app/bootstrap.cjs"], {
    env: { ...env, PORT: port, API_PORT: "3998", HOSTNAME: "127.0.0.1", NEXT_PUBLIC_DISABLE_SIGN_UP: "false" },
    stdio: "ignore",
    detached: true,
  });
  try {
    await waitFor(() => fetch(`${base}/api/auth/ok`).then((r) => { if (!r.ok) throw new Error(r.status); }), 60, "temporary server");
    const r = await fetch(`${base}/api/auth/sign-up/email`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: env.NEXT_PUBLIC_BASE_URL },
      body: JSON.stringify({ email: env.KAN_ADMIN_EMAIL, password: env.KAN_ADMIN_PASSWORD, name: "Admin" }),
    });
    log(r.ok ? `admin ${env.KAN_ADMIN_EMAIL} created` : `admin sign-up failed: ${r.status} ${await r.text()}`);
  } finally {
    const gone = new Promise((r) => (child.exitCode !== null || child.signalCode !== null ? r() : child.once("exit", r)));
    try { process.kill(-child.pid, "SIGKILL"); } catch {}
    await gone;
  }
}

// Card attachments are uploaded straight from the browser with presigned URLs,
// so the bucket has to accept cross-origin PUTs from Kan's URL.
async function allowBrowserUploads() {
  const bucket = env.NEXT_PUBLIC_ATTACHMENTS_BUCKET_NAME;
  if (!bucket || !env.S3_ENDPOINT) return;
  const { S3Client, PutBucketCorsCommand } = require(require.resolve("@aws-sdk/client-s3", { paths: ["/app", "/app/apps/web"] }));
  const s3 = new S3Client({ region: env.S3_REGION || "us-east-1", endpoint: env.S3_ENDPOINT, forcePathStyle: env.S3_FORCE_PATH_STYLE === "true",
    credentials: { accessKeyId: env.S3_ACCESS_KEY_ID, secretAccessKey: env.S3_SECRET_ACCESS_KEY } });
  await s3.send(new PutBucketCorsCommand({
    Bucket: bucket,
    CORSConfiguration: { CORSRules: [{ AllowedOrigins: [env.NEXT_PUBLIC_BASE_URL], AllowedMethods: ["GET", "PUT", "HEAD"], AllowedHeaders: ["*"], ExposeHeaders: ["ETag"], MaxAgeSeconds: 3600 }] },
  }));
  log(`browser uploads allowed on bucket ${bucket}`);
}

// Kan withdraws an invite when its email can't be sent, and with sign-up closed
// only invited people can join. Without SMTP settings, hand Kan a mail server on
// the loopback address that accepts and drops everything, so invites are kept
// and people join through the workspace invite link.
async function acceptMailWithoutSmtp() {
  if (env.SMTP_HOST) return;
  const server = net.createServer((sock) => {
    let buf = "", data = false;
    const say = (line) => sock.write(`${line}\r\n`);
    sock.setEncoding("latin1");
    sock.on("error", () => {});
    sock.on("data", (chunk) => {
      buf += chunk;
      for (let end; (end = buf.indexOf("\r\n")) >= 0; ) {
        const line = buf.slice(0, end);
        buf = buf.slice(end + 2);
        if (data) { if (line === ".") { data = false; say("250 dropped"); } continue; }
        const verb = line.slice(0, 4).toUpperCase();
        if (verb === "DATA") { data = true; say("354 go ahead"); }
        else if (verb === "QUIT") { say("221 bye"); sock.end(); }
        else say("250 ok");
      }
    });
    say("220 localhost");
  });
  await new Promise((ok, fail) => server.once("error", fail).listen(0, "127.0.0.1", ok));
  Object.assign(env, { SMTP_HOST: "127.0.0.1", SMTP_PORT: String(server.address().port), SMTP_SECURE: "false" });
  log("no SMTP_HOST set: emails are dropped, invite people with the workspace invite link");
}

(async () => {
  const pool = new Pool({ connectionString: env.POSTGRES_URL });
  await waitFor(() => pool.query("select 1"), 60, "postgres");
  await migrate(drizzle(pool), { migrationsFolder: "/db/migrations" });
  log("migrations applied");
  const { rows } = await pool.query('select count(*)::int as n from "user"');
  await pool.end();

  if (rows[0].n === 0 && env.KAN_ADMIN_EMAIL && env.KAN_ADMIN_PASSWORD) await createAdmin();
  await allowBrowserUploads().catch((e) => log(`could not set bucket CORS: ${e.message}`));

  await acceptMailWithoutSmtp().catch((e) => log(`no mail sink: ${e.message}`));

  require("/app/bootstrap.cjs");
})().catch((e) => {
  console.error(`[railway-start] ${e.stack || e}`);
  process.exit(1);
});
