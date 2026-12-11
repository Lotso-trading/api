import {
    assertEquals,
    assertMatch,
    assertNotEquals,
    assertRejects,
    assertThrows,
} from "jsr:@std/assert";
import {
    decryptSecret,
    deriveEncryptionKey,
    encryptSecret,
    maskSecretValue,
} from "../src/common/utils/crypto-secrets.util.ts";
import { sanitizeLogPayload } from "../src/common/utils/log-sanitizer.util.ts";
import {
    hashPassword,
    hasUsernameInPassword,
    verifyPassword,
} from "../src/common/utils/password.util.ts";
import {
    buildOtpAuthUri,
    computeTotpCode,
    generateBackupCodes,
    generateTotpSecret,
    verifyTotpCode,
} from "../src/common/utils/totp.util.ts";

Deno.test("AES-256-GCM - chiffre, déchiffre et rejette les données altérées", async () => {
    const key = await deriveEncryptionKey("0123456789abcdef".repeat(4), "unused-pem");
    const enc = encryptSecret("0xabc123secret", key);
    assertNotEquals(enc, "0xabc123secret");
    assertEquals(decryptSecret(enc, key), "0xabc123secret");
    const tampered = `${enc.slice(0, -2)}AA`;
    let threw = false;
    try {
        decryptSecret(tampered, key);
    } catch {
        threw = true;
    }
    assertEquals(threw, true);
});

Deno.test("AES-256-GCM - dérivation HKDF fallback, format base64 et validation des erreurs", async () => {
    const pemEscaped =
        "-----BEGIN PRIVATE KEY-----\\nMC4CAQAwBQYDK2VwBCIEIA==\\n-----END PRIVATE KEY-----";
    const pemReal =
        "-----BEGIN PRIVATE KEY-----\nMC4CAQAwBQYDK2VwBCIEIA==\n-----END PRIVATE KEY-----";

    const derivedA = await deriveEncryptionKey(undefined, pemEscaped);
    const derivedB = await deriveEncryptionKey("", pemReal);
    const derivedOther = await deriveEncryptionKey(
        undefined,
        "-----BEGIN PRIVATE KEY-----\nOTHER\n-----END PRIVATE KEY-----"
    );

    assertEquals(derivedA.length, 32);
    assertEquals(derivedA, derivedB);
    assertNotEquals(derivedA, derivedOther);

    const enc1 = encryptSecret("secret-payload", derivedA);
    const enc2 = encryptSecret("secret-payload", derivedA);
    assertNotEquals(enc1, enc2);
    assertMatch(enc1, /^enc:v1:[A-Za-z0-9+/=]+:[A-Za-z0-9+/=]+:[A-Za-z0-9+/=]+$/);
    assertEquals(decryptSecret(enc1, derivedB), "secret-payload");

    const emptyEnc = encryptSecret("", derivedA);
    assertEquals(decryptSecret(emptyEnc, derivedA), "");

    const rawBytes = new Uint8Array(32);
    for (let i = 0; i < 32; i++) rawBytes[i] = i + 1;
    const b64Key = btoa(String.fromCharCode(...rawBytes));
    const derivedB64 = await deriveEncryptionKey(b64Key, "unused-pem");
    assertEquals(derivedB64, rawBytes);
    assertEquals(decryptSecret(encryptSecret("b64-test", derivedB64), derivedB64), "b64-test");

    await assertRejects(() => deriveEncryptionKey("not-a-valid-key", "unused-pem"));
    await assertRejects(() => deriveEncryptionKey("0123", "unused-pem"));
    await assertRejects(() => deriveEncryptionKey(undefined, "   "));

    assertThrows(() => decryptSecret("plain-text", derivedA));
    assertThrows(() => decryptSecret("enc:v2:aa:bb:cc", derivedA));
    assertThrows(() => decryptSecret("enc:v1:invalid!:bb:cc", derivedA));
    assertThrows(() => decryptSecret(enc1, derivedOther));
    assertThrows(() => encryptSecret("x", new Uint8Array(16)));
});

Deno.test("maskSecretValue - masque valeurs vides, courtes et longues sans fuite", () => {
    assertEquals(maskSecretValue(undefined), undefined);
    assertEquals(maskSecretValue(null), undefined);
    assertEquals(maskSecretValue(""), undefined);
    assertEquals(maskSecretValue("   "), undefined);

    assertEquals(maskSecretValue("a"), "****");
    assertEquals(maskSecretValue("short"), "****");
    assertEquals(maskSecretValue("123456789012"), "****");

    const medium = maskSecretValue("my-api-key-12345");
    assertEquals(medium !== undefined && !medium.includes("api-key"), true);

    const addr = maskSecretValue("0x1234567890abcdef1234567890abcdef1234abcd");
    assertEquals(addr, "0x1234...abcd");

    const webhook = maskSecretValue("https://discord.com/api/webhooks/1234567890/secret-token-xyz");
    assertEquals(
        webhook !== undefined &&
            !webhook.includes("1234567890") &&
            !webhook.includes("secret-token"),
        true
    );
});

