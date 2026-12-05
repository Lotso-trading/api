# syntax=docker/dockerfile:1
FROM denoland/deno:2.9.8

ENV DENO_DIR=/deno-dir

WORKDIR /app

# Copie exclusive des composants requis pour l'API
COPY packages/shared/ packages/shared/
COPY services/api/ services/api/

WORKDIR /app/services/api

# Pré-cache des dépendances Deno via BuildKit secret (aucun token persisté dans les layers),
# puis attribution des droits à l'utilisateur non-root `deno` pour l'exécution.
RUN --mount=type=secret,id=github_token \
    sh -ec ' \
        trap "rm -f \"$HOME/.npmrc\"" EXIT; \
        TOKEN="$(tr -d "\r\n" < /run/secrets/github_token 2>/dev/null || true)"; \
        if [ -z "$TOKEN" ]; then \
            echo "ERROR: Secret BuildKit github_token vide. Définissez GITHUB_TOKEN (scope read:packages) dans .env ou votre shell." >&2; \
            exit 1; \
        fi; \
        printf "@lotso-trading:registry=https://npm.pkg.github.com/\n//npm.pkg.github.com/:_authToken=%s\n" "$TOKEN" > "$HOME/.npmrc"; \
        deno cache --min-dep-age=0 src/main.ts; \
        mkdir -p /home/deno; \
        chown -R deno:deno /app /deno-dir /home/deno \
    '

USER deno

EXPOSE 3000
EXPOSE 3001

HEALTHCHECK --interval=10s --timeout=3s --start-period=15s --retries=5 \
    CMD ["deno", "eval", "--allow-net=127.0.0.1:3000", "const r = await fetch('http://127.0.0.1:3000/api/system/versions'); if (!r.ok) Deno.exit(1);"]

CMD ["deno", "run", "--cached-only", "--allow-env", "--allow-read=/app,/deno-dir,/tmp", "--allow-net", "--allow-sys=hostname,cpus,networkInterfaces,uid,gid,osRelease,homedir", "--unsafe-proto", "src/main.ts"]
