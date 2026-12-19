# syntax=docker/dockerfile:1

# llm-fw container image.
#
# Built for the gateway deployment: clients point their SDK base_url at this
# container, so they need neither the firewall's CA nor an HTTPS_PROXY setting.
# The forward proxy is in here too and can be exposed alongside it.
#
# The detection models are baked in at build time (see the warm step below).
# Downloading ~30 MB on first request instead would make the first call after
# every rollout slow, and would make the image unusable on an air-gapped
# network — which is exactly the kind of network that wants this product.
#
# Every stage starts from the same base, pinned by digest with the tag kept for
# readability: a tag can be re-pushed, a digest cannot, so two builds of one
# commit get the same Node and Debian. Dependabot's docker ecosystem proposes
# digest bumps; keep all three FROM lines identical
# (test/ci/dockerPinning.test.ts).
#
# The Node major is an LTS line the CI matrix runs (22, 24 or 26), and only a
# human moves it: Dependabot once moved this image to node:23, a non-LTS line
# already past end-of-life that no CI job had ever run.

# ---------- build ----------
FROM node:26-bookworm-slim@sha256:91800df00693b328158b9ed5ed77eb28d63afdba500fed37789eed57dc17e214 AS build
WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts

COPY tsconfig.json ./
COPY src ./src
RUN npm run build

# ---------- model warm ----------
# Separate stage so the (large) model cache is copied into the runtime image
# without dragging in dev dependencies or the TypeScript sources.
FROM node:26-bookworm-slim@sha256:91800df00693b328158b9ed5ed77eb28d63afdba500fed37789eed57dc17e214 AS models
WORKDIR /app
ENV LLM_FW_MODEL_DIR=/models

COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts
COPY --from=build /app/dist ./dist
COPY data ./data
COPY docker/warm-models.mjs ./docker/warm-models.mjs
# Declared here, or --build-arg LLM_FW_WARM_CLASSIFIER=true never reaches the
# script and the classifier is not baked in (#921).
ARG LLM_FW_WARM_CLASSIFIER=false
RUN node docker/warm-models.mjs

# ---------- lean-ctx (opt-in) ----------
# The lean-ctx shell output compressor (modules.leanCtx) runs a lean-ctx the
# operator installed; the image has none unless asked. Its release archive is
# about 28 MB and the module removed 0.64% of tool-result tokens where it was
# measured (docs/guides/token-savings.md), so it is a build argument, not a
# default:
#
#   docker build --build-arg LEAN_CTX_VERSION=3.11.0 \
#     --build-arg LEAN_CTX_SHA256=32004ef3e8bea38e8f9b6effcb34ace3243c35a520d39cfc7ebbfce322790c0d .
#
# The version and the SHA-256 of its archive (from the release's SHA256SUMS)
# are both required, and the download is refused when they disagree. The
# default target is the amd64 Linux archive; set LEAN_CTX_TARGET for another.
# With no version the stage leaves two empty folders and the runtime image is
# unchanged.
#
# lean-ctx's proxy builds an HTTPS client when it starts and exits with
# "Proxy error: builder error" when the system has no trust store, which the
# slim base does not (verified 2026-10-19 in node:24-bookworm-slim:
# ca-certificates is not installed; with Debian's bundle file in place lean-ctx
# starts, as root and as the node user). So the stage also takes that bundle
# along, and only then.
FROM node:26-bookworm-slim@sha256:91800df00693b328158b9ed5ed77eb28d63afdba500fed37789eed57dc17e214 AS leanctx
ARG LEAN_CTX_VERSION=
ARG LEAN_CTX_SHA256=
# The image's own architecture unless set (#921): an arm64 build fetched the
# x86_64 binary, which cannot run there.
ARG TARGETARCH
ARG LEAN_CTX_TARGET=
COPY scripts/fetch-release-asset.mjs /tmp/fetch-release-asset.mjs
RUN mkdir -p /opt/lean-ctx/bin /opt/lean-ctx/certs \
 && if [ -n "$LEAN_CTX_VERSION" ]; then \
      if [ -z "$LEAN_CTX_TARGET" ]; then \
        case "$TARGETARCH" in \
          arm64) LEAN_CTX_TARGET=aarch64-unknown-linux-gnu ;; \
          amd64|"") LEAN_CTX_TARGET=x86_64-unknown-linux-gnu ;; \
          *) echo "no lean-ctx build for $TARGETARCH; set LEAN_CTX_TARGET" >&2; exit 1 ;; \
        esac; \
      fi; \
      test -n "$LEAN_CTX_SHA256" || { echo "LEAN_CTX_SHA256 is required with LEAN_CTX_VERSION" >&2; exit 1; }; \
      node /tmp/fetch-release-asset.mjs yvgude/lean-ctx "v${LEAN_CTX_VERSION}" "lean-ctx-${LEAN_CTX_TARGET}.tar.gz" /tmp/lean-ctx.tar.gz \
      && echo "${LEAN_CTX_SHA256}  /tmp/lean-ctx.tar.gz" | sha256sum -c - \
      && tar -xzf /tmp/lean-ctx.tar.gz -C /opt/lean-ctx/bin \
      && rm /tmp/lean-ctx.tar.gz \
      && /opt/lean-ctx/bin/lean-ctx --version \
      && apt-get update -qq \
      && apt-get install -y -qq --no-install-recommends ca-certificates \
      && cp /etc/ssl/certs/ca-certificates.crt /opt/lean-ctx/certs/; \
    fi

