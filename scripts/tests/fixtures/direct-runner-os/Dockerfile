FROM ubuntu:26.04 AS base
# Provision only the independent harness prerequisites. Required application
# libraries are acquired by the real setup implementation in each fresh run.
COPY scripts/tests/fixtures/direct-runner-os/fetch-debs.sh /fetch-debs.sh
RUN --mount=type=secret,id=environment-ca \
    --mount=type=secret,id=apt-proxy,env=http_proxy \
    set -- \
        ca-certificates nodejs npm openjdk-21-jre-headless sudo python3 curl gnupg \
    && apt-get -o APT::Update::Error-Mode=any update && bash /fetch-debs.sh "$@" \
    && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-download --no-install-recommends "$@" \
    && if [ -f /run/secrets/environment-ca ]; then \
      cp /run/secrets/environment-ca /usr/local/share/ca-certificates/environment-proxy-ca.crt; \
      update-ca-certificates; fi \
    && rm -rf /var/lib/apt/lists/*
# Node downloads use the same verified system trust store as APT/curl.
ENV NODE_EXTRA_CA_CERTS=/etc/ssl/certs/ca-certificates.crt
# Match the hosted runner's nonroot -> passwordless sudo acquisition boundary.
# This account exists only inside the disposable regression container.
# The browser dependency parser loads the JavaScript API from typescript.
RUN --mount=type=bind,source=client/package-lock.json,target=/lock.json \
    useradd --create-home --shell /bin/bash runner \
    && printf 'runner ALL=(ALL) NOPASSWD: ALL\n' > /etc/sudoers.d/fixture-runner \
    && chmod 440 /etc/sudoers.d/fixture-runner \
    && install -D /lock.json /fixture/client/package-lock.json \
    && version=$(node -p "require('/fixture/client/package-lock.json').packages['node_modules/@playwright/test'].version") \
    && parser=$(node -p "(({ name, version }) => name ? 'typescript@npm:' + name + '@' + version : 'typescript@' + version)(require('/fixture/client/package-lock.json').packages['node_modules/typescript'])") \
    && npm install --prefix /runtime --no-save "@playwright/test@$version" "$parser" \
    && ln -s /runtime/node_modules /fixture/client/node_modules

# Timed warm-cache controls consume authenticated bytes prepared under the
# independent provisioning budget. Other scenarios retain the clean base.
FROM base AS prepared
RUN --mount=type=bind,source=scripts,target=/fixture/scripts \
    bash /fixture/scripts/tests/fixtures/direct-runner-os/prepare-inputs.sh

FROM base
COPY --from=prepared /prepared /prepared
