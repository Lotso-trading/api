# syntax=docker/dockerfile:1
FROM denoland/deno:2.9.8

ENV DENO_DIR=/deno-dir

RUN apt-get update && apt-get install -y --no-install-recommends curl && rm -rf /var/lib/apt/lists/*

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

HEALTHCHECK --interval=15s --timeout=3s --start-period=15s --retries=4 \
    CMD ["curl", "-fsS", "--max-time", "3", "http://127.0.0.1:3000/api/system/versions", "-o", "/dev/null"]

CMD ["deno", "run", "--cached-only", "--v8-flags=--optimize-for-size,--max-old-space-size=128,--max-semi-space-size=4", "--allow-env", "--allow-read=/app,/deno-dir,/tmp", "--allow-net", "--allow-sys=hostname,cpus,networkInterfaces,uid,gid,osRelease,homedir", "--unsafe-proto", "src/main.ts"]