Deno.test("Password scrypt - hashe avec sel aléatoire et vérifie en temps constant", async () => {
    const h1 = await hashPassword("Lotso$ecure2026!");
    const h2 = await hashPassword("Lotso$ecure2026!");
    assertNotEquals(h1, h2);
    assertEquals(await verifyPassword("Lotso$ecure2026!", h1), true);
    assertEquals(await verifyPassword("WrongPassword2026!", h1), false);
});

Deno.test("Password scrypt - format exact, empreintes malformées et contrôle username", async () => {
    const hashed = await hashPassword("Valid$Pass2026!");
    assertMatch(hashed, /^scrypt:16384\$8\$1:[A-Za-z0-9+/=]{24}:[A-Za-z0-9+/=]{88}$/);

    await assertRejects(() => hashPassword(""));

    const malformedHashes = [
        "",
        "plain-password",
        "bcrypt:$2b$10$abcdefghijklmnopqrstuu",
        "scrypt:bad$8$1:AAAAAAAAAAAAAAAAAAAAAA==:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
        "scrypt:0$8$1:AAAAAAAAAAAAAAAAAAAAAA==:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
        "scrypt:12$8$1:AAAAAAAAAAAAAAAAAAAAAA==:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
        "scrypt:999999999$8$1:AAAAAAAAAAAAAAAAAAAAAA==:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
        "scrypt:16384$8$1:not!base64:also!base64",
        "scrypt:16384$8$1:AAAA:AAAA",
        `${hashed.slice(0, -4)}`,
        `${hashed}:extra`,
    ];

    for (const bad of malformedHashes) {
        assertEquals(await verifyPassword("Valid$Pass2026!", bad), false);
    }
    assertEquals(await verifyPassword("", hashed), false);

    assertEquals(hasUsernameInPassword("Lotso$ecure2026!", "Lotso"), true);
    assertEquals(hasUsernameInPassword("Lotso$ecure2026!", "admin"), false);
    assertEquals(hasUsernameInPassword("Lotso$ecure2026!", null), false);
    assertEquals(hasUsernameInPassword("ab$ecure2026!", "ab"), false);
});

Deno.test("TOTP RFC 6238 - génère un code 6 chiffres valide et retourne matchedStep", async () => {
    const secret = generateTotpSecret();
    const nowMs = 1_765_000_000_000;
    const step = Math.floor(nowMs / 1000 / 30);
    const code = await computeTotpCode(secret, step);
    const ok = await verifyTotpCode(secret, code, nowMs, 1);
    assertEquals(ok.valid, true);
    assertEquals(ok.matchedStep, step);
    const ko = await verifyTotpCode(secret, "000000", nowMs, 1);
    assertEquals(ko.valid, code === "000000");
});

