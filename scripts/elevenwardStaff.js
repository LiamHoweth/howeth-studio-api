// Staff enrolment for the operator with database access (docs/ELEVENWARD_STAFF_IDENTITY.md).
//
//   node scripts/elevenwardStaff.js list
//   printf '%s' "$PASSWORD" | node scripts/elevenwardStaff.js add --email a@b.example --role admin
//   node scripts/elevenwardStaff.js role --email a@b.example --role viewer
//   node scripts/elevenwardStaff.js disable --email a@b.example      (enable likewise)
//   node scripts/elevenwardStaff.js reset-mfa --email a@b.example
//
// Needs ELEVENWARD_DATABASE_URL or DATABASE_URL, and ELEVENWARD_STAFF_SECRET_KEY for add/reset-mfa.
// The password is read from standard input, never from an argument (arguments end up in shell
// history and process lists). `add` and `reset-mfa` print the authenticator enrolment URI once, for
// the person to scan; it is not stored anywhere in plain text. Every change is audited.
import { createHash } from "node:crypto";
import { createElevenwardDatabase } from "../src/elevenwardDatabase.js";
import {
  STAFF_ROLES, encryptTotpSecret, generateTotpSecret, hashStaffPassword, normalizeStaffEmail, totpUri, validStaffPassword
} from "../src/elevenwardStaffAuth.js";

const CLI_ACTOR = createHash("sha256").update("staff-cli").digest("hex");
const [command, ...rest] = process.argv.slice(2);
const options = {};
for (let index = 0; index < rest.length; index += 2) {
  if (!rest[index]?.startsWith("--")) throw new Error(`Unexpected argument ${rest[index]}`);
  options[rest[index].slice(2)] = rest[index + 1];
}

async function readStdin() {
  if (process.stdin.isTTY) throw new Error("Pipe the password on standard input (it is never taken as an argument)");
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8").replace(/\r?\n$/, "");
}

function requireEmail() {
  const email = normalizeStaffEmail(options.email);
  if (!email) throw new Error("--email is required");
  return email;
}

function requireRole() {
  if (!STAFF_ROLES.includes(options.role)) throw new Error(`--role must be one of ${STAFF_ROLES.join(", ")}`);
  return options.role;
}

const db = createElevenwardDatabase();
const audit = (action, staffId, metadata = {}) => db.recordStaffAction({
  actorHash: CLI_ACTOR, actorStaffId: null, action, resourceType: "staff_user", resourceId: staffId, metadata: { via: "cli", ...metadata }
});

async function find(email) {
  const user = await db.findStaffUserByEmail(email);
  if (!user) throw new Error(`No staff member ${email}`);
  return user;
}

try {
  switch (command) {
    case "list": {
      for (const user of await db.listStaffUsers()) {
        console.log([user.email, user.role, user.disabledAt ? "disabled" : "active", user.mfaConfirmedAt ? "mfa-confirmed" : "mfa-pending"].join("\t"));
      }
      break;
    }
    case "add": {
      const email = requireEmail();
      const role = requireRole();
      if (!process.env.ELEVENWARD_STAFF_SECRET_KEY) throw new Error("ELEVENWARD_STAFF_SECRET_KEY is required");
      const password = await readStdin();
      if (!validStaffPassword(password)) throw new Error("The password needs 12 to 256 characters");
      const secret = generateTotpSecret();
      const user = await db.createStaffUser({
        email, role, passwordHash: await hashStaffPassword(password), totpSecretCiphertext: encryptTotpSecret(secret)
      });
      await audit("staff_created", user.id, { role });
      console.log(`Created ${email} (${role}). Add this to the person's authenticator app now; it is shown once:`);
      console.log(totpUri(secret, email));
      break;
    }
    case "role":
    case "disable":
    case "enable": {
      const user = await find(requireEmail());
      const change = command === "role" ? { role: requireRole() } : { disabled: command === "disable" };
      const { before, after } = await db.updateStaffUser(user.id, change);
      if (before.role !== after.role) await audit("staff_role_changed", user.id, { from: before.role, to: after.role });
      if (Boolean(before.disabledAt) !== Boolean(after.disabledAt)) await audit(after.disabledAt ? "staff_disabled" : "staff_enabled", user.id);
      console.log(`${after.email}: ${after.role}, ${after.disabledAt ? "disabled" : "active"}; sessions revoked`);
      break;
    }
    case "reset-mfa": {
      const user = await find(requireEmail());
      if (!process.env.ELEVENWARD_STAFF_SECRET_KEY) throw new Error("ELEVENWARD_STAFF_SECRET_KEY is required");
      const secret = generateTotpSecret();
      await db.resetStaffMfa(user.id, encryptTotpSecret(secret));
      await audit("staff_mfa_reset", user.id);
      console.log(`New authenticator enrolment for ${user.email} (shown once); old codes and sessions no longer work:`);
      console.log(totpUri(secret, user.email));
      break;
    }
    default:
      throw new Error("Commands: list, add, role, disable, enable, reset-mfa");
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
} finally {
  await db.close();
}
