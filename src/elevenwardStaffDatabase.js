// Staff identities, sessions and staff-account administration (migration 017,
// docs/ELEVENWARD_STAFF_IDENTITY.md). Parameterized SQL only.

function staffUser(row) {
  return row ? {
    id: row.id,
    email: row.email,
    role: row.role,
    mfaEnrolled: Boolean(row.totp_secret_ciphertext),
    mfaConfirmedAt: row.totp_confirmed_at ? new Date(row.totp_confirmed_at).toISOString() : null,
    lockedUntil: row.locked_until ? new Date(row.locked_until).toISOString() : null,
    createdAt: new Date(row.created_at).toISOString(),
    disabledAt: row.disabled_at ? new Date(row.disabled_at).toISOString() : null
  } : null;
}

export function createElevenwardStaffDatabase(requirePool) {
  return {
    async countActiveStaffUsers() {
      const result = await requirePool().query(
        "SELECT count(*)::int AS n FROM elevenward.staff_users WHERE disabled_at IS NULL AND totp_secret_ciphertext IS NOT NULL"
      );
      return result.rows[0].n;
    },

    async findStaffUserByEmail(email) {
      const result = await requirePool().query("SELECT * FROM elevenward.staff_users WHERE email=$1", [email]);
      return result.rows[0] ?? null;
    },

    async recordStaffSignInFailure(id, { maxFailures, lockoutMs }) {
      await requirePool().query(
        `UPDATE elevenward.staff_users SET
           failed_sign_ins = CASE WHEN failed_sign_ins + 1 >= $2 THEN 0 ELSE failed_sign_ins + 1 END,
           locked_until = CASE WHEN failed_sign_ins + 1 >= $2 THEN now() + ($3::int * interval '1 millisecond') ELSE locked_until END,
           updated_at = now()
         WHERE id=$1`,
        [id, maxFailures, lockoutMs]
      );
    },

    /** Consumes the TOTP step (compare-and-set) and creates the session; null when the step was already used. */
    async completeStaffSignIn({ staffUserId, step, tokenHash, csrfHash, expiresAt }) {
      const client = await requirePool().connect();
      try {
        await client.query("BEGIN");
        const consumed = await client.query(
          `UPDATE elevenward.staff_users SET totp_last_step=$2, failed_sign_ins=0, locked_until=NULL,
             totp_confirmed_at=COALESCE(totp_confirmed_at, now()), updated_at=now()
           WHERE id=$1 AND disabled_at IS NULL AND (totp_last_step IS NULL OR totp_last_step < $2)
           RETURNING id`,
          [staffUserId, step]
        );
        if (!consumed.rowCount) {
          await client.query("ROLLBACK");
          return null;
        }
        const session = await client.query(
          `INSERT INTO elevenward.staff_sessions (staff_user_id, token_hash, csrf_hash, expires_at)
           VALUES ($1,$2,$3,$4) RETURNING id, expires_at`,
          [staffUserId, tokenHash, csrfHash, expiresAt]
        );
        await client.query("COMMIT");
        return session.rows[0];
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      } finally {
        client.release();
      }
    },

    /** A live session (not revoked, not expired, used within idleMs, person enabled); slides last_seen_at. */
    async findStaffSession(tokenHash, { idleMs }) {
      const result = await requirePool().query(
        `UPDATE elevenward.staff_sessions s SET last_seen_at = now()
         FROM elevenward.staff_users u
         WHERE s.token_hash=$1 AND u.id = s.staff_user_id AND s.revoked_at IS NULL AND s.expires_at > now()
           AND s.last_seen_at > now() - ($2::int * interval '1 millisecond') AND u.disabled_at IS NULL
         RETURNING s.csrf_hash, u.id, u.email, u.role`,
        [tokenHash, idleMs]
      );
      const row = result.rows[0];
      return row ? { csrfHash: row.csrf_hash, staff: { id: row.id, email: row.email, role: row.role } } : null;
    },

    async revokeStaffSession(tokenHash) {
      await requirePool().query(
        "UPDATE elevenward.staff_sessions SET revoked_at = COALESCE(revoked_at, now()) WHERE token_hash=$1",
        [tokenHash]
      );
    },

    async listStaffUsers() {
      const result = await requirePool().query("SELECT * FROM elevenward.staff_users ORDER BY created_at, email");
      return result.rows.map(staffUser);
    },

    async createStaffUser({ email, role, passwordHash, totpSecretCiphertext }) {
      const result = await requirePool().query(
        `INSERT INTO elevenward.staff_users (email, role, password_hash, totp_secret_ciphertext)
         VALUES ($1,$2,$3,$4) RETURNING *`,
        [email, role, passwordHash, totpSecretCiphertext]
      );
      return staffUser(result.rows[0]);
    },

    /**
     * Role change, disable or enable. Any change revokes the person's sessions, so a new role or a
     * removal takes effect immediately. Returns { before, after } or null for an unknown ID.
     */
    async updateStaffUser(id, { role, disabled }) {
      const client = await requirePool().connect();
      try {
        await client.query("BEGIN");
        const current = await client.query("SELECT * FROM elevenward.staff_users WHERE id=$1 FOR UPDATE", [id]);
        if (!current.rowCount) {
          await client.query("ROLLBACK");
          return null;
        }
        const updated = await client.query(
          `UPDATE elevenward.staff_users SET
             role = COALESCE($2, role),
             disabled_at = CASE WHEN $3::boolean IS NULL THEN disabled_at WHEN $3 THEN COALESCE(disabled_at, now()) ELSE NULL END,
             updated_at = now()
           WHERE id=$1 RETURNING *`,
          [id, role ?? null, typeof disabled === "boolean" ? disabled : null]
        );
        await client.query(
          "UPDATE elevenward.staff_sessions SET revoked_at = now() WHERE staff_user_id=$1 AND revoked_at IS NULL",
          [id]
        );
        await client.query("COMMIT");
        return { before: staffUser(current.rows[0]), after: staffUser(updated.rows[0]) };
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      } finally {
        client.release();
      }
    },

    /** New TOTP secret (lost device): clears the replay step and confirmation, revokes sessions. */
    async resetStaffMfa(id, totpSecretCiphertext) {
      const client = await requirePool().connect();
      try {
        await client.query("BEGIN");
        const result = await client.query(
          `UPDATE elevenward.staff_users SET totp_secret_ciphertext=$2, totp_confirmed_at=NULL, totp_last_step=NULL,
             failed_sign_ins=0, locked_until=NULL, updated_at=now() WHERE id=$1 RETURNING *`,
          [id, totpSecretCiphertext]
        );
        await client.query("UPDATE elevenward.staff_sessions SET revoked_at = now() WHERE staff_user_id=$1 AND revoked_at IS NULL", [id]);
        await client.query("COMMIT");
        return staffUser(result.rows[0]);
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      } finally {
        client.release();
      }
    }
  };
}