Deno.test("TOTP RFC 6238 - vecteur officiel, fenêtre ±1, codes invalides, URI et backup codes", async () => {
    // RFC 6238 Appendix B (SHA-1, secret "12345678901234567890")
    const rfcSecret = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";
    assertEquals(await computeTotpCode(rfcSecret, 1), "287082");
    assertEquals(await computeTotpCode(rfcSecret, 37_037_036), "081804");

    const secret = generateTotpSecret();
    assertMatch(secret, /^[A-Z2-7]{32}$/);

    const nowMs = 1_765_000_000_000;
    const step = Math.floor(nowMs / 1000 / 30);
    const prevCode = await computeTotpCode(secret, step - 1);
    const nextCode = await computeTotpCode(secret, step + 1);
    const outOfWindowCode = await computeTotpCode(secret, step + 2);

    assertEquals(await verifyTotpCode(secret, prevCode, nowMs, 1), {
        valid: true,
        matchedStep: step - 1,
    });
    assertEquals(await verifyTotpCode(secret, nextCode, nowMs, 1), {
        valid: true,
        matchedStep: step + 1,
    });
    assertEquals(await verifyTotpCode(secret, prevCode, nowMs, 0), {
        valid: prevCode === (await computeTotpCode(secret, step)),
        matchedStep: prevCode === (await computeTotpCode(secret, step)) ? step : null,
    });
    if (
        outOfWindowCode !== prevCode &&
        outOfWindowCode !== nextCode &&
        outOfWindowCode !== (await computeTotpCode(secret, step))
    ) {
        assertEquals(await verifyTotpCode(secret, outOfWindowCode, nowMs, 1), {
            valid: false,
            matchedStep: null,
        });
    }

    for (const badCode of ["", "123", "12345", "1234567", "12ab56"]) {
        assertEquals(await verifyTotpCode(secret, badCode, nowMs, 1), {
            valid: false,
            matchedStep: null,
        });
    }

    await assertRejects(() => computeTotpCode("", step));
    await assertRejects(() => computeTotpCode("INVALID0189!", step));
    await assertRejects(() => computeTotpCode("A", step));
    await assertRejects(() => verifyTotpCode("INVALID0189!", "123456", nowMs, 1));

    const uri = buildOtpAuthUri({
        secret,
        accountName: "alice@lotso",
        issuer: "Lotso Trading",
    });
    assertMatch(
        uri,
        new RegExp(
            `^otpauth://totp/Lotso%20Trading:alice%40lotso\\?secret=${secret}&issuer=Lotso%20Trading&algorithm=SHA1&digits=6&period=30$`
        )
    );

    const backupCodes = generateBackupCodes();
    assertEquals(backupCodes.length, 8);
    assertEquals(new Set(backupCodes).size, 8);
    for (const bc of backupCodes) {
        assertMatch(bc, /^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
    }
    assertEquals(generateBackupCodes(4).length, 4);
    assertThrows(() => generateBackupCodes(0));
});

Deno.test("LogSanitizer - masque récursivement les champs sensibles", () => {
    const clean = sanitizeLogPayload({
        polymarketPrivateKey: "0xdeadbeef",
        nested: { password: "secret", discordWebhookUrl: "https://discord.com/api/webhooks/123" },
        safe: "ok",
    }) as Record<string, unknown>;
    assertEquals(clean.polymarketPrivateKey, "[REDACTED]");
    assertEquals((clean.nested as Record<string, unknown>).password, "[REDACTED]");
    assertEquals((clean.nested as Record<string, unknown>).discordWebhookUrl, "[REDACTED]");
    assertEquals(clean.safe, "ok");
});

Deno.test("LogSanitizer - tableaux imbriqués, profondeur > 6, chaînes > 4000 chars et références circulaires", () => {
    const payload = sanitizeLogPayload({
        items: [
            {
                token: "jwt-token-val",
                api_key: "key-1",
                "x-api-key": "key-2",
                authorization: "Bearer abcdefgh12345",
                cookie: "lotso_auth=xyz",
                totpCode: "123456",
                passphrase: "phrase",
                nested: [{ private_key: "0x999", safeCount: 42 }],
            },
        ],
        longString: "x".repeat(4500),
        err: new Error("Failed https://discord.com/api/webhooks/123456/supersecret"),
        when: new Date("2026-12-07T00:00:00.000Z"),
    }) as Record<string, unknown>;

    const items = payload.items as Array<Record<string, unknown>>;
    const first = items[0] as Record<string, unknown>;
    assertEquals(first.token, "[REDACTED]");
    assertEquals(first.api_key, "[REDACTED]");
    assertEquals(first["x-api-key"], "[REDACTED]");
    assertEquals(first.authorization, "[REDACTED]");
    assertEquals(first.cookie, "[REDACTED]");
    assertEquals(first.totpCode, "[REDACTED]");
    assertEquals(first.passphrase, "[REDACTED]");
    const inner = first.nested as Array<Record<string, unknown>>;
    assertEquals(inner[0]?.private_key, "[REDACTED]");
    assertEquals(inner[0]?.safeCount, 42);

    const truncatedStr = payload.longString as string;
    assertEquals(truncatedStr.length <= 4000, true);
    assertEquals(truncatedStr.endsWith("...[TRUNCATED]"), true);

    const errObj = payload.err as Record<string, unknown>;
    assertEquals((errObj.message as string).includes("supersecret"), false);
    assertEquals((errObj.message as string).includes("[REDACTED]"), true);
    assertEquals(payload.when, "2026-12-07T00:00:00.000Z");

    const deep = {
        l1: {
            l2: {
                l3: {
                    l4: {
                        l5: {
                            l6: {
                                l7: {
                                    secret: "never-seen",
                                },
                            },
                        },
                    },
                },
            },
        },
    };
    const sanitizedDeep = sanitizeLogPayload(deep) as {
        l1: { l2: { l3: { l4: { l5: { l6: unknown } } } } };
    };
    assertEquals(sanitizedDeep.l1.l2.l3.l4.l5.l6, "[TRUNCATED]");

    const circular: Record<string, unknown> = { ok: "yes" };
    circular.self = circular;
    const shared = { val: "shared" };
    circular.a = shared;
    circular.b = shared;
    const cleanCircular = sanitizeLogPayload(circular) as Record<string, unknown>;
    assertEquals(cleanCircular.ok, "yes");
    assertEquals(cleanCircular.self, "[CIRCULAR]");
    assertEquals((cleanCircular.a as Record<string, unknown>).val, "shared");
    assertEquals((cleanCircular.b as Record<string, unknown>).val, "shared");
});
