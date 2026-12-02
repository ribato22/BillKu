const { test } = require("node:test");
const assert = require("node:assert/strict");
const { DatabaseSync } = require("node:sqlite");
const { readdirSync, readFileSync } = require("node:fs");
const path = require("node:path");

test("stage 3 preserves owners and established credentials while old staff invitations await reissue", () => {
  const db = new DatabaseSync(":memory:");
  const directory = path.join(__dirname, "../prisma/migrations");
  const staffMigration = "20261202070000_staff_invitation_sessions";
  const run = name => db.exec(readFileSync(path.join(directory, name, "migration.sql"), "utf8"));
  try {
    const previous = readdirSync(directory, { withFileTypes: true })
      .filter(entry => entry.isDirectory() && entry.name < staffMigration).map(entry => entry.name).sort();
    previous.forEach(run);
    db.exec("INSERT INTO currencies VALUES ('IDR','Rupiah','Rp',0,'before')");
    db.exec(readFileSync(path.join(__dirname, "legacy-billing.sql"), "utf8"));
    for (const [id, version] of [["new-staff", 0], ["reset-staff", 1], ["other-owner", 0]]) {
      db.prepare("INSERT INTO users (id,email,password_hash,session_version,updated_at) VALUES (?,?,?,?,CURRENT_TIMESTAMP)")
        .run(id, id + "@example.test", "existing-password-hash", version);
    }
    db.exec("INSERT INTO businesses (id,user_id,name,updated_at) VALUES ('other-shop','other-owner','Other',CURRENT_TIMESTAMP)");
    const invite = db.prepare("INSERT INTO business_members (id,business_id,user_id,role,updated_at) VALUES (?,?,?,?,CURRENT_TIMESTAMP)");
    for (const id of ["legacy-user", "new-staff", "reset-staff", "other-owner"]) {
      invite.run("first-" + id, "legacy-business", id, id === "legacy-user" ? "owner" : "staff");
    }
    invite.run("other-owner-membership", "other-shop", "other-owner", "owner");
    run(staffMigration);
    const accepted = db.prepare("SELECT id FROM business_members WHERE accepted_at IS NOT NULL ORDER BY id").all();
    assert.deepEqual(accepted.map(row => row.id), ["first-legacy-user", "other-owner-membership"]);
    const flags = db.prepare("SELECT id FROM users WHERE needs_invite_password = 1").all();
    assert.deepEqual(flags.map(row => row.id), ["new-staff"]);
    assert.equal(db.prepare("SELECT count(*) AS n FROM business_members WHERE invite_token_hash IS NOT NULL").get().n, 0);
    const established = db.prepare("SELECT password_hash,session_version FROM users WHERE id='reset-staff'").get();
    assert.equal(established.password_hash, "existing-password-hash");
    assert.equal(established.session_version, 1);
    assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
  } finally {
    db.close();
  }
});