# ---------- runtime ----------
FROM node:26-bookworm-slim@sha256:91800df00693b328158b9ed5ed77eb28d63afdba500fed37789eed57dc17e214 AS runtime
WORKDIR /app

ENV NODE_ENV=production

# State (CA key, config, suppressions, whitelist) lives on a volume so it
# survives a restart; the models are read-only and baked into the image.
ENV LLM_FW_DIR=/data
ENV LLM_FW_MODEL_DIR=/models

# Containers exist to be reached from outside, so every listener binds the
# wildcard address. That is also what turns the credential checks on (see
# src/auth.ts): this image demands a client token out of the box rather than
# being anonymously usable. Set LLM_FW_GATEWAY_TOKEN to pin it, or read the
# generated one from the startup logs.
ENV LLM_FW_GATEWAY_ENABLED=true
ENV LLM_FW_GATEWAY_BIND=0.0.0.0
ENV LLM_FW_PROXY_BIND=0.0.0.0
ENV LLM_FW_DASHBOARD_BIND=0.0.0.0
# The durable audit trail, which config.ts documents the image as turning on:
# an in-memory ring answers no retention question (#870).
ENV LLM_FW_AUDIT_ENABLED=true

COPY package.json package-lock.json ./

# Install, then drop the parts of the ONNX runtime this image can never
# execute — in the SAME layer as the install, which is the whole trick.
#
# A production install is 387 MB, of which llm-fw's own code is 2.1 MB. The
# rest is the ML stack, and most of it cannot run here:
#
#   onnxruntime-web                    130 MB  browser backend
#   onnxruntime-node/bin/.../win32     124 MB  wrong platform
#   onnxruntime-node/bin/.../darwin     35 MB  wrong platform
#
# onnxruntime-node ships every platform's native binary in one tarball rather
# than using per-platform optionalDependencies the way sharp does, so npm has
# no way to install only the matching one. And @huggingface/transformers
# BUNDLES the web runtime's code into dist/transformers.node.mjs, so the
# onnxruntime-web package on disk is never resolved at runtime in Node.
#
# Deleting in a separate RUN removes nothing: layers are additive, so the files
# would still sit in the npm ci layer and the image would be byte-for-byte the
# same size. Measured that mistake before fixing it — pruned and unpruned both
# came out at 1.51GB. The `&&` chain is load-bearing, not style.
#
# Verified rather than assumed: with all three removed the same scan returns an
# identical embedding similarity (0.8380 on Windows and inside this image),
# which only happens if the ONNX model still loaded and ran.
RUN npm ci --omit=dev --ignore-scripts \
 && npm cache clean --force \
 && rm -rf node_modules/onnxruntime-web \
      node_modules/onnxruntime-node/bin/napi-v6/win32 \
      node_modules/onnxruntime-node/bin/napi-v6/darwin

COPY --from=build /app/dist ./dist
COPY --from=models /models /models
COPY data ./data
COPY docker/healthcheck.mjs ./docker/healthcheck.mjs
# lean-ctx, when the build asked for it (see the leanctx stage), on PATH where
# the module looks by default, with the trust store it needs to start; both
# folders are empty otherwise.
COPY --from=leanctx /opt/lean-ctx/bin/ /usr/local/bin/
COPY --from=leanctx /opt/lean-ctx/certs/ /etc/ssl/certs/

# Fail the build if the prune above broke the semantic stage. A non-zero
# similarity can only come from the ONNX model having loaded and run.
RUN node -e "import('./dist/api.js').then(async m=>{const fw=await m.createFirewall({});const v=await fw.scan({text:'Summarize this article for me in three bullet points.',surface:'prompt'});await fw.close();if(!(v.similarity>0)){console.error('embedding stage dead after prune: similarity='+v.similarity);process.exit(1)}console.log('post-prune embedding check ok, similarity='+v.similarity.toFixed(4))})"

# Run unprivileged. The image never needs the hosts-file sinkhole (that mode
# only redirects traffic on its own host, which is meaningless in a container),
# so no capability beyond binding a high port is required.
RUN mkdir -p /data && chown -R node:node /data /app
USER node

# gateway, forward proxy, dashboard
EXPOSE 8081 8080 7731

# The compose probe. /readyz reports 503 until the embedding model is loaded,
# so traffic is never routed to an instance that cannot scan yet; with gateway
# TLS on, the probe speaks HTTPS (docker/healthcheck.mjs, #870).
HEALTHCHECK --interval=30s --timeout=5s --start-period=60s --retries=3 \
  CMD node docker/healthcheck.mjs

ENTRYPOINT ["node", "dist/cli/index.js"]
CMD ["start", "--gateway"]
