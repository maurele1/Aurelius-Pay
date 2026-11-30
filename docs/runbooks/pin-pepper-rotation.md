# Runbook — rotating the PIN pepper

The pepper (`PIN_PEPPER`) is mixed into every PIN verifier and backup-code digest. Rotating it
must not lock anyone out (finding L-4, `docs/security-review.md`).

1. Generate a new pepper in the secret manager (at least 32 random bytes, base64).
2. Deploy every API instance with:
   - `PIN_PEPPER` = the new pepper, `PIN_PEPPER_VERSION` = the old version + 1;
   - `PIN_PEPPER_PREVIOUS` = the old pepper, `PIN_PEPPER_PREVIOUS_VERSION` = the old version.
3. Wait. Each PIN is re-derived with the new pepper the first time its holder enters it correctly.
   Backup codes are accepted under both peppers. Follow the progress with:

   ```sql
   SELECT pepper_version, count(*) FROM app.pin_verifiers GROUP BY pepper_version;
   ```

4. Decide when to drop the old pepper. Holders whose PIN still uses it, and backup codes made
   before the rotation, then stop working: a PIN check answers a server error (it is not counted as
   a failed attempt) and the holder goes through account recovery, then sets a new PIN. Ask the
   holders to generate new backup codes before this step.
5. Remove `PIN_PEPPER_PREVIOUS` and `PIN_PEPPER_PREVIOUS_VERSION`, redeploy, and destroy the old
   pepper in the secret manager.

Never reuse a version number, and never set the previous pepper equal to the new one (the API
refuses to start).

Note: identity document digests (`app.person_profiles.document_digest`) also use the current pepper.
They are written once and never compared yet; if a duplicate check is added later, it must give
them their own key.
